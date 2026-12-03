/**
 * Smart Memory - SillyTavern Extension
 * Copyright (C) 2026 Senjin the Dragon
 * https://github.com/senjinthedragon/Smart-Memory
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as
 * published by the Free Software Foundation, either version 3 of the
 * License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * The per-turn pipeline: everything Smart Memory does in the background after
 * a reply, for solo and group chats alike, and the extraction pass that the
 * automatic pipeline, Memorize Chat and /sm-extract share.
 *
 * A turn runs these steps in order, one model call at a time:
 *   1. Compaction, when the context threshold is reached.
 *   2. Scene break detection for the exchange that just ended.
 *   3. Every N turns: the extraction pass (session, long-term per character,
 *      arcs, state ledger, profiles, canon).
 *   4. Scheduled profile regeneration between passes (Profile B).
 *   5. Clearing the one-shot continuity repair note.
 *   6. The automatic continuity check (Profile B).
 *   7. Group chats: putting the selected member's injections back.
 *   8. Updating the last-active time for the away recap.
 *
 * scheduleTurn                          - captures a finished exchange and runs the turn in the background
 * runExtractionPass                     - runs the extraction tiers over given stretches of chat
 * runManualPass                         - one full pass over the recent chat, now (/sm-extract)
 * stableCutoff                          - index up to which the chat can no longer be swiped away
 * getStableExtractionWindow             - last N settled messages
 * getSmartExtractionWindow              - settled messages since the last pass, with a minimum of context
 * getStableExtractionWindowWithFallback - stable window, or the plain tail of a very short chat
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { MODULE_NAME, META_KEY, ARC_WINDOW_MESSAGES } from './constants.js';
import { memory_sources, getMemoryCallTotals } from './generate.js';
import { shouldCompact, runCompaction, injectSummary } from './compaction.js';
import {
  extractAndStoreMemories,
  consolidateMemories,
  injectMemories,
  isReadOnly,
  injectRelationshipHistory,
} from './longterm.js';
import { updateLastActive } from './recap.js';
import {
  extractSessionMemories,
  consolidateSessionMemories,
  injectSessionMemories,
  loadSessionMemories,
} from './session.js';
import {
  processSceneBreak,
  injectSceneHistory,
  linkMemoriesToLastScene,
  getSceneStart,
  ensureSceneStart,
  findLatestExchangeStart,
} from './scenes.js';
import { extractArcs, injectArcs, loadArcSummaries, syncResolvedArcsToGroup } from './arcs.js';
import { checkContinuity, generateRepair, injectRepair, clearRepair } from './continuity.js';
import { getHardwareProfile } from './embeddings.js';
import { generateCanon, injectCanon } from './canon.js';
import { generateProfiles, injectProfiles, profilesOutdated } from './profiles.js';
import { ensureCharacterMigrated } from './graph-migration.js';
import { classifyTurn, setPassTurnType } from './memory-utils.js';
import {
  state,
  CHAT_SWITCHED,
  chatSwitchGuard,
  getChatCharacters,
  getSelectedCharacterName,
} from './pipeline-state.js';
import { maybeInjectUnified } from './unified-inject.js';
import { smLog } from './logging.js';
import {
  isEpistemicEnabled,
  extractEpistemicKnowledge,
  injectEpistemicKnowledge,
} from './epistemic.js';
import { runStateCardExtraction, injectStateLedger, isStateLedgerEnabled } from './state-ledger.js';
import { updateEntityPanel } from './ui-entities.js';
import { updateLongTermUI, updateSessionUI } from './ui-memories.js';
import {
  updateShortTermUI,
  updateScenesUI,
  updateArcsUI,
  updateProfilesUI,
  updateRelationshipHistoryUI,
  updateEpistemicUI,
} from './ui-story.js';
import {
  setStatusMessage,
  updateTokenDisplay,
  updateEmbeddingNotice,
  setContinuityBadge,
  showContinuityResult,
  showQueuedRepair,
  startActivityLoader,
  stopActivityLoader,
} from './ui.js';
import { autoTuneBudgets } from './budgets.js';

/** Returns the settings object for this extension. */
function getSettings() {
  return extension_settings[MODULE_NAME];
}

// How a pass refreshes the panel when it has stored something: politely. The
// list functions skip a redraw marked `background` while the user has an
// editor open there, so a pass that finishes does not wipe a half-typed edit.
const PASS_REFRESH = { background: true };

// ---- Extraction windows -------------------------------------------------

/**
 * Returns the index up to which the chat is settled. The newest reply can
 * still be swiped away, so while the chat ends in one it is left out: its
 * content is picked up on the next turn, once the user has answered it.
 *
 * @param {Array} chat - Full chat array from SillyTavern context.
 * @returns {number} Exclusive end index of the settled part of the chat.
 */
export function stableCutoff(chat) {
  if (!Array.isArray(chat) || chat.length === 0) return 0;
  const last = chat[chat.length - 1];
  return last && !last.is_user && !last.is_system ? chat.length - 1 : chat.length;
}

/**
 * Returns a stable extraction window that excludes the currently swipable
 * assistant reply (the trailing non-user message). This prevents storing
 * memories from temporary swipe candidates the user may discard.
 *
 * @param {Array} chat - Full chat array from SillyTavern context.
 * @param {number} windowSize - Max number of messages to return.
 * @returns {Array} Stable message slice safe for extraction.
 */
export function getStableExtractionWindow(chat, windowSize) {
  const cutoff = stableCutoff(chat);
  if (cutoff <= 0) return [];
  return chat.slice(Math.max(0, cutoff - windowSize), cutoff);
}

/**
 * Smart extraction window for the memory tiers.
 *
 * On the first pass (lastCutoff null) falls back to maxWindow. On later
 * passes, starts just after the last processed message but always includes
 * at least extractEvery * 2 messages so the model has enough context to make
 * meaningful distinctions. Capped at maxWindow to avoid unbounded growth when
 * the chat has advanced a long way since the last pass.
 *
 * @param {Array} chat - Full chat array from SillyTavern context.
 * @param {number|null} lastCutoff - Exclusive end index used in the previous pass, or null.
 * @param {number} extractEvery - Current extraction interval setting.
 * @param {number} maxWindow - Hard cap on window size.
 * @returns {Array} Stable message slice.
 */
export function getSmartExtractionWindow(chat, lastCutoff, extractEvery, maxWindow) {
  const cutoff = stableCutoff(chat);
  if (cutoff <= 0) return [];

  let start;
  if (lastCutoff === null || lastCutoff === undefined) {
    start = Math.max(0, cutoff - maxWindow);
  } else {
    const minContextStart = cutoff - extractEvery * 2;
    start = Math.max(Math.min(lastCutoff, minContextStart), cutoff - maxWindow, 0);
  }
  return chat.slice(start, cutoff);
}

/**
 * Stable extraction window with a fallback for small or new chats.
 *
 * @param {Array} chat - Full chat array from SillyTavern context.
 * @param {number} windowSize - Max number of messages to return.
 * @returns {Array} Stable message slice, or the plain tail of the chat if none exists yet.
 */
export function getStableExtractionWindowWithFallback(chat, windowSize) {
  const stable = getStableExtractionWindow(chat, windowSize);
  if (stable.length > 0) return stable;

  if (!Array.isArray(chat) || chat.length === 0) return [];
  return chat.slice(Math.max(0, chat.length - windowSize));
}

/**
 * Describes what a memory pass cost, for the status line and the verbose log.
 * @param {{calls: number, ms: number}} before - getMemoryCallTotals() reading taken when the pass started.
 * @returns {string} For example "6 model calls, 48s". Empty when no call was made.
 */
function describePassCost(before) {
  const after = getMemoryCallTotals();
  const calls = after.calls - before.calls;
  if (calls <= 0) return '';
  const seconds = Math.round((after.ms - before.ms) / 1000);
  return `${calls} model call${calls === 1 ? '' : 's'}, ${seconds}s`;
}

// ---- The extraction pass ------------------------------------------------

/**
 * Runs the extraction tiers over the given stretches of chat, one model call
 * at a time: session memories, long-term memories for each character, story
 * arcs, the state ledger, then profiles and canon. Each tier is skipped when
 * it is switched off or the chat is read-only.
 *
 * The tiers run sequentially on purpose. Parallel model calls overwhelm local
 * hardware and gain nothing on a backend that serialises requests, and they
 * would race on SillyTavern's response-length override.
 *
 * `stopped` is checked before every step and handed to the tiers as their
 * abort check. Once it returns true no further model call is started and
 * nothing more is written or injected.
 *
 * @param {object} pass
 * @param {Array} pass.sessionMessages - Messages for session extraction.
 * @param {Array} pass.longtermMessages - Messages for long-term extraction and the state ledger.
 * @param {Array} pass.arcMessages - Messages for arc extraction.
 * @param {string[]} pass.characters - The characters whose long-term memories, profiles and canon are updated.
 * @param {string|null} pass.panelCharacter - The character whose injections and panels are the current ones.
 * @param {string|null} [pass.groupId] - Set in a group chat. Each character then only reads their own replies and the user's.
 * @param {function(): boolean} [pass.stopped] - Returns true once the pass must not continue.
 * @param {boolean} [pass.refreshInjections=true] - Re-inject session and long-term memories after extracting.
 * @param {boolean} [pass.telemetry=false] - The pass follows a real reply: count injected memories as used.
 * @param {boolean} [pass.linkToScene=false] - Link new session memories to the most recent scene.
 * @param {boolean} [pass.withProfiles=true] - Regenerate profiles, and canon when an arc resolved.
 * @param {function(string): void} [pass.onStep] - Called with a short description before each step.
 * @param {function(string, number): void} [pass.onConsolidated] - Called when consolidation merged long-term memories.
 * @returns {Promise<{stored: number, completed: boolean, failed: Error|null}>} Items stored, whether
 *   the pass ran to its end, and the error of a session or long-term call that failed. After a failure
 *   the messages were not read: the caller must not move the extraction position past them.
 */
export async function runExtractionPass({
  sessionMessages = [],
  longtermMessages = [],
  arcMessages = [],
  characters = [],
  panelCharacter = null,
  groupId = null,
  stopped = () => false,
  refreshInjections = true,
  telemetry = false,
  linkToScene = false,
  withProfiles = true,
  onStep = null,
  onConsolidated = null,
}) {
  const settings = getSettings();
  const isGroup = !!groupId;
  // In a solo chat the persistent arcs and the entity registry belong to the
  // character. A group has its own arc store and uses the chat's entities.
  const soloCharacter = isGroup ? null : (characters[0] ?? null);
  let stored = 0;
  // The error of a session or long-term call that failed (model unreachable,
  // a timeout). The other tiers still run, but the pass has not read its
  // messages, and whoever keeps the extraction position must leave it.
  let failed = null;
  const checkpoint = () => {
    if (stopped()) throw CHAT_SWITCHED;
  };

  try {
    // ---- Session memories: chat-wide, one store for everyone in the chat.
    checkpoint();
    if (settings.session_enabled && sessionMessages.length > 0 && !isReadOnly()) {
      onStep?.('extracting session');
      // Remember which memories existed so the new ones can be linked to the
      // current scene afterwards.
      const priorIds = new Set(
        loadSessionMemories()
          .map((m) => m.id)
          .filter(Boolean),
      );
      const count = await extractSessionMemories(sessionMessages, stopped).catch((err) => {
        console.error('[SmartMemory] Session extraction error:', err);
        failed ??= err;
        return 0;
      });
      checkpoint();
      // Consolidation fires per type once its threshold is reached.
      if (!state.consolidationRunning) {
        onStep?.('consolidating session');
        state.consolidationRunning = true;
        await consolidateSessionMemories(false, stopped).catch((err) => {
          console.error('[SmartMemory] Session consolidation error:', err);
        });
        state.consolidationRunning = false;
      }
      checkpoint();
      if (refreshInjections) await injectSessionMemories(telemetry);
      updateSessionUI(PASS_REFRESH);
      stored += count;

      // Layer 1 -> layer 2 backlink for three-layer summarization.
      if (linkToScene && settings.scene_enabled && count > 0) {
        const newIds = loadSessionMemories()
          .map((m) => m.id)
          .filter((id) => id && !priorIds.has(id));
        if (newIds.length > 0) {
          await linkMemoriesToLastScene(newIds).catch((err) =>
            console.error('[SmartMemory] Scene memory linking failed:', err),
          );
        }
      }
    }

    // ---- Long-term memories: one store per character.
    let lastInjected = null;
    for (const name of characters) {
      checkpoint();
      // In a group each character reads their own replies plus the user's
      // messages, which address everyone and carry the shared context.
      const messages = isGroup
        ? longtermMessages.filter((m) => m.is_user || m.name === name)
        : longtermMessages;
      if (!settings.longterm_enabled || messages.length === 0 || isReadOnly()) continue;

      onStep?.(`extracting long-term for ${name}`);
      const count = await extractAndStoreMemories(name, messages, setStatusMessage).catch((err) => {
        console.error('[SmartMemory] Long-term extraction error:', err);
        failed ??= err;
        return 0;
      });
      checkpoint();
      // Only worth consolidating when something was added.
      if (count > 0 && settings.consolidation_enabled && !state.consolidationRunning) {
        onStep?.(`consolidating ${name}`);
        state.consolidationRunning = true;
        const removed = await consolidateMemories(name).catch((err) => {
          console.error('[SmartMemory] Consolidation error:', err);
          return 0;
        });
        state.consolidationRunning = false;
        if (removed > 0) onConsolidated?.(name, removed);
      }
      checkpoint();
      // Injected once, after extraction and any consolidation. A character
      // other than the panel's is only injected to record which of their
      // memories are in use; the panel's injection is put back below.
      if (refreshInjections && (telemetry || name === panelCharacter)) {
        await injectMemories(name, telemetry);
        injectRelationshipHistory(name);
        lastInjected = name;
      }
      if (name === panelCharacter) {
        updateLongTermUI(name, PASS_REFRESH);
        updateRelationshipHistoryUI(name);
        updateEpistemicUI(name);
      }
      stored += count;
    }
    if (lastInjected && panelCharacter && lastInjected !== panelCharacter) {
      checkpoint();
      await injectMemories(panelCharacter);
      injectRelationshipHistory(panelCharacter);
    }

    // ---- Story arcs: chat-wide. Open arcs are passed to the model in the
    // prompt, so resolution still works for arcs opened before the window.
    checkpoint();
    // Counted first so a resolution in this pass can be detected below: the
    // number of arc summaries only grows when an arc closes.
    const arcSummariesBefore = settings.arcs_enabled ? loadArcSummaries().length : 0;
    if (settings.arcs_enabled && !isReadOnly()) {
      onStep?.('extracting arcs');
      const count = await extractArcs(arcMessages, soloCharacter, stopped).catch((err) => {
        console.error('[SmartMemory] Arc extraction error:', err);
        return 0;
      });
      checkpoint();
      if (isGroup) syncResolvedArcsToGroup(groupId);
      injectArcs();
      updateArcsUI(PASS_REFRESH);
      stored += count;
    }

    // ---- State ledger.
    checkpoint();
    if (!isReadOnly()) {
      if (isStateLedgerEnabled()) onStep?.('updating state ledger');
      await runStateCardExtraction(soloCharacter, longtermMessages, stopped).catch((err) => {
        console.error('[SmartMemory] State ledger extraction error:', err);
      });
      checkpoint();
      injectStateLedger(true);
    }

    if (withProfiles) {
      // ---- Profiles: written from the stored memories, so they come after
      // the extraction tiers. Nothing is asked of the model when the memories
      // and entities are the same as last time.
      for (const name of characters) {
        checkpoint();
        if (!settings.profiles_enabled || isReadOnly()) continue;
        onStep?.(`updating profiles for ${name}`);
        const profiles = await generateProfiles(name, stopped).catch((err) => {
          console.error('[SmartMemory] Profile generation error:', err);
          return null;
        });
        if (profiles && name === panelCharacter && !stopped()) {
          injectProfiles(name);
          updateProfilesUI(profiles);
        }
        // The scheduled regeneration counts from here.
        state.messagesSinceLastProfileRegen = 0;
      }

      // ---- Canon (Profile B only): regenerated when an arc resolved in this
      // pass. Checking for an increase, not just "there are summaries", avoids
      // a model call on every pass once the chat has a few.
      checkpoint();
      if (
        settings.canon_enabled &&
        settings.arcs_enabled &&
        !isReadOnly() &&
        getHardwareProfile() === 'b' &&
        loadArcSummaries().length > arcSummariesBefore
      ) {
        for (const name of characters) {
          checkpoint();
          await generateCanon(name)
            .then(() => {
              if (name === panelCharacter && !stopped()) injectCanon(name);
            })
            .catch((err) => console.error('[SmartMemory] Auto-canon error:', err));
        }
      }
    }

    checkpoint();
    // New entities may have been linked.
    updateEntityPanel(panelCharacter, PASS_REFRESH);
    if (refreshInjections) maybeInjectUnified();
    updateTokenDisplay();
    // The pass is where embeddings are used: the notice follows what it found.
    updateEmbeddingNotice();
    return { stored, completed: true, failed };
  } catch (err) {
    if (err !== CHAT_SWITCHED) throw err;
    return { stored, completed: false, failed };
  }
}

/**
 * Runs one full extraction pass over the recent chat right now, without
 * waiting for the extraction interval. It does what an automatic pass does:
 * the same tiers, the same on/off switches, every member of a group.
 *
 * @returns {Promise<{status: 'done'|'failed'|'busy'|'no-character'|'stopped', stored: number, error?: Error}>}
 *   'failed': a memory call failed. `error` says why; the messages will be read again.
 */
export async function runManualPass() {
  if (state.extractionRunning) return { status: 'busy', stored: 0 };
  const context = getContext();
  const characters = getChatCharacters();
  if (characters.length === 0) return { status: 'no-character', stored: 0 };

  const groupId = context.groupId ?? null;
  const chatChanged = chatSwitchGuard();
  // Taken before any model call, like the automatic pass does.
  const cutoff = stableCutoff(context.chat);
  state.extractionRunning = true;
  try {
    const { stored, completed, failed } = await runExtractionPass({
      sessionMessages: getStableExtractionWindowWithFallback(context.chat, 40),
      longtermMessages: getStableExtractionWindowWithFallback(
        context.chat,
        20 * (groupId ? characters.length : 1),
      ),
      arcMessages: getStableExtractionWindowWithFallback(context.chat, ARC_WINDOW_MESSAGES),
      characters,
      panelCharacter: getSelectedCharacterName(),
      groupId,
      stopped: chatChanged,
      linkToScene: true,
    });
    if (!completed) return { status: 'stopped', stored };
    // The extraction position stays where it was, so the messages are read
    // again by the next pass.
    if (failed) return { status: 'failed', stored, error: failed };

    // The next automatic pass starts where this one ended and waits a full
    // interval, instead of reading the same messages again a turn later.
    state.messagesSinceLastExtraction = 0;
    const meta = context.chatMetadata?.[META_KEY];
    if (meta && cutoff > (meta.lastExtractCutoff ?? 0)) {
      meta.lastExtractCutoff = cutoff;
      context.saveMetadata();
    }
    return { status: 'done', stored };
  } finally {
    saveSettingsDebounced();
    if (!chatChanged.flagsReset()) state.extractionRunning = false;
  }
}

// ---- The steps of a turn ------------------------------------------------

/**
 * Step 1: updates the story summary when the chat has outgrown the context
 * threshold. Awaited before anything else: compaction and the other memory
 * calls both set a response length through SillyTavern's TempResponseLength
 * singleton, and running them at the same time corrupts amount_gen.
 * @param {object} turn
 */
async function compactionStep({ settings, chatChanged }) {
  // Not while a pass from an earlier turn is still running (the handler can
  // be re-entered), and never in a read-only session, so summaryEnd does not
  // move past the hidden window and discarding has nothing to roll back.
  if (
    !settings.compaction_enabled ||
    state.compactionRunning ||
    state.extractionRunning ||
    isReadOnly()
  ) {
    return;
  }
  state.compactionRunning = true;
  let handle = null;
  try {
    if (await shouldCompact()) {
      setStatusMessage('Updating story summary...');
      // Only show the activity indicator for external sources. With the main
      // API, SillyTavern blocks swipes with its own message and a second
      // toast would be redundant.
      const source = settings.source ?? memory_sources.main;
      if (source !== memory_sources.main) {
        handle = startActivityLoader(settings, 'Updating story summary...');
      }
      const summary = await runCompaction();
      if (chatChanged()) return;
      if (summary) {
        injectSummary(summary);
        updateShortTermUI(summary);
        maybeInjectUnified();
        updateTokenDisplay();
        setStatusMessage('Summary updated.');
      } else {
        setStatusMessage('');
      }
    }
  } catch (err) {
    console.error('[SmartMemory] Compaction error:', err);
  } finally {
    stopActivityLoader(handle);
    // After a chat change the flag was reset for the new chat, where another
    // compaction may be holding it now.
    if (!chatChanged.flagsReset()) state.compactionRunning = false;
  }
}

/**
 * Step 2: checks whether the exchange that just ended opens a new scene, and
 * if so summarises the scene that closed. Awaited before extraction for the
 * same reason as compaction: AI detection sets a response length of its own.
 * @param {object} turn
 */
async function sceneStep(turn) {
  const { settings, context, chatChanged, sceneCheckText, prevAiMsgText, exchangeStart } = turn;
  if (!settings.scene_enabled || !sceneCheckText || isReadOnly() || state.extractionRunning) {
    return;
  }
  try {
    // The scene that ends if this exchange opens a new one: everything from
    // the stored scene start up to the exchange.
    ensureSceneStart();
    const endedScene = context.chat.slice(getSceneStart(), exchangeStart);
    const wasBreak = await processSceneBreak(
      sceneCheckText,
      endedScene,
      prevAiMsgText,
      chatChanged,
      exchangeStart,
    );
    if (!wasBreak || chatChanged()) return;
    injectSceneHistory();
    updateScenesUI(PASS_REFRESH);
    maybeInjectUnified();
    updateTokenDisplay();
    // What each character knows is stored under the panel's character. In a
    // group without a selection yet, the first member who replied.
    const epistemicCharacter = turn.panelCharacter() || turn.characters[0] || null;
    if (isEpistemicEnabled() && epistemicCharacter) {
      await extractEpistemicKnowledge(endedScene, epistemicCharacter);
      if (chatChanged()) return;
      injectEpistemicKnowledge(epistemicCharacter, epistemicCharacter, true, true);
    }
    setStatusMessage('Scene break detected.');
  } catch (err) {
    console.error('[SmartMemory] Scene detection error:', err);
  }
}

/**
 * Step 3: counts the turn and, every N turns, runs the extraction pass over
 * what was said since the last one.
 * @param {object} turn
 */
async function extractionStep(turn) {
  const { settings, context, chatChanged, characters, groupId } = turn;
  if (state.extractionRunning) return;

  state.messagesSinceLastExtraction++;
  state.messagesSinceLastProfileRegen++;
  // The smaller of the two intervals, so neither tier falls behind when one
  // is set to run more often than the other.
  const extractEvery = Math.min(
    settings.session_extract_every ?? 3,
    settings.longterm_extract_every ?? 3,
  );
  const label = groupId ? 'Group' : 'Solo';
  smLog(
    `[SmartMemory] ${label} counter: ${state.messagesSinceLastExtraction}/${extractEvery} (extractionRunning=${state.extractionRunning})`,
  );
  if (state.messagesSinceLastExtraction < extractEvery) return;

  // Each tier reads the messages since the last pass, never fewer than
  // extractEvery * 2 so the model has context to judge by. In a group the
  // long-term window is widened by the number of members who replied: it is
  // filtered per member afterwards, and each should still get about 20
  // messages. Arcs read a fixed window so a thread that took a few exchanges
  // to take shape is still seen. Every window is fitted to a character budget
  // inside its extractor, so long messages cannot overflow the context.
  const lastExtractCutoff = context.chatMetadata?.[META_KEY]?.lastExtractCutoff ?? null;
  const sessionMessages = getSmartExtractionWindow(
    context.chat,
    lastExtractCutoff,
    extractEvery,
    40,
  );
  const longtermMessages = getSmartExtractionWindow(
    context.chat,
    lastExtractCutoff,
    extractEvery,
    20 * (groupId ? Math.max(1, characters.length) : 1),
  );
  // If only a fresh reply exists beyond the settled part of the chat, wait for
  // the next turn so swipes settle first. The counter is not reset: nothing
  // was extracted, so the next turn retries at once.
  if (longtermMessages.length === 0 && sessionMessages.length === 0) return;

  // With a refresh period above 1 the long-term and session slots stay as
  // they are between refreshes, so a cloud API's prompt cache remains valid.
  // The chat history covers recent events in the meantime. The stored index
  // is clamped to the chat tip so deleting messages cannot stall refreshes.
  const refreshPeriod = settings.injection_refresh_period ?? 1;
  const lastRefresh = Math.min(
    context.chatMetadata?.[META_KEY]?.lastInjectionRefresh ?? 0,
    Math.max(0, context.chat.length - 1),
  );
  const refreshInjections =
    refreshPeriod <= 1 || context.chat.length - 1 - lastRefresh >= refreshPeriod;

  // Taken before any model call, so messages that arrive while the pass runs
  // are not skipped by the next one.
  const cutoff = stableCutoff(context.chat);

  state.extractionRunning = true;
  state.messagesSinceLastExtraction = 0;
  const passStart = getMemoryCallTotals();
  smLog(`[SmartMemory] ${label} extraction starting at ${new Date().toISOString()}`);
  const soloName = groupId ? null : (characters[0] ?? null);
  setStatusMessage(soloName ? `Extracting memories for ${soloName}...` : 'Extracting memories...');
  const activityHandle = startActivityLoader(settings, 'Extracting memories...');
  try {
    // Classify the turn so the injections made during this pass shift their
    // token budgets toward what the turn needs. The settings themselves are
    // not touched: the injectors ask getInjectBudget(), which applies the
    // shift while a turn type is set.
    setPassTurnType(classifyTurn(context.chat?.at(-1)?.mes ?? ''));

    const { stored, completed, failed } = await runExtractionPass({
      sessionMessages,
      longtermMessages,
      arcMessages: getStableExtractionWindow(context.chat, ARC_WINDOW_MESSAGES),
      characters,
      panelCharacter: turn.panelCharacter(),
      groupId,
      stopped: chatChanged,
      refreshInjections,
      telemetry: true,
      linkToScene: true,
      onConsolidated: (name, removed) => {
        setStatusMessage(`Consolidated ${removed} redundant memories for ${name}.`);
        toastr.info(
          `Merged ${removed} redundant ${removed === 1 ? 'memory' : 'memories'}.`,
          'Smart Memory',
          { timeOut: 3000 },
        );
      },
    });
    if (!completed) {
      smLog(`[SmartMemory] ${label} extraction aborted: chat switched mid-extraction.`);
      return;
    }

    autoTuneBudgets(turn.panelCharacter());
    const passCost = describePassCost(passStart);
    smLog(`[SmartMemory] ${label} extraction finished: ${passCost || 'no model calls'}.`);
    const forWhom = soloName ? ` for ${soloName}` : '';
    if (failed) {
      // A memory call did not get an answer. Saying so beats an empty status
      // line: a model that is not running would otherwise look like a chat
      // with nothing worth remembering. The position is left where it was,
      // so the next pass reads these messages again.
      setStatusMessage(`Memory extraction failed (${failed.message}). It will be tried again.`);
      return;
    }
    setStatusMessage(
      stored > 0
        ? `${stored} item${stored === 1 ? '' : 's'} stored${forWhom}${passCost ? ` (${passCost})` : ''}.`
        : '',
    );

    // Remember where this pass ended so the next one starts from there.
    const meta = context.chatMetadata?.[META_KEY];
    if (meta) {
      meta.lastExtractCutoff = cutoff;
      if (refreshInjections) meta.lastInjectionRefresh = cutoff;
      context.saveMetadata();
    }
  } catch (err) {
    console.error('[SmartMemory] Extraction error:', err);
    if (!chatChanged()) setStatusMessage('');
  } finally {
    smLog(`[SmartMemory] ${label} extraction finished at ${new Date().toISOString()}`);
    stopActivityLoader(activityHandle);
    saveSettingsDebounced();
    // After a chat change these were reset for the new chat, where another
    // pass may be using them now.
    if (!chatChanged.flagsReset()) {
      // End the per-turn budget shift so later injections use the budgets
      // exactly as configured.
      setPassTurnType(null);
      state.extractionRunning = false;
    }
  }
}

/**
 * Step 4 (Profile B only): regenerates profiles between extraction passes
 * once profiles_regen_every turns have gone by. A pass resets the counter, so
 * this only fires on turns without one. Not awaited: it must not hold up the
 * rest of the turn. Profile A leaves it to the passes, extra calls are too
 * expensive on local hardware.
 * @param {object} turn
 */
function scheduledProfileRegen(turn) {
  const { settings, chatChanged, characters } = turn;
  if (
    !settings.profiles_enabled ||
    (settings.profiles_regen_every ?? 0) <= 0 ||
    getHardwareProfile() !== 'b' ||
    isReadOnly() ||
    state.messagesSinceLastProfileRegen < settings.profiles_regen_every
  ) {
    return;
  }
  state.messagesSinceLastProfileRegen = 0;
  for (const name of characters) {
    const handle = startActivityLoader(settings, 'Updating profiles...');
    generateProfiles(name, chatChanged)
      .then((profiles) => {
        if (profiles && !chatChanged() && name === turn.panelCharacter()) {
          injectProfiles(name);
          updateProfilesUI(profiles);
        }
      })
      .catch((err) => {
        console.error('[SmartMemory] Scheduled profile regeneration error:', err);
      })
      .finally(() => stopActivityLoader(handle));
  }
}

/**
 * Chat load: rewrites the profiles this chat already has when they are older
 * than the "Regenerate when older than" setting and the character's memories
 * have changed since (see profilesOutdated). Runs in the background, one
 * member after the other, with the activity toast up while it works.
 *
 * Nothing happens, and nothing is shown, for a chat whose profiles are
 * recent, were written from the memories as they are now, or do not exist.
 */
export function refreshStaleProfiles() {
  const settings = getSettings();
  if (!settings.profiles_enabled || isReadOnly()) return;
  const olderThanMs = (settings.profiles_stale_threshold_minutes ?? 30) * 60 * 1000;
  const due = getChatCharacters().filter((name) => {
    // Group members other than the selected one have not been read yet in
    // this chat load: their stored data may still be in an older format.
    ensureCharacterMigrated(name);
    return profilesOutdated(name, olderThanMs);
  });
  if (due.length === 0) return;

  const chatChanged = chatSwitchGuard();
  const inGroup = Boolean(getContext().groupId);
  const handle = startActivityLoader(settings, 'Updating profiles...');
  (async () => {
    for (const name of due) {
      if (chatChanged()) return;
      const profiles = await generateProfiles(name, chatChanged);
      if (!profiles || chatChanged()) continue;
      // The scheduled regeneration counts from here.
      state.messagesSinceLastProfileRegen = 0;
      // In a group the prompt and the panel hold one member at a time.
      if (inGroup && name !== state.selectedGroupCharacter) continue;
      injectProfiles(name);
      updateProfilesUI(profiles);
      maybeInjectUnified();
      updateTokenDisplay();
    }
  })()
    .catch((err) => console.error('[SmartMemory] Profile refresh on chat load failed:', err))
    .finally(() => stopActivityLoader(handle));
}

/**
 * Step 6 (Profile B only): checks the reply against established facts in the
 * background. The badge in the panel header and the result box update when it
 * finishes; with auto-repair on, a correction is queued for the next reply.
 * On Profile A the check stays manual, it is too expensive for every turn on
 * local hardware. In a group it runs once per round, for the last member who
 * replied, not once per member.
 * @param {object} turn
 */
function automaticContinuityCheck(turn) {
  const { settings, chatChanged, characters, groupId } = turn;
  const characterName = characters.at(-1) ?? null;
  if (
    getHardwareProfile() !== 'b' ||
    !settings.continuity_auto_check ||
    state.continuityCheckRunning ||
    (groupId && !characterName)
  ) {
    return;
  }
  state.continuityCheckRunning = true;
  const handle = startActivityLoader(settings, 'Checking continuity...');
  checkContinuity(characterName)
    .then(async (contradictions) => {
      if (chatChanged()) return;
      setContinuityBadge(contradictions.length);
      // Fill the result box so the contradictions can be read in the panel,
      // the same as after a manual check.
      showContinuityResult(contradictions);
      if (contradictions.length === 0 || !getSettings().continuity_auto_repair) return;
      try {
        const note = await generateRepair(contradictions, characterName);
        if (chatChanged()) return;
        injectRepair(note);
        showQueuedRepair(note, clearRepair);
        toastr.info(
          `${contradictions.length} contradiction${contradictions.length === 1 ? '' : 's'} found - correction queued for next response.`,
          'Smart Memory',
        );
      } catch (repairErr) {
        console.error('[SmartMemory] Auto-repair failed:', repairErr);
        showQueuedRepair(null);
      }
    })
    .catch((err) => {
      console.error('[SmartMemory] Auto-continuity check failed:', err);
    })
    .finally(() => {
      stopActivityLoader(handle);
      if (!chatChanged.flagsReset()) state.continuityCheckRunning = false;
    });
}

/**
 * Step 7 (groups): puts the selected member's injections back. Before each
 * member generates, the slots are swapped to that member, so after a round
 * they hold the last responder's data. The panel and the token display show
 * the selected member, and the slots should match what they show.
 */
async function restoreSelectedMemberInjections() {
  const selected = state.selectedGroupCharacter;
  if (!selected) return;
  await injectMemories(selected);
  injectRelationshipHistory(selected);
  injectEpistemicKnowledge(selected, selected);
  injectCanon(selected);
  injectProfiles(selected);
  maybeInjectUnified();
  updateTokenDisplay();
}

/**
 * Runs the steps of one turn in order. See the module description.
 * @param {object} turn - Built by scheduleTurn.
 */
async function runTurn(turn) {
  const { chatChanged } = turn;
  // The user may have switched chats between the event and this point.
  if (chatChanged()) return;

  await compactionStep(turn);
  if (chatChanged()) return;
  await sceneStep(turn);
  if (chatChanged()) return;
  await extractionStep(turn);
  // Everything below acts on the open chat. If that is no longer the chat
  // this turn belongs to, it is not this turn's business.
  if (chatChanged()) return;

  scheduledProfileRegen(turn);
  // The repair note was injected for the reply that just arrived and must not
  // carry over to the next one.
  clearRepair();
  automaticContinuityCheck(turn);
  if (turn.groupId) await restoreSelectedMemberInjections();
  if (chatChanged()) return;
  await updateLastActive();
}

/**
 * Captures the exchange that just ended and runs the turn's pipeline for it
 * in the background.
 *
 * The work is deferred with setTimeout so the event handler returns at once.
 * SillyTavern awaits all listeners of CHARACTER_MESSAGE_RENDERED before it
 * saves the chat, and a pass can take minutes on a local model.
 *
 * @param {object} exchange
 * @param {string[]} exchange.characters - Solo: the character. Group: the members who replied this round, in order.
 * @param {string|null} [exchange.groupId] - Set in a group chat.
 */
export function scheduleTurn({ characters, groupId = null }) {
  const settings = getSettings();
  const context = getContext();
  const chat = context.chat;

  // The newest reply and the user message before it. Scene detection reads
  // both: transitions are often written by the user ("a year passed") and not
  // echoed in the reply.
  const lastReply = chat.findLast((m) => !m.is_user && !m.is_system && m.mes)?.mes ?? '';
  const lastUserText = chat.findLast((m) => m.is_user && !m.is_system && m.mes)?.mes ?? '';
  // The reply before the newest one, as context for AI scene detection so it
  // can tell a continuation from a real transition.
  const replies = chat.filter((m) => !m.is_user && !m.is_system && m.mes);

  const turn = {
    settings,
    context,
    characters,
    groupId,
    // Captured now, before any await, so nothing is written to another chat
    // if the user switches while a model call is running.
    chatChanged: chatSwitchGuard(),
    // The character whose injections and panels are current. In a group the
    // selection can change while the turn runs, so it is read when needed.
    panelCharacter: () => (groupId ? state.selectedGroupCharacter : (characters[0] ?? null)),
    sceneCheckText: [lastUserText, lastReply].filter(Boolean).join('\n'),
    prevAiMsgText: replies.length >= 2 ? replies[replies.length - 2].mes : '',
    // Where the exchange begins: the user message and the replies to it. If
    // it opens a new scene, everything before this index is the scene that
    // ended. Captured now so later messages cannot move it.
    exchangeStart: findLatestExchangeStart(chat, groupId ? Math.max(1, characters.length) : 1),
  };

  setTimeout(() => runTurn(turn).catch(console.error), 0);
}
