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
 * Main entry point: wires all modules together, manages event handlers,
 * and drives the per-message processing loop.
 *
 * Multi-tier memory and narrative context system:
 *   Short-term    Token-threshold structured summary (progressive compaction).
 *   Long-term     Per-character persistent facts across all sessions.
 *   Session       Detailed within-session facts (scene details, revelations).
 *   Scene history Mini-summaries of completed scenes for scene-transition context.
 *   Story arcs    Open plot threads - promises made, tensions, mysteries.
 *   Away recap    "Previously on..." summary when returning after a long break.
 *   Continuity    Manual check: does the last response contradict known facts?
 *   /sm-search    Slash command: semantic search across all tiers, shows results popup.
 *   Graph view    Force-directed canvas visualization of entities and memories.
 *   Activity      Sticky toastr notification shown during background extraction (startActivityLoader/stopActivityLoader).
 */

import {
  eventSource,
  event_types,
  saveSettingsDebounced,
  setExtensionPrompt,
  extension_prompt_types,
} from '../../../../script.js';
import {
  getContext,
  extension_settings,
  renderExtensionTemplateAsync,
} from '../../../extensions.js';
import {
  MODULE_NAME,
  META_KEY,
  PROMPT_KEY_SHORT,
  PROMPT_KEY_LONG,
  PROMPT_KEY_SESSION,
  PROMPT_KEY_SCENES,
  PROMPT_KEY_ARCS,
  PROMPT_KEY_REPAIR,
  PROMPT_KEY_PROFILES,
  PROMPT_KEY_CANON,
  PROMPT_KEY_TRIGGERED,
  PROMPT_KEY_RELATIONSHIPS,
  PROMPT_KEY_EPISTEMIC,
  PROMPT_KEY_STATE_LEDGER,
  ARC_WINDOW_MESSAGES,
} from './constants.js';
import { memory_sources, abortCurrentMemoryGeneration, getMemoryCallTotals } from './generate.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import {
  ARGUMENT_TYPE,
  SlashCommandArgument,
  SlashCommandNamedArgument,
} from '../../../slash-commands/SlashCommandArgument.js';

import { shouldCompact, runCompaction, injectSummary, loadAndInjectSummary } from './compaction.js';
import {
  extractAndStoreMemories,
  consolidateMemories,
  injectMemories,
  loadCharacterMemories,
  isFreshStart,
  injectRelationshipHistory,
} from './longterm.js';
import { updateLastActive, getAwayHours, generateRecap, displayRecap } from './recap.js';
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
import {
  extractArcs,
  injectArcs,
  loadArcs,
  loadArcSummaries,
  mergePersistentArcs,
  mergeGroupPersistentArcs,
  loadGroupPersistentArcs,
  saveGroupPersistentArcs,
  pruneOrphanedGroupArcs,
} from './arcs.js';
import {
  checkContinuity,
  generateRepair,
  injectRepair,
  clearRepair,
  loadAndInjectRepair,
} from './continuity.js';
import {
  clearEmbeddingCache,
  getHardwareProfile,
  getEmbeddingBatch,
  cosineSimilarity,
} from './embeddings.js';
import { jaccardSimilarity } from './similarity.js';
import { generateCanon, injectCanon } from './canon.js';
import {
  ensureCharacterMigrated,
  ensureChatMigrated,
  loadCharacterEntityRegistry,
  saveCharacterEntityRegistry,
  seedCharacterEntity,
} from './graph-migration.js';
import { generateProfiles, injectProfiles, loadProfiles } from './profiles.js';
import { classifyTurn, adaptiveBudgets } from './memory-utils.js';
import { clearUnifiedSlot, maybeInjectUnified } from './unified-inject.js';
import { registerSmartMemoryMacros } from './macros.js';
import { smLog } from './logging.js';
import {
  isEpistemicEnabled,
  extractEpistemicKnowledge,
  injectEpistemicKnowledge,
  loadAndInjectEpistemicKnowledge,
  resetEpistemicWarnFlag,
} from './epistemic.js';
import {
  runStateCardExtraction,
  injectStateLedger,
  loadAndInjectStateLedger,
} from './state-ledger.js';
import {
  setStatusMessage,
  updateShortTermUI,
  updateLongTermUI,
  updateSessionUI,
  updateScenesUI,
  updateArcsUI,
  updateTokenDisplay,
  updateFreshStartUI,
  updateCanonUI,
  updateProfilesUI,
  updateRelationshipHistoryUI,
  updateEpistemicUI,
  updateEntityPanel,
  updateEmbeddingNotice,
  setContinuityBadge,
  showSearchResults,
  initTooltips,
  initTypePickers,
} from './ui.js';
import { defaultSettings, loadSettings, bindSettingsUI, autoTuneBudgets } from './settings.js';
import { clearTierTrimStats, resetTrimToastFlag, markChatLoadComplete } from './trim-stats.js';

// ---- Module-level state -------------------------------------------------

// Set to true by GENERATION_STARTED (type='normal' only) and cleared by MESSAGE_RECEIVED.
// Used instead of ST's is_send_press to guard onCharacterMessageRendered
// against intermediate streaming renders. is_send_press is still true when
// CHARACTER_MESSAGE_RENDERED fires in non-streaming mode, which would cause
// extraction to be silently skipped. MESSAGE_RECEIVED always fires before
// CHARACTER_MESSAGE_RENDERED in both streaming and non-streaming paths.
// Quiet generations (background calls from other extensions) are intentionally
// excluded - setting the flag for them causes extraction to be skipped when
// another extension fires a quiet generation between MESSAGE_RECEIVED and
// CHARACTER_MESSAGE_RENDERED.
let generationInProgress = false;

// Guards prevent re-entrant model calls if ST fires events faster than
// the previous async job completes.
let messagesSinceLastExtraction = 0;
// Tracks messages since the last profile generation (extraction-pass or scheduled).
// Reset to 0 whenever profiles are regenerated so the two triggers don't stack.
let messagesSinceLastProfileRegen = 0;
let compactionRunning = false;
let extractionRunning = false;
let consolidationRunning = false;
// Guards the Profile B auto-continuity check so at most one runs at a time.
let continuityCheckRunning = false;
// Guards recap generation so a slow model call cannot produce a second toast
// if onChatChangedImpl fires again before updateLastActive() has run.
// Holds a reference to the chatMetadata object for the chat whose recap is
// currently in progress, null when idle. Using the metadata object reference
// as the identity key means:
//   - Same chat double-fire: both calls get the same object reference, so the
//     second call is blocked and the first recap can still display its result.
//   - Navigation away: getContext().chatMetadata returns a different object, so
//     the in-flight recap is correctly discarded at completion time.
// This variable must NOT be reset in the onChatChangedImpl reset block.
let recapRunningForChat = null;

// Set to true when MESSAGE_SENT fires while a recap is in progress. Prevents
// the popup from appearing after the recap finishes - the user already sent a
// message so showing "Previously on..." after the fact would be confusing.
// Reset at the start of each chat load and after each recap completes.
let recapSuppressed = false;

// Active activity loader handle for an in-progress recap, stored at module
// level so the reset block can clear a stuck toast if the chat changes before
// the recap promise settles (e.g. Ollama drops the request on an error).
let activeRecapHandle = null;

// Holds a reference to the chatMetadata object the currently-displayed recap
// overlay belongs to, null when no overlay is showing. Recap generation can
// take minutes, and SillyTavern can fire CHAT_CHANGED/CHAT_LOADED more than
// once for a single chat load (common across extensions). Without this check,
// onChatChangedImpl's unconditional overlay removal at the top of the function
// would wipe a just-displayed recap seconds after it appears whenever a second
// event fires for the SAME chat, not just on an actual chat switch.
let recapOverlayChatMeta = null;

// Set to true by the Cancel button to abort an in-progress catch-up loop.
let catchUpCancelled = false;

// Tracks which character names have responded in the current group chat round.
// Populated by onCharacterMessageRendered when context.groupId is set, cleared
// by onGroupWrapperStarted at the top of each new round.
let respondedThisRound = new Set();

// True once loadAndInjectRepair() has been called for the first character in a
// group round. Prevents the one-shot repair note from being re-injected for
// every subsequent character in the same round.
let repairInjectedThisRound = false;

// Last observed chat length, used to distinguish new messages from swipes.
// CHARACTER_MESSAGE_RENDERED fires on both; swipes do not grow the chat array.
let lastKnownChatLength = 0;

// ---- Activity indicator helpers -----------------------------------------

/**
 * Shows a sticky toastr notification if the activity indicator setting is enabled.
 * Returns the toast element so it can be cleared when the operation finishes.
 * Returns null if the setting is off.
 * @param {object} settings - The Smart Memory settings object.
 * @param {string} [message] - Status text to display.
 * @returns {JQuery|null}
 */
function startActivityLoader(settings, message = 'Processing...') {
  if (!(settings.show_activity_indicator ?? true)) return null;
  return toastr.info(message, 'Smart Memory', {
    timeOut: 0,
    extendedTimeOut: 0,
    tapToDismiss: false,
  });
}

/**
 * Clears the toast returned by startActivityLoader.
 * Safe to call with null (when the setting was off).
 * @param {JQuery|null} handle
 */
function stopActivityLoader(handle) {
  // Use direct DOM removal rather than toastr.clear() - toastr's clear()
  // resolves by queue position rather than by element identity, which causes
  // it to dismiss the wrong toast when multiple toasts exist concurrently
  // (e.g. a continuity check toast still lingering when extraction starts).
  if (handle) handle.remove();
}

/**
 * Returns a stable extraction window that excludes the currently swipable
 * assistant reply (the trailing non-user message in 1:1 chats). This prevents
 * storing memories from temporary swipe candidates the user may discard.
 *
 * The latest assistant reply is naturally included on the next turn after the
 * user responds, so accepted content is still captured with a one-turn delay.
 *
 * @param {Array} chat - Full chat array from SillyTavern context.
 * @param {number} windowSize - Max number of messages to return.
 * @returns {Array} Stable message slice safe for extraction.
 */
function getStableExtractionWindow(chat, windowSize) {
  if (!Array.isArray(chat) || chat.length === 0) return [];

  const last = chat[chat.length - 1];
  const cutoff = last && !last.is_user && !last.is_system ? chat.length - 1 : chat.length;
  if (cutoff <= 0) return [];

  const start = Math.max(0, cutoff - windowSize);
  return chat.slice(start, cutoff);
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

/**
 * Smart extraction window for memory tiers.
 *
 * On first extraction (lastCutoff null) falls back to maxWindow. On subsequent
 * passes, starts from just after the last processed message but always includes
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
function getSmartExtractionWindow(chat, lastCutoff, extractEvery, maxWindow) {
  if (!Array.isArray(chat) || chat.length === 0) return [];

  const last = chat[chat.length - 1];
  const cutoff = last && !last.is_user && !last.is_system ? chat.length - 1 : chat.length;
  if (cutoff <= 0) return [];

  let start;
  if (lastCutoff === null || lastCutoff === undefined) {
    start = Math.max(0, cutoff - maxWindow);
  } else {
    // Start from just after the last processed message, but ensure at least
    // extractEvery * 2 messages of context. Cap at maxWindow so a very old
    // lastCutoff does not produce a huge window.
    const newStart = lastCutoff;
    const minContextStart = cutoff - extractEvery * 2;
    start = Math.max(Math.min(newStart, minContextStart), cutoff - maxWindow, 0);
  }
  return chat.slice(start, cutoff);
}

/**
 * Stable extraction window with fallback for small/new chats.
 *
 * @param {Array} chat - Full chat array from SillyTavern context.
 * @param {number} windowSize - Max number of messages to return.
 * @returns {Array} Stable message slice, or plain tail slice if none exist yet.
 */
function getStableExtractionWindowWithFallback(chat, windowSize) {
  const stable = getStableExtractionWindow(chat, windowSize);
  if (stable.length > 0) return stable;

  if (!Array.isArray(chat) || chat.length === 0) return [];
  const start = Math.max(0, chat.length - windowSize);
  return chat.slice(start);
}

// ---- Helpers ------------------------------------------------------------

/** Returns the settings object for this extension. */
function getSettings() {
  return extension_settings[MODULE_NAME];
}

/** Returns the active character name, or null if no character is loaded. */
function getCurrentCharacterName() {
  const context = getContext();
  return context.name2 || context.characterName || null;
}

// Tracks which group member the settings panel is currently showing.
// Only meaningful when context.groupId is set. Null means "no selection yet"
// which falls back to context.name2 in getSelectedCharacterName.
let selectedGroupCharacter = null;

/**
 * Returns the character name the settings panel should operate on.
 * In group chats this is the explicitly-selected group member; in 1:1 chats
 * it falls through to the standard active-character lookup.
 *
 * @returns {string|null}
 */
function getSelectedCharacterName() {
  if (getContext().groupId) {
    // selectedGroupCharacter is briefly null during chat transitions (reset at
    // the start of onChatChangedImpl, set again after updateGroupCharSelector).
    // Fall back to the DOM selector value so buttons still work during that window.
    return selectedGroupCharacter || $('#sm_group_char_select').val() || null;
  }
  return getCurrentCharacterName();
}

/**
 * Clears all active injection slots. Called when the master toggle is turned
 * off so that no Smart Memory content lingers in the current prompt.
 * This only removes the live prompt injections - stored memories and metadata
 * are not touched. Re-enabling the extension restores them from storage.
 */
function clearAllInjections() {
  const none = extension_prompt_types.NONE;
  setExtensionPrompt(PROMPT_KEY_SHORT, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_LONG, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_SESSION, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_SCENES, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_ARCS, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_REPAIR, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_PROFILES, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_CANON, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_TRIGGERED, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_RELATIONSHIPS, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_EPISTEMIC, '', none, 0);
  setExtensionPrompt(PROMPT_KEY_STATE_LEDGER, '', none, 0);
  clearUnifiedSlot();
  updateTokenDisplay();
}

// ---- Event handlers -----------------------------------------------------

/**
 * Fires after each AI message is rendered (registered with makeLast so Smart
 * Memory runs after all other extensions have processed the message).
 *
 * Swipe detection: CHARACTER_MESSAGE_RENDERED fires on swipes (alternative
 * generations) as well as on new messages. ST passes a `type` parameter -
 * 'swipe', 'impersonate', and 'quiet' should not trigger extraction. The type
 * check is the primary guard; the length comparison is kept as a belt-and-
 * suspenders fallback for any ST version that omits the parameter.
 *
 * Orchestration order (new messages only):
 *   1. Check for compaction threshold and run if needed (async, non-blocking).
 *   2. Check for scene break in the latest message (async, non-blocking).
 *   3. Every N messages: batch extraction for session + long-term + arcs.
 *   4. Update lastActive timestamp for the away recap system.
 *
 * The entire async pipeline (steps 1-7) is deferred via setTimeout(fn, 0) so
 * the handler returns before any model call begins. This prevents the non-
 * streaming path from holding ST's CHARACTER_MESSAGE_RENDERED emit open for the
 * full extraction duration (several seconds on Ollama), which blocks ST's
 * saveChatConditional. All cross-chat races are still guarded by chatLoadId.
 *
 * Compaction and extraction both pass a responseLength to ST's generateRaw /
 * generateQuietPrompt, which temporarily modifies the global amount_gen via
 * ST's TempResponseLength singleton. Running them concurrently corrupts that
 * singleton and leaves amount_gen at the extraction value. They therefore run
 * sequentially: compaction first, extraction only after compaction completes.
 * Compaction is also gated on !extractionRunning so a re-entrant handler call
 * (possible after the deferral) cannot start compaction while a previous turn's
 * extraction is still running. Compaction fires infrequently (only at the
 * context threshold) so the latency cost is negligible in practice.
 */
async function onCharacterMessageRendered(messageId, type) {
  // Skip intermediate streaming renders - MESSAGE_RECEIVED clears this flag
  // before the final CHARACTER_MESSAGE_RENDERED fires in both streaming and
  // non-streaming paths, so extraction only runs once per completed message.
  if (generationInProgress) return;

  const settings = getSettings();
  if (!settings.enabled) return;

  const context = getContext();
  if (!context.chat || context.chat.length === 0) return;

  // ST passes a type string for non-committed generations. Skip these - the user
  // has not settled on a final message so nothing should be extracted or stored.
  // 'continue' extends the current message in place and may be swiped away;
  // its content will be captured on the next real extraction pass.
  if (type === 'swipe' || type === 'continue' || type === 'impersonate' || type === 'quiet') {
    updateLastActive().catch(console.error);
    return;
  }

  // Belt-and-suspenders fallback: if type is absent (older ST version) fall back
  // to the length comparison. A swipe replaces the last message in-place without
  // growing the chat array, so a non-growing length means skip.
  const currentLength = context.chat.length;
  const isSwipe = currentLength <= lastKnownChatLength;
  lastKnownChatLength = currentLength;
  if (isSwipe) {
    updateLastActive().catch(console.error);
    return;
  }

  // In group chats, all round-level work (extraction, compaction, scene detection,
  // continuity) runs in onGroupWrapperFinished. Here we just track participation.
  // Injection is handled by onGroupMemberDrafted before each character
  // generates, so there is nothing further to do here.
  if (context.groupId) {
    const name = getCurrentCharacterName();
    if (name) respondedThisRound.add(name);

    updateLastActive().catch(console.error);
    return;
  }

  const characterName = getCurrentCharacterName();

  // Capture the current chat generation so we can abort before any write if
  // the user switches chats while a model call is in progress.
  const capturedGen = chatLoadId;
  const chatChanged = () => chatLoadId !== capturedGen;

  const lastMsg = context.chat
    .slice()
    .reverse()
    .find((m) => !m.is_user && !m.is_system && m.mes);
  const lastMsgText = lastMsg?.mes ?? '';

  // Also grab the last user message so scene break detection catches
  // transitions the user wrote (e.g. "a year passed") that the AI may
  // not have echoed back in its own response.
  const lastUserMsg = context.chat
    .slice()
    .reverse()
    .find((m) => m.is_user && !m.is_system && m.mes);
  const lastUserMsgText = lastUserMsg?.mes ?? '';

  // Previous AI message - passed to scene break detection as context so the
  // model can distinguish a continuation from a genuine transition.
  const aiMessages = context.chat.filter((m) => !m.is_user && !m.is_system && m.mes);
  const prevAiMsgText = aiMessages.length >= 2 ? aiMessages[aiMessages.length - 2].mes : '';

  // Where the exchange that was just completed begins. If it turns out to open
  // a new scene, everything before this index is the scene that ended.
  // Captured now so messages arriving during the awaits below cannot move it.
  const exchangeStart = findLatestExchangeStart(context.chat);

  // Defer the async pipeline so this handler returns immediately. ST awaits all
  // CHARACTER_MESSAGE_RENDERED listeners before continuing to saveChatConditional;
  // returning here lets that proceed while extraction runs in the background.
  setTimeout(() => {
    (async () => {
      // Guard: if the user switched chats in the gap between the event handler
      // returning and this timeout firing, bail immediately. Without this check,
      // compaction evaluates the new chat and injectCanon briefly injects the
      // previous character's canon into the wrong chat.
      if (chatChanged()) return;

      // Step 1: compaction - awaited before extraction to prevent concurrent use
      // of ST's TempResponseLength singleton, which would corrupt amount_gen.
      // Also gated on !extractionRunning: after the deferral a re-entrant handler
      // call (new message during extraction) must not start compaction concurrently.
      // Gated by !isFreshStart() so read-only sessions never advance summaryEnd
      // past the ghosted window; the discard path then has nothing to roll back.
      if (
        settings.compaction_enabled &&
        !compactionRunning &&
        !extractionRunning &&
        !isFreshStart()
      ) {
        compactionRunning = true;
        try {
          const needed = await shouldCompact();
          if (needed) {
            setStatusMessage('Updating story summary...');
            // Only show the activity indicator for external sources - with the main
            // API, ST's own pipeline blocks swipes with its own message so a second
            // toast would be redundant.
            const source = extension_settings[MODULE_NAME]?.source ?? memory_sources.main;
            const compactionHandle =
              source !== memory_sources.main
                ? startActivityLoader(settings, 'Updating story summary...')
                : null;
            const summary = await runCompaction();
            stopActivityLoader(compactionHandle);
            if (summary) {
              injectSummary(summary);
              injectCanon(characterName);
              updateShortTermUI(summary);
              updateTokenDisplay();
              setStatusMessage('Summary updated.');
            } else {
              setStatusMessage('');
            }
          }
        } catch (err) {
          console.error('[SmartMemory] Compaction error:', err);
        } finally {
          compactionRunning = false;
        }
      }

      // Step 2: scene break detection - awaited before extraction for the same
      // reason as compaction: the AI detection path uses responseLength: 5 which
      // would corrupt amount_gen if it raced with extraction.
      // Also gated on !extractionRunning for the same re-entry reason as step 1.
      // Check both the AI response and the preceding user message - transitions
      // are often written by the user and not echoed by the AI.
      // Gated by !isFreshStart() so no scene summaries are written during read-only.
      const sceneCheckText = [lastUserMsgText, lastMsgText].filter(Boolean).join('\n');
      if (settings.scene_enabled && sceneCheckText && !isFreshStart() && !extractionRunning) {
        try {
          // The scene that ends if this exchange opens a new one: everything
          // from the stored scene start up to the exchange.
          ensureSceneStart();
          const endedScene = context.chat.slice(getSceneStart(), exchangeStart);
          const wasBreak = await processSceneBreak(
            sceneCheckText,
            endedScene,
            prevAiMsgText,
            chatChanged,
            exchangeStart,
          );
          if (wasBreak) {
            injectSceneHistory();
            updateScenesUI();
            updateTokenDisplay();
            if (isEpistemicEnabled()) {
              await extractEpistemicKnowledge(endedScene, characterName);
              injectEpistemicKnowledge(characterName, characterName, true, true);
            }
            setStatusMessage('Scene break detected.');
          }
        } catch (err) {
          console.error('[SmartMemory] Scene detection error:', err);
        }
      }

      // Step 3: batched extraction every N messages.
      // extractEvery uses the smaller of the two intervals so neither tier
      // falls behind if one is configured more frequently than the other.
      if (!extractionRunning) {
        messagesSinceLastExtraction++;
        messagesSinceLastProfileRegen++;
        const extractEvery = Math.min(
          settings.session_extract_every ?? 3,
          settings.longterm_extract_every ?? 3,
        );

        smLog(
          `[SmartMemory] Solo counter: ${messagesSinceLastExtraction}/${extractEvery} (extractionRunning=${extractionRunning})`,
        );

        if (messagesSinceLastExtraction >= extractEvery) {
          extractionRunning = true;
          const passStart = getMemoryCallTotals();
          smLog(`[SmartMemory] Solo extraction starting at ${new Date().toISOString()}`);

          // Use separate windows per tier. Both memory tiers use a smart window
          // that starts from just after the last processed message so already-seen
          // messages are not re-fed on every pass. A minimum of extractEvery * 2
          // messages is always included so the model has enough context to make
          // meaningful distinctions. Arc extraction uses its own fixed window
          // (ARC_WINDOW_MESSAGES) so a thread that took a few exchanges to take
          // shape is still seen. Every window is fitted to a character budget
          // inside the extractor, so long messages cannot overflow the context.
          const lastExtractCutoff = context.chatMetadata?.[META_KEY]?.lastExtractCutoff ?? null;
          const sessionWindow = getSmartExtractionWindow(
            context.chat,
            lastExtractCutoff,
            extractEvery,
            40,
          );
          const longtermWindow = getSmartExtractionWindow(
            context.chat,
            lastExtractCutoff,
            extractEvery,
            20,
          );

          // Determine whether to refresh injection slots this pass. When the
          // refresh period is > 1, long-term and session slots stay stable between
          // refreshes so cloud API prompt caches remain valid. Recent events are
          // covered by chat history during the gap.
          const injRefreshPeriod = settings.injection_refresh_period ?? 1;
          // Clamp the stored index to the current chat tip so message deletions
          // reset the delta to 0 rather than stalling refreshes until the chat
          // regrows past the stale index.
          const injLastRefresh = Math.min(
            context.chatMetadata?.[META_KEY]?.lastInjectionRefresh ?? 0,
            Math.max(0, context.chat.length - 1),
          );
          const shouldRefreshInjections =
            injRefreshPeriod <= 1 || context.chat.length - 1 - injLastRefresh >= injRefreshPeriod;

          // Snapshot the cutoff index now, before any awaits, so messages that
          // arrive during extraction are not silently swallowed by advancing the
          // window boundary after the model calls complete.
          const snapshotLast = context.chat[context.chat.length - 1];
          const snapshotCutoff =
            context.chat.length > 0 &&
            snapshotLast &&
            !snapshotLast.is_user &&
            !snapshotLast.is_system
              ? context.chat.length - 1
              : context.chat.length;

          // If only a fresh assistant reply exists beyond the stable boundary,
          // postpone extraction until the next turn so swipes settle first.
          // Do NOT reset the counter here - no extraction happened, so the next
          // message should retry immediately rather than waiting another extractEvery
          // cycle.
          if (longtermWindow.length === 0 && sessionWindow.length === 0) {
            extractionRunning = false;
            return;
          }

          // Only reset the counter once we know extraction will actually proceed.
          messagesSinceLastExtraction = 0;

          setStatusMessage(`Extracting memories for ${characterName}...`);

          // Run extraction tiers sequentially rather than in parallel.
          // Parallel model calls overwhelm local hardware (RTX 2080 / 8GB VRAM)
          // and gain nothing on Ollama which serializes requests anyway.
          // Awaiting here also prevents compaction/scene detection on the next
          // message from racing against an ongoing extraction and corrupting
          // ST's TempResponseLength singleton (the same hazard fixed in 1.0.1).
          // Capture original budgets before entering try/finally so the finally
          // block can restore them regardless of where the error occurred.
          const originalBudgets = {
            longterm_inject_budget: settings.longterm_inject_budget,
            session_inject_budget: settings.session_inject_budget,
            scene_inject_budget: settings.scene_inject_budget,
            arcs_inject_budget: settings.arcs_inject_budget,
            profiles_inject_budget: settings.profiles_inject_budget,
          };
          const activityHandle = startActivityLoader(settings, 'Extracting memories...');
          try {
            let total = 0;

            // Classify the current turn and apply adaptive per-tier token budgets.
            // The last AI message drives the classifier; budgets are patched directly
            // into settings so injection calls pick them up without signature changes.
            const lastAiMessage = context.chat?.at(-1)?.mes ?? '';
            const turnType = classifyTurn(lastAiMessage);
            const budgets = adaptiveBudgets(settings, turnType);
            settings.longterm_inject_budget = budgets.longterm;
            settings.session_inject_budget = budgets.session;
            settings.scene_inject_budget = budgets.scenes;
            settings.arcs_inject_budget = budgets.arcs;
            settings.profiles_inject_budget = budgets.profiles;

            if (chatChanged()) throw CHAT_SWITCHED;
            if (settings.session_enabled && sessionWindow.length > 0 && !isFreshStart()) {
              // Snapshot existing memory ids before extraction so we can identify
              // which memories are new and link them to the current scene.
              const priorSessionIds = new Set(
                loadSessionMemories()
                  .map((m) => m.id)
                  .filter(Boolean),
              );

              const count = await extractSessionMemories(sessionWindow, chatChanged).catch(
                (err) => {
                  console.error('[SmartMemory] Session extraction error:', err);
                  return 0;
                },
              );
              // Run session consolidation after extraction - fires per-type when threshold is reached.
              if (!consolidationRunning) {
                consolidationRunning = true;
                await consolidateSessionMemories(false, chatChanged).catch((err) => {
                  console.error('[SmartMemory] Session consolidation error:', err);
                });
                consolidationRunning = false;
              }
              if (shouldRefreshInjections) await injectSessionMemories(true);
              updateSessionUI();
              total += count;

              // Link newly-added session memory ids to the most recent scene entry
              // (layer 1 -> layer 2 backlink for three-layer summarization).
              if (settings.scene_enabled && count > 0) {
                const newIds = loadSessionMemories()
                  .map((m) => m.id)
                  .filter((id) => id && !priorSessionIds.has(id));
                if (newIds.length > 0) {
                  await linkMemoriesToLastScene(newIds).catch((err) =>
                    console.error('[SmartMemory] Scene memory linking failed:', err),
                  );
                }
              }
            }

            if (chatChanged()) throw CHAT_SWITCHED;
            if (
              settings.longterm_enabled &&
              characterName &&
              longtermWindow.length > 0 &&
              !isFreshStart()
            ) {
              const count = await extractAndStoreMemories(
                characterName,
                longtermWindow,
                setStatusMessage,
              ).catch((err) => {
                console.error('[SmartMemory] Long-term extraction error:', err);
                return 0;
              });
              // Run consolidation after extraction if new memories were added.
              if (count > 0 && settings.consolidation_enabled && !consolidationRunning) {
                consolidationRunning = true;
                const removed = await consolidateMemories(characterName).catch((err) => {
                  console.error('[SmartMemory] Consolidation error:', err);
                  return 0;
                });
                consolidationRunning = false;
                if (removed > 0) {
                  setStatusMessage(
                    `Consolidated ${removed} redundant memories for ${characterName}.`,
                  );
                  toastr.info(
                    `Merged ${removed} redundant ${removed === 1 ? 'memory' : 'memories'}.`,
                    'Smart Memory',
                    { timeOut: 3000 },
                  );
                }
              }
              // Inject once after extraction (and any consolidation). Gated by the
              // refresh period so the slot stays stable between refreshes for
              // cloud API prompt cache hits.
              if (shouldRefreshInjections) {
                await injectMemories(characterName, true);
                injectRelationshipHistory(characterName);
              }
              updateLongTermUI(characterName);
              updateRelationshipHistoryUI(characterName);
              updateEpistemicUI(characterName);
              total += count;
            }

            // Snapshot arc summary count before extraction so we can detect a new
            // resolution in this pass (the count only grows when an arc closes).
            const arcSummaryCountBefore = settings.arcs_enabled ? loadArcSummaries().length : 0;

            if (chatChanged()) throw CHAT_SWITCHED;
            if (settings.arcs_enabled && !isFreshStart()) {
              // Arc extraction uses a wider window than other tiers so it can catch
              // arcs opened earlier in the session, but is capped to avoid overflowing
              // the model's context on long chats. Existing arcs are passed to the
              // prompt so resolution still works even outside this window.
              const arcWindow = getStableExtractionWindow(context.chat, ARC_WINDOW_MESSAGES);
              const count = await extractArcs(arcWindow, characterName, chatChanged).catch(
                (err) => {
                  console.error('[SmartMemory] Arc extraction error:', err);
                  return 0;
                },
              );
              injectArcs();
              updateArcsUI();
              total += count;
            }

            if (chatChanged()) throw CHAT_SWITCHED;
            if (!isFreshStart()) {
              await runStateCardExtraction(characterName, longtermWindow, chatChanged).catch(
                (err) => {
                  console.error('[SmartMemory] State ledger extraction error:', err);
                },
              );
              injectStateLedger(true);
            }

            // Regenerate profiles after each extraction pass so they reflect the
            // latest memories. Sequential - same constraint as the other tiers.
            // Skipped in freshStart chats - no new memories were written so
            // regeneration would waste a model call producing the same output.
            if (chatChanged()) throw CHAT_SWITCHED;
            if (settings.profiles_enabled && characterName && !isFreshStart()) {
              await generateProfiles(characterName, chatChanged)
                .then((profiles) => {
                  if (profiles) {
                    injectProfiles(characterName);
                    updateProfilesUI(profiles);
                  }
                })
                .catch((err) => console.error('[SmartMemory] Profile generation error:', err));
              // Reset the scheduled-regen counter since we just regenerated.
              messagesSinceLastProfileRegen = 0;
            }

            // Profile B only: auto-regenerate canon when a new arc resolved this
            // pass. Gating on an increase (not just count >= 2) avoids a model call
            // on every extraction batch once the chat has two summaries.
            if (chatChanged()) throw CHAT_SWITCHED;
            if (
              settings.canon_enabled &&
              settings.arcs_enabled &&
              characterName &&
              !isFreshStart() &&
              getHardwareProfile() === 'b' &&
              loadArcSummaries().length > arcSummaryCountBefore
            ) {
              await generateCanon(characterName)
                .then(() => injectCanon(characterName))
                .catch((err) => console.error('[SmartMemory] Auto-canon error:', err));
            }

            // Refresh entity panel after extraction since new entities may have been linked.
            updateEntityPanel(characterName);
            if (shouldRefreshInjections) maybeInjectUnified();
            updateTokenDisplay();
            autoTuneBudgets(characterName);
            const passCost = describePassCost(passStart);
            smLog(`[SmartMemory] Solo extraction finished: ${passCost || 'no model calls'}.`);
            setStatusMessage(
              total > 0
                ? `${total} item${total === 1 ? '' : 's'} stored for ${characterName}${passCost ? ` (${passCost})` : ''}.`
                : '',
            );

            // Persist the cutoff so the next extraction pass knows where this one ended.
            // Use the index snapshotted before the model calls so messages that arrived
            // during extraction are not skipped on the next pass.
            const metaAfter = context.chatMetadata?.[META_KEY];
            if (metaAfter) {
              metaAfter.lastExtractCutoff = snapshotCutoff;
              if (shouldRefreshInjections) metaAfter.lastInjectionRefresh = snapshotCutoff;
              context.saveMetadata();
            }
          } catch (err) {
            if (err === CHAT_SWITCHED) {
              smLog('[SmartMemory] Extraction aborted: chat switched mid-extraction.');
            } else {
              console.error('[SmartMemory] Extraction error:', err);
            }
            setStatusMessage('');
          } finally {
            smLog(`[SmartMemory] Solo extraction finished at ${new Date().toISOString()}`);
            stopActivityLoader(activityHandle);
            // Restore original budget settings so chat-load / settings-change injection
            // paths use the user's configured values, not this turn's adapted values.
            // saveSettingsDebounced is called here rather than inside the try block to
            // ensure the debounce never fires while adapted budgets are still patched in.
            // On Ollama, LLM calls take several seconds - long enough for a 1000ms debounce
            // to fire with wrong values and persist them to disk.
            Object.assign(settings, originalBudgets);
            saveSettingsDebounced();
            extractionRunning = false;
          }
        }
      }

      // Step 4 (Profile B only): scheduled profile regeneration between extraction passes.
      // Fires when profiles_regen_every > 0 and enough messages have elapsed since the
      // last generation (extraction-pass or a previous scheduled regen). Fire-and-forget
      // so it does not block the handler. Profile A skips this - profiles regenerate on
      // extraction passes there and extra calls are too expensive on local hardware.
      if (
        settings.profiles_enabled &&
        (settings.profiles_regen_every ?? 0) > 0 &&
        getHardwareProfile() === 'b' &&
        characterName &&
        !isFreshStart() &&
        messagesSinceLastProfileRegen >= settings.profiles_regen_every
      ) {
        messagesSinceLastProfileRegen = 0;
        const schedProfileHandle = startActivityLoader(settings, 'Updating profiles...');
        generateProfiles(characterName, chatChanged)
          .then((profiles) => {
            stopActivityLoader(schedProfileHandle);
            if (profiles) {
              injectProfiles(characterName);
              updateProfilesUI(profiles);
            }
          })
          .catch((err) => {
            stopActivityLoader(schedProfileHandle);
            console.error('[SmartMemory] Scheduled profile regeneration error:', err);
          });
      }

      // Step 5: clear any pending continuity repair - it was injected for this
      // response turn and should not carry over to the next message.
      clearRepair();

      // Step 6 (Profile B only): silent continuity check after each AI turn.
      // Fire-and-forget so it does not block the event handler while the model
      // responds. The badge in the settings header updates when the check finishes.
      // On Profile A (local hardware) this stays manual-only - too expensive for
      // every turn on an RTX 2080.
      if (
        getHardwareProfile() === 'b' &&
        settings.continuity_auto_check &&
        !continuityCheckRunning
      ) {
        continuityCheckRunning = true;
        const continuityHandle = startActivityLoader(settings, 'Checking continuity...');
        checkContinuity(characterName)
          .then(async (contradictions) => {
            setContinuityBadge(contradictions.length);
            // Populate the result panel so the user can read the contradictions
            // when they open the settings panel - same display as the manual check.
            const $result = $('#sm_continuity_result');
            $result.empty().removeClass('sm_continuity_clean sm_continuity_warn');
            if (contradictions.length === 0) {
              $result.addClass('sm_continuity_clean').text('No contradictions found.').show();
            } else {
              $result.addClass('sm_continuity_warn');
              $result.append('<b>Contradictions found:</b>');
              const $ul = $('<ul>');
              contradictions.forEach((c) => $ul.append($('<li>').text(c)));
              $result.append($ul).show();
              if (getSettings().continuity_auto_repair) {
                try {
                  const note = await generateRepair(contradictions, characterName);
                  injectRepair(note);
                  const $repairBlock = $('<div class="sm_repair_queued">');
                  $repairBlock.append($('<p>').text('Correction queued for next response:'));
                  $repairBlock.append($('<p class="sm_repair_note">').text(note));
                  const $cancel = $(
                    '<button class="menu_button sm_repair_cancel">Cancel correction</button>',
                  );
                  $cancel.on('click', () => {
                    clearRepair();
                    $repairBlock.remove();
                  });
                  $repairBlock.append($cancel);
                  $result.append($repairBlock);
                  toastr.info(
                    `${contradictions.length} contradiction${contradictions.length === 1 ? '' : 's'} found - correction queued for next response.`,
                    'Smart Memory',
                  );
                } catch (repairErr) {
                  console.error('[SmartMemory] Auto-repair failed:', repairErr);
                  $result.append(
                    $('<p class="sm_repair_queued">').text(
                      'Correction could not be generated - check console.',
                    ),
                  );
                }
              }
            }
          })
          .catch((err) => {
            console.error('[SmartMemory] Auto-continuity check failed:', err);
          })
          .finally(() => {
            stopActivityLoader(continuityHandle);
            continuityCheckRunning = false;
          });
      }

      // Step 7: update lastActive so the away recap threshold stays accurate.
      updateLastActive().catch(console.error);
    })().catch(console.error);
  }, 0);
}

// Debounce timer for onChatChanged. ST fires both CHAT_LOADED and CHAT_CHANGED
// on a fresh load, sometimes before context.groupId is set. Collapsing them
// into one deferred run ensures the context is stable before we act on it.
let chatChangedTimer = null;

// Incremented each time onChatChangedImpl starts. Async callbacks (recap, extraction)
// capture this value and bail out if it has changed by the time they resolve - prevents
// a slow operation from a previous chat writing into a different chat's metadata.
let chatLoadId = 0;

// Sentinel thrown inside the extraction try/finally when a chat switch is detected
// mid-extraction. Caught separately from real errors so it is not logged as a failure.
const CHAT_SWITCHED = Symbol('chat-switched');

function onChatChanged() {
  clearTimeout(chatChangedTimer);
  chatChangedTimer = setTimeout(() => onChatChangedImpl().catch(console.error), 100);
}

/**
 * Fires when a chat is loaded or switched (debounced via onChatChanged).
 * Resets all module-level state, restores stored injections, and generates
 * an away recap if the user has been gone longer than the configured threshold.
 */
async function onChatChangedImpl() {
  ++chatLoadId;

  // Reset per-load flags so warnings and trim indicators start fresh for the new chat.
  resetEpistemicWarnFlag();
  clearTierTrimStats();
  resetTrimToastFlag();

  // Dismiss any recap overlay from the previous chat immediately - it is modal
  // and blocks input, so leaving it up over the new chat is confusing. Only
  // remove it on an actual chat switch - SillyTavern can fire CHAT_CHANGED/
  // CHAT_LOADED more than once for the same chat load, and a duplicate event
  // here must not wipe a recap that was just displayed for this same chat.
  if (recapOverlayChatMeta !== getContext().chatMetadata) {
    $('#sm_recap_overlay').remove();
    recapOverlayChatMeta = null;
  }

  messagesSinceLastExtraction = 0;
  messagesSinceLastProfileRegen = 0;
  compactionRunning = false;
  extractionRunning = false;
  continuityCheckRunning = false;
  recapSuppressed = false;
  catchUpCancelled = true;
  stopActivityLoader(activeRecapHandle);
  activeRecapHandle = null;
  respondedThisRound = new Set();
  selectedGroupCharacter = null;
  setContinuityBadge(null);
  setStatusMessage('');
  // Initialise to the current chat length so the first CHARACTER_MESSAGE_RENDERED
  // after a chat load is not mistaken for a new message when the user swipes
  // immediately without generating anything first. A swipe does not grow the
  // chat array, so currentLength <= lastKnownChatLength correctly identifies it.
  lastKnownChatLength = getContext().chat?.length ?? 0;
  clearEmbeddingCache();
  clearUnifiedSlot();

  // Migrate chat data first - no character name needed, operates on chatMetadata.
  // Fast no-op when the container is already at the current schema version.
  await ensureChatMigrated();

  // Remove group arc stores for groups that no longer exist. Runs once per
  // chat load; cheap enough that it does not need further throttling.
  pruneOrphanedGroupArcs();

  const settings = getSettings();
  if (!settings.enabled) return;

  // Pin where the scene in progress begins for chats that have no stored
  // start yet, and clamp one that points past the end of a shortened chat.
  ensureSceneStart();

  // Group chats: clear stale slots first (they may hold content from the
  // previous session's last responder), then inject fresh. onGroupMemberDrafted
  // will overwrite the character-specific slots before each Generate().
  if (getContext().groupId) {
    clearAllInjections();
    const summary = loadAndInjectSummary();
    updateShortTermUI(summary);
    injectSceneHistory();
    // Merge group-level persistent arcs into this chat before injecting.
    await mergeGroupPersistentArcs(getContext().groupId);
    injectArcs();
    updateScenesUI();
    updateArcsUI();

    // Show the group character selector and pre-populate panels and token
    // display for whichever member is selected (first member by default).
    updateGroupCharSelector();
    // Migrate the selected character's data container before any reads so that
    // confidence/decay fields and other v2+ additions are present. Other members
    // are migrated lazily on their first onGroupMemberDrafted.
    if (selectedGroupCharacter) ensureCharacterMigrated(selectedGroupCharacter);
    await injectMemories(selectedGroupCharacter);
    injectRelationshipHistory(selectedGroupCharacter);
    loadAndInjectEpistemicKnowledge(selectedGroupCharacter, selectedGroupCharacter);
    loadAndInjectStateLedger();
    await injectSessionMemories();
    injectCanon(selectedGroupCharacter);
    injectProfiles(selectedGroupCharacter);
    loadAndInjectRepair();
    updateLongTermUI(selectedGroupCharacter);
    updateRelationshipHistoryUI(selectedGroupCharacter);
    updateEpistemicUI(selectedGroupCharacter);
    updateSessionUI();
    updateFreshStartUI(isFreshStart());
    updateCanonUI(selectedGroupCharacter);
    updateProfilesUI(loadProfiles(selectedGroupCharacter));
    updateEntityPanel(selectedGroupCharacter);

    maybeInjectUnified();
    updateTokenDisplay();
    autoTuneBudgets(selectedGroupCharacter);
    // Mark load complete so the trim toast can fire on the next injection cycle,
    // not immediately on load before the user has done anything.
    markChatLoadComplete();

    const groupChatMeta = getContext().chatMetadata;
    if (settings.recap_enabled) {
      const hoursAway = getAwayHours();
      if (hoursAway > 0) {
        if (recapRunningForChat === groupChatMeta) {
          // Same chat fired again before the recap finished - already handled.
        } else {
          recapRunningForChat = groupChatMeta;
          setStatusMessage('Generating recap...');
          activeRecapHandle = startActivityLoader(settings, 'Generating recap...');
          const groupRecapHandle = activeRecapHandle;
          generateRecap()
            .then((recap) => {
              stopActivityLoader(groupRecapHandle);
              activeRecapHandle = null;
              const stillThisChat = getContext().chatMetadata === groupChatMeta;
              if (recapRunningForChat === groupChatMeta) recapRunningForChat = null;
              const suppressed = recapSuppressed;
              recapSuppressed = false;
              setStatusMessage('');
              if (!stillThisChat || suppressed) return;
              if (recap) {
                recapOverlayChatMeta = groupChatMeta;
                displayRecap(recap, hoursAway);
              }
            })
            .catch((err) => {
              stopActivityLoader(groupRecapHandle);
              activeRecapHandle = null;
              if (recapRunningForChat === groupChatMeta) recapRunningForChat = null;
              recapSuppressed = false;
              console.error('[SmartMemory] Auto-recap failed:', err);
              setStatusMessage('');
            });
        }
      }
    }

    await updateLastActive();
    return;
  }

  const characterName = getCurrentCharacterName();

  // Migrate character data now that we know which character is active.
  // Fast no-op when already at the current schema version.
  ensureCharacterMigrated(characterName);

  // Seed the active character's canonical name into the long-term entity registry
  // if not already present, so the main character appears in the entity panel and
  // benefits from entity overlap scoring from the first message.
  if (characterName) {
    const ltReg = loadCharacterEntityRegistry(characterName);
    const before = ltReg.length;
    seedCharacterEntity(characterName, ltReg);
    if (ltReg.length > before) {
      saveCharacterEntityRegistry(characterName, ltReg);
      saveSettingsDebounced();
    }
  }

  const freshStart = isFreshStart();

  // Restore all injected context from the previous session.
  const summary = loadAndInjectSummary();
  injectCanon(characterName);
  updateShortTermUI(summary);

  await injectMemories(characterName);
  injectRelationshipHistory(characterName);
  loadAndInjectEpistemicKnowledge(characterName, characterName);
  loadAndInjectStateLedger();

  await injectSessionMemories();
  injectSceneHistory();
  // Merge character-level persistent arcs into this chat before injecting.
  await mergePersistentArcs(characterName);
  injectArcs();
  injectProfiles(characterName);
  loadAndInjectRepair();

  updateLongTermUI(characterName);
  updateRelationshipHistoryUI(characterName);
  updateEpistemicUI(characterName);
  updateFreshStartUI(freshStart);
  updateSessionUI();
  updateScenesUI();
  updateArcsUI();
  updateCanonUI(characterName);
  updateProfilesUI(loadProfiles(characterName));
  maybeInjectUnified();
  updateTokenDisplay();
  autoTuneBudgets(characterName);
  updateEmbeddingNotice();

  // Show a recap popup if the user has been away long enough.
  const soloChatMeta = getContext().chatMetadata;
  if (settings.recap_enabled) {
    const hoursAway = getAwayHours();
    if (hoursAway > 0) {
      if (recapRunningForChat === soloChatMeta) {
        // Same chat fired again before the recap finished - already handled.
      } else {
        recapRunningForChat = soloChatMeta;
        setStatusMessage('Generating recap...');
        activeRecapHandle = startActivityLoader(settings, 'Generating recap...');
        const soloRecapHandle = activeRecapHandle;
        generateRecap()
          .then((recap) => {
            stopActivityLoader(soloRecapHandle);
            activeRecapHandle = null;
            const stillThisChat = getContext().chatMetadata === soloChatMeta;
            if (recapRunningForChat === soloChatMeta) recapRunningForChat = null;
            const suppressed = recapSuppressed;
            recapSuppressed = false;
            setStatusMessage('');
            if (!stillThisChat || suppressed) return;
            if (recap) {
              // Pass hoursAway explicitly - updateLastActive() runs after this
              // async block starts, so getAwayHours() inside displayRecap would
              // return 0 and always show "short break" regardless of actual gap.
              recapOverlayChatMeta = soloChatMeta;
              displayRecap(recap, hoursAway);
            }
          })
          .catch((err) => {
            stopActivityLoader(soloRecapHandle);
            activeRecapHandle = null;
            if (recapRunningForChat === soloChatMeta) recapRunningForChat = null;
            recapSuppressed = false;
            console.error('[SmartMemory] Auto-recap failed:', err);
            setStatusMessage('');
          });
      }
    }
  }

  await updateLastActive();
}

// ---- Group chat helpers -------------------------------------------------

/**
 * Populates the group character selector dropdown with the current group's
 * members, shows the selector row, and sets selectedGroupCharacter to
 * whichever member is currently selected (or the first member if none is).
 * Should be called from onChatChanged when context.groupId is set.
 */
function updateGroupCharSelector() {
  const context = getContext();
  const group = context.groups?.find((g) => g.id === context.groupId);
  if (!group) {
    smLog('[SmartMemory] updateGroupCharSelector: group not found for groupId', context.groupId);
    return;
  }

  const members = (group.members ?? [])
    .map((avatarId) => context.characters.find((c) => c.avatar === avatarId)?.name)
    .filter(Boolean);

  if (members.length === 0) {
    smLog('[SmartMemory] updateGroupCharSelector: no resolvable members in group', group.id);
    return;
  }

  const $select = $('#sm_group_char_select');
  $select.empty();
  for (const name of members) {
    $select.append($('<option>', { value: name, text: name }));
  }

  // Preserve the current selection if the character is still in the group;
  // otherwise default to the first member.
  if (selectedGroupCharacter && members.includes(selectedGroupCharacter)) {
    $select.val(selectedGroupCharacter);
  } else {
    selectedGroupCharacter = members[0];
    $select.val(selectedGroupCharacter);
  }
}

// ---- Group chat handlers ------------------------------------------------

/**
 * Fires at the start of each group chat round (GROUP_WRAPPER_STARTED).
 * Clears the per-round participation set so the new round starts clean.
 *
 * @param {{ type?: string }} [event] - ST event payload; type='quiet' for background generates.
 */
function onGroupWrapperStarted({ type } = {}) {
  // Quiet generates (e.g. the Expressions extension classifying emotion after each round)
  // are not real user turns. Clearing the set here would erase the responders from the
  // preceding real round before onGroupWrapperFinished can loop over them.
  if (type === 'quiet') return;
  respondedThisRound = new Set();
  repairInjectedThisRound = false;
}

/**
 * Fires before each group member generates their response (GROUP_MEMBER_DRAFTED).
 * Swaps all injection slots to the character about to respond so Generate()
 * sees the correct context rather than the previous character's memories.
 *
 * @param {number} chId - ST character array index of the character being drafted.
 */
async function onGroupMemberDrafted(chId) {
  const settings = getSettings();
  if (!settings.enabled) return;

  const context = getContext();
  if (!context.chat) return;

  const characterName = context.characters[chId]?.name;
  if (!characterName) return;

  // Migrate per-character data on first access in this session. Fast no-op
  // once already at the current schema version.
  ensureCharacterMigrated(characterName);

  // Seed the character entity so it appears in the entity panel and benefits
  // from overlap scoring from the first message.
  const ltReg = loadCharacterEntityRegistry(characterName);
  const before = ltReg.length;
  seedCharacterEntity(characterName, ltReg);
  if (ltReg.length > before) {
    saveCharacterEntityRegistry(characterName, ltReg);
    saveSettingsDebounced();
  }

  // Restore all injected context for this character.
  const summary = loadAndInjectSummary();
  injectCanon(characterName);
  updateShortTermUI(summary);

  await injectMemories(characterName);
  injectRelationshipHistory(characterName);
  injectEpistemicKnowledge(characterName, characterName);
  await injectSessionMemories();
  injectSceneHistory();
  injectArcs();
  injectProfiles(characterName);
  // Repair is one-shot - only the first character in a round gets it.
  // Subsequent characters call clearRepair() so the slot doesn't carry over.
  if (!repairInjectedThisRound) {
    loadAndInjectRepair();
    repairInjectedThisRound = true;
  } else {
    clearRepair();
  }

  // The token display is NOT updated here. Injecting this character's slots
  // is correct for the model, but updating the display here would overwrite
  // the selected character's token bars with the generating character's data.
  // onGroupWrapperFinished restores the selected character's slots and
  // updates the display once the entire round is done.
}

/**
 * Fires after all characters in a group round have responded
 * (GROUP_WRAPPER_FINISHED). Runs compaction, scene break detection, and
 * batched extraction once per round rather than once per character response.
 * Profile B continuity also fires once here instead of per-character.
 *
 * @param {{ type?: string }} [event] - ST event payload; type='quiet' for background generates.
 */
async function onGroupWrapperFinished({ type } = {}) {
  // Quiet generates (e.g. the Expressions extension) are not real user turns.
  // Skipping them keeps the extraction counter and respondedThisRound in sync with
  // actual story progress rather than firing on every post-round expression classify.
  if (type === 'quiet') return;
  // Swipes and continues are not committed user turns. GROUP_WRAPPER_FINISHED
  // fires with type='swipe' or type='continue' for these, so without this guard
  // every swipe or /continue increments the extraction counter. The content will
  // be captured correctly once the user sends a real message and extraction fires.
  if (type === 'swipe' || type === 'continue') return;
  if (generationInProgress) return;
  const settings = getSettings();
  if (!settings.enabled) return;
  const context = getContext();
  if (!context.chat || context.chat.length === 0) return;

  // Capture the current chat generation so we can abort before any write if
  // the user switches chats while a model call is in progress.
  const capturedGen = chatLoadId;
  const chatChanged = () => chatLoadId !== capturedGen;

  // Snapshot before any await - onGroupWrapperStarted resets respondedThisRound
  // for the next round and can fire while this function is mid-await if the user
  // sends a new message quickly. Everything below uses the snapshot.
  const roundResponders = new Set(respondedThisRound);

  // Build scene check text from the end of the completed round.
  const lastMsg = context.chat
    .slice()
    .reverse()
    .find((m) => !m.is_user && !m.is_system && m.mes);
  const lastMsgText = lastMsg?.mes ?? '';
  const lastUserMsg = context.chat
    .slice()
    .reverse()
    .find((m) => m.is_user && !m.is_system && m.mes);
  const lastUserMsgText = lastUserMsg?.mes ?? '';
  const aiMessages = context.chat.filter((m) => !m.is_user && !m.is_system && m.mes);
  const prevAiMsgText = aiMessages.length >= 2 ? aiMessages[aiMessages.length - 2].mes : '';

  // Where the round that was just completed begins: the user message and the
  // replies of every member who responded. If the round opens a new scene,
  // everything before this index is the scene that ended.
  const exchangeStart = findLatestExchangeStart(context.chat, Math.max(1, roundResponders.size));

  // Defer the async pipeline - same reason as the solo handler.
  setTimeout(() => {
    (async () => {
      // Guard: bail if the user switched chats during the deferral window.
      if (chatChanged()) return;

      // Step 1: compaction - once per round rather than per character response.
      // Gated by !isFreshStart() and !extractionRunning matching the solo path.
      if (
        settings.compaction_enabled &&
        !compactionRunning &&
        !extractionRunning &&
        !isFreshStart()
      ) {
        compactionRunning = true;
        try {
          const needed = await shouldCompact();
          if (needed) {
            setStatusMessage('Updating story summary...');
            const source = extension_settings[MODULE_NAME]?.source ?? memory_sources.main;
            const compactionHandle =
              source !== memory_sources.main
                ? startActivityLoader(settings, 'Updating story summary...')
                : null;
            const summary = await runCompaction();
            stopActivityLoader(compactionHandle);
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
          compactionRunning = false;
        }
      }

      // Step 2: scene break detection - once for the round using accumulated buffer.
      // Gated by !isFreshStart() and !extractionRunning matching the solo path.
      const sceneCheckText = [lastUserMsgText, lastMsgText].filter(Boolean).join('\n');
      if (settings.scene_enabled && sceneCheckText && !isFreshStart() && !extractionRunning) {
        try {
          // The scene that ends if this round opens a new one: everything
          // from the stored scene start up to the round.
          ensureSceneStart();
          const endedScene = context.chat.slice(getSceneStart(), exchangeStart);
          const wasBreak = await processSceneBreak(
            sceneCheckText,
            endedScene,
            prevAiMsgText,
            chatChanged,
            exchangeStart,
          );
          if (wasBreak) {
            injectSceneHistory();
            updateScenesUI();
            maybeInjectUnified();
            updateTokenDisplay();
            if (isEpistemicEnabled()) {
              // Store under the selected character; fall back to first responder this round.
              const epistemicChar = selectedGroupCharacter || [...roundResponders][0] || null;
              if (epistemicChar) {
                await extractEpistemicKnowledge(endedScene, epistemicChar);
                injectEpistemicKnowledge(epistemicChar, epistemicChar, true, true);
              }
            }
            setStatusMessage('Scene break detected.');
          }
        } catch (err) {
          console.error('[SmartMemory] Scene detection error:', err);
        }
      }

      // Step 3: batched extraction - counter increments once per round, not per
      // character response, so extractEvery=3 means every 3 user turns as intended.
      if (!extractionRunning) {
        messagesSinceLastExtraction++;
        messagesSinceLastProfileRegen++;

        const extractEvery = Math.min(
          settings.session_extract_every ?? 3,
          settings.longterm_extract_every ?? 3,
        );

        smLog(
          `[SmartMemory] Group counter: ${messagesSinceLastExtraction}/${extractEvery} (extractionRunning=${extractionRunning})`,
        );

        if (messagesSinceLastExtraction >= extractEvery) {
          extractionRunning = true;
          const passStart = getMemoryCallTotals();
          smLog(`[SmartMemory] Group extraction starting at ${new Date().toISOString()}`);

          const lastExtractCutoff = context.chatMetadata?.[META_KEY]?.lastExtractCutoff ?? null;
          const sessionWindow = getSmartExtractionWindow(
            context.chat,
            lastExtractCutoff,
            extractEvery,
            40,
          );
          // Scale the raw window by character count so that after per-character
          // filtering each character still gets roughly 20 messages of context.
          const longtermRawSize = 20 * Math.max(1, roundResponders.size);
          const longtermWindow = getSmartExtractionWindow(
            context.chat,
            lastExtractCutoff,
            extractEvery,
            longtermRawSize,
          );

          // Injection refresh period check - same logic as solo path.
          const injRefreshPeriodGroup = settings.injection_refresh_period ?? 1;
          const injLastRefreshGroup = Math.min(
            context.chatMetadata?.[META_KEY]?.lastInjectionRefresh ?? 0,
            Math.max(0, context.chat.length - 1),
          );
          const shouldRefreshInjectionsGroup =
            injRefreshPeriodGroup <= 1 ||
            context.chat.length - 1 - injLastRefreshGroup >= injRefreshPeriodGroup;

          // Snapshot before any awaits - same reason as solo path.
          const snapshotLastGroup = context.chat[context.chat.length - 1];
          const snapshotCutoffGroup =
            context.chat.length > 0 &&
            snapshotLastGroup &&
            !snapshotLastGroup.is_user &&
            !snapshotLastGroup.is_system
              ? context.chat.length - 1
              : context.chat.length;

          if (longtermWindow.length === 0 && sessionWindow.length === 0) {
            extractionRunning = false;
          } else {
            messagesSinceLastExtraction = 0;
            setStatusMessage('Extracting memories...');

            const originalBudgets = {
              longterm_inject_budget: settings.longterm_inject_budget,
              session_inject_budget: settings.session_inject_budget,
              scene_inject_budget: settings.scene_inject_budget,
              arcs_inject_budget: settings.arcs_inject_budget,
              profiles_inject_budget: settings.profiles_inject_budget,
            };
            const activityHandle = startActivityLoader(settings, 'Extracting memories...');

            try {
              let total = 0;

              const lastAiMessage = context.chat?.at(-1)?.mes ?? '';
              const turnType = classifyTurn(lastAiMessage);
              const budgets = adaptiveBudgets(settings, turnType);
              settings.longterm_inject_budget = budgets.longterm;
              settings.session_inject_budget = budgets.session;
              settings.scene_inject_budget = budgets.scenes;
              settings.arcs_inject_budget = budgets.arcs;
              settings.profiles_inject_budget = budgets.profiles;

              if (chatChanged()) throw CHAT_SWITCHED;
              // Session extraction is chat-wide - all characters share one session store.
              if (settings.session_enabled && sessionWindow.length > 0 && !isFreshStart()) {
                const priorSessionIds = new Set(
                  loadSessionMemories()
                    .map((m) => m.id)
                    .filter(Boolean),
                );

                const count = await extractSessionMemories(sessionWindow, chatChanged).catch(
                  (err) => {
                    console.error('[SmartMemory] Session extraction error:', err);
                    return 0;
                  },
                );
                if (!consolidationRunning) {
                  consolidationRunning = true;
                  await consolidateSessionMemories(false, chatChanged).catch((err) => {
                    console.error('[SmartMemory] Session consolidation error:', err);
                  });
                  consolidationRunning = false;
                }
                if (shouldRefreshInjectionsGroup) await injectSessionMemories(true);
                updateSessionUI();
                total += count;

                if (settings.scene_enabled && count > 0) {
                  const newIds = loadSessionMemories()
                    .map((m) => m.id)
                    .filter((id) => id && !priorSessionIds.has(id));
                  if (newIds.length > 0) {
                    await linkMemoriesToLastScene(newIds).catch((err) =>
                      console.error('[SmartMemory] Scene memory linking failed:', err),
                    );
                  }
                }
              }

              if (chatChanged()) throw CHAT_SWITCHED;
              // Long-term extraction and profiles run per character since each
              // character has their own store. Sequential per CLAUDE.md constraint.
              for (const characterName of roundResponders) {
                // Filter to this character's messages plus user messages so the
                // model only sees context directly relevant to the character being
                // extracted. User messages are included because they address all
                // characters and provide shared narrative context.
                const characterLongtermWindow = longtermWindow.filter(
                  (m) => m.is_user || m.name === characterName,
                );

                if (
                  settings.longterm_enabled &&
                  characterLongtermWindow.length > 0 &&
                  !isFreshStart()
                ) {
                  const count = await extractAndStoreMemories(
                    characterName,
                    characterLongtermWindow,
                    setStatusMessage,
                  ).catch((err) => {
                    console.error('[SmartMemory] Long-term extraction error:', err);
                    return 0;
                  });
                  if (count > 0 && settings.consolidation_enabled && !consolidationRunning) {
                    consolidationRunning = true;
                    const removed = await consolidateMemories(characterName).catch((err) => {
                      console.error('[SmartMemory] Consolidation error:', err);
                      return 0;
                    });
                    consolidationRunning = false;
                    if (removed > 0) {
                      setStatusMessage(
                        `Consolidated ${removed} redundant memories for ${characterName}.`,
                      );
                      toastr.info(
                        `Merged ${removed} redundant ${removed === 1 ? 'memory' : 'memories'}.`,
                        'Smart Memory',
                        { timeOut: 3000 },
                      );
                    }
                  }
                  total += count;
                }

                if (settings.profiles_enabled && characterName && !isFreshStart()) {
                  await generateProfiles(characterName, chatChanged)
                    .then((profiles) => {
                      if (profiles) {
                        // Only update the UI panel if this is the character currently
                        // shown in the selector - other characters' profiles are stored
                        // but the display follows the selector.
                        if (characterName === selectedGroupCharacter) updateProfilesUI(profiles);
                      }
                    })
                    .catch((err) => console.error('[SmartMemory] Profile generation error:', err));
                  messagesSinceLastProfileRegen = 0;
                }
              }

              if (chatChanged()) throw CHAT_SWITCHED;
              // Arc extraction is chat-wide - once per round after all characters.
              // Snapshot summary count first so the canon check below can detect a
              // new resolution without re-running extraction.
              const arcSummaryCountBefore = settings.arcs_enabled ? loadArcSummaries().length : 0;

              if (settings.arcs_enabled && !isFreshStart()) {
                const arcWindow = getStableExtractionWindow(context.chat, ARC_WINDOW_MESSAGES);
                const count = await extractArcs(arcWindow, null, chatChanged).catch((err) => {
                  console.error('[SmartMemory] Arc extraction error:', err);
                  return 0;
                });
                injectArcs();
                updateArcsUI();
                total += count;

                // Sync resolved flags into the group persistent store. The solo path
                // handles this inside extractArcs via characterName, but group arc
                // extraction is chat-wide with no single characterName. Any arc now
                // marked resolved in chatMetadata should also be marked resolved in
                // the group store so the state carries into future chats.
                const groupId = context.groupId;
                if (groupId) {
                  const currentArcs = loadArcs();
                  const resolvedContents = new Set(
                    currentArcs.filter((a) => a.resolved).map((a) => a.content),
                  );
                  if (resolvedContents.size > 0) {
                    const groupPersistent = loadGroupPersistentArcs(groupId);
                    let changed = false;
                    for (const p of groupPersistent) {
                      if (resolvedContents.has(p.content) && !p.resolved) {
                        p.resolved = true;
                        changed = true;
                      }
                    }
                    if (changed) saveGroupPersistentArcs(groupId, groupPersistent);
                  }
                }
              }

              if (chatChanged()) throw CHAT_SWITCHED;
              if (!isFreshStart()) {
                await runStateCardExtraction(null, longtermWindow, chatChanged).catch((err) => {
                  console.error('[SmartMemory] State ledger extraction error:', err);
                });
                injectStateLedger(true);
              }

              // Profile B only: auto-regenerate canon per responding character when
              // a new arc resolved this pass. Runs after arc extraction so it can
              // react to arcs closed in this round.
              if (
                settings.canon_enabled &&
                settings.arcs_enabled &&
                !isFreshStart() &&
                getHardwareProfile() === 'b' &&
                loadArcSummaries().length > arcSummaryCountBefore
              ) {
                for (const characterName of roundResponders) {
                  await generateCanon(characterName)
                    .then(() => injectCanon(characterName))
                    .catch((err) => console.error('[SmartMemory] Auto-canon error:', err));
                }
              }

              // Refresh entity panel with the last character who responded.
              const lastResponder = [...roundResponders].at(-1);
              if (lastResponder) updateEntityPanel(lastResponder);

              // Refresh the settings panel for whichever character the selector
              // is showing so new memories appear without the user having to
              // manually switch selection.
              updateLongTermUI(selectedGroupCharacter);
              updateRelationshipHistoryUI(selectedGroupCharacter);
              updateSessionUI();

              const passCost = describePassCost(passStart);
              smLog(`[SmartMemory] Group extraction finished: ${passCost || 'no model calls'}.`);
              setStatusMessage(
                total > 0
                  ? `${total} item${total === 1 ? '' : 's'} stored${passCost ? ` (${passCost})` : ''}.`
                  : '',
              );
              autoTuneBudgets(selectedGroupCharacter);

              const metaAfterGroup = context.chatMetadata?.[META_KEY];
              if (metaAfterGroup) {
                metaAfterGroup.lastExtractCutoff = snapshotCutoffGroup;
                if (shouldRefreshInjectionsGroup)
                  metaAfterGroup.lastInjectionRefresh = snapshotCutoffGroup;
                context.saveMetadata();
              }
            } catch (err) {
              if (err === CHAT_SWITCHED) {
                smLog('[SmartMemory] Group extraction aborted: chat switched mid-extraction.');
              } else {
                console.error('[SmartMemory] Extraction error:', err);
              }
              setStatusMessage('');
            } finally {
              smLog(`[SmartMemory] Group extraction finished at ${new Date().toISOString()}`);
              stopActivityLoader(activityHandle);
              Object.assign(settings, originalBudgets);
              saveSettingsDebounced();
              extractionRunning = false;
            }
          }
        }
      }

      // Step 4 (Profile B only): scheduled profile regen between extraction passes.
      // Run for each character who responded this round.
      // Note: step 3 resets messagesSinceLastProfileRegen to 0 whenever profiles
      // are regenerated during extraction, so this block only fires on rounds
      // where extraction did not run (i.e. between extraction-frequency intervals).
      if (
        settings.profiles_enabled &&
        (settings.profiles_regen_every ?? 0) > 0 &&
        getHardwareProfile() === 'b' &&
        !isFreshStart() &&
        messagesSinceLastProfileRegen >= settings.profiles_regen_every
      ) {
        messagesSinceLastProfileRegen = 0;
        for (const characterName of roundResponders) {
          const schedProfileHandle = startActivityLoader(settings, 'Updating profiles...');
          generateProfiles(characterName, chatChanged)
            .then((profiles) => {
              stopActivityLoader(schedProfileHandle);
              if (profiles) {
                injectProfiles(characterName);
                if (characterName === selectedGroupCharacter) updateProfilesUI(profiles);
              }
            })
            .catch((err) => {
              stopActivityLoader(schedProfileHandle);
              console.error('[SmartMemory] Scheduled profile regeneration error:', err);
            });
        }
      }

      // Step 5: clear any pending continuity repair carried over from last round.
      clearRepair();

      // Step 6 (Profile B only): silent continuity check - once per round using
      // the last character who responded. Running per-character would multiply
      // model calls by character count for the same round of messages.
      const lastResponder = [...roundResponders].at(-1);
      if (
        getHardwareProfile() === 'b' &&
        settings.continuity_auto_check &&
        lastResponder &&
        !continuityCheckRunning
      ) {
        continuityCheckRunning = true;
        const continuityHandle = startActivityLoader(settings, 'Checking continuity...');
        checkContinuity(lastResponder)
          .then(async (contradictions) => {
            setContinuityBadge(contradictions.length);
            if (contradictions.length > 0 && getSettings().continuity_auto_repair) {
              const note = await generateRepair(contradictions, lastResponder);
              injectRepair(note);
            }
          })
          .catch((err) => {
            console.error('[SmartMemory] Auto-continuity check failed:', err);
          })
          .finally(() => {
            stopActivityLoader(continuityHandle);
            continuityCheckRunning = false;
          });
      }

      // Step 7: restore injection slots to the selected character. onGroupMemberDrafted
      // swaps slots to each generating character in turn; after the round ends the
      // last responder's data is still in the slots. Re-inject for the selector choice
      // so the token display reflects what the panel is showing, not who generated last.
      if (selectedGroupCharacter) {
        await injectMemories(selectedGroupCharacter);
        injectRelationshipHistory(selectedGroupCharacter);
        injectEpistemicKnowledge(selectedGroupCharacter, selectedGroupCharacter);
        injectCanon(selectedGroupCharacter);
        injectProfiles(selectedGroupCharacter);
        maybeInjectUnified();
        updateTokenDisplay();
      }

      // Step 8: update lastActive.
      await updateLastActive();
    })().catch(console.error);
  }, 0);
}

// ---- Group membership changes -------------------------------------------

/**
 * Fires when the group roster changes (GROUP_UPDATED) - a member was added
 * or removed while a chat is open. Rebuilds the group character selector so
 * the new member appears immediately, and refreshes the token display to
 * include or drop their memory footprint row.
 *
 * Injection context for a newly added member is handled automatically:
 * onGroupMemberDrafted fires before their first generation and sets up all
 * slots at that point, so no pre-injection is needed here.
 */
function onGroupUpdated() {
  const context = getContext();
  if (!context.groupId) return;
  updateGroupCharSelector();
  updateTokenDisplay();
}

// ---- Init ---------------------------------------------------------------

jQuery(async function () {
  loadSettings();
  registerSmartMemoryMacros();

  const html = await renderExtensionTemplateAsync('third-party/Smart-Memory', 'settings', {
    defaultSettings,
  });
  $('#extensions_settings').append(html);

  bindSettingsUI({
    get extractionRunning() {
      return extractionRunning;
    },
    set extractionRunning(v) {
      extractionRunning = v;
    },
    get compactionRunning() {
      return compactionRunning;
    },
    set compactionRunning(v) {
      compactionRunning = v;
    },
    get consolidationRunning() {
      return consolidationRunning;
    },
    set consolidationRunning(v) {
      consolidationRunning = v;
    },
    get catchUpCancelled() {
      return catchUpCancelled;
    },
    set catchUpCancelled(v) {
      catchUpCancelled = v;
    },
    get selectedGroupCharacter() {
      return selectedGroupCharacter;
    },
    set selectedGroupCharacter(v) {
      selectedGroupCharacter = v;
    },
    clearAllInjections,
    onChatChanged,
    getSelectedCharacterName,
    getStableExtractionWindowWithFallback,
  });
  initTooltips();
  initTypePickers();
  updateTokenDisplay();

  // makeLast ensures Smart Memory processes the message after all other
  // extensions have had their turn with it.
  eventSource.makeLast(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
  eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
  eventSource.on(event_types.CHAT_LOADED, onChatChanged);
  // Dismiss the recap overlay when a message is sent or when generation starts.
  // MESSAGE_SENT handles the case where the overlay is already visible when the
  // message arrives. GENERATION_STARTED covers the race condition where the
  // message arrives while the recap model call is still running (overlay not yet
  // created), then the overlay appears after MESSAGE_SENT fired. Restricted to
  // 'normal' type only - 'quiet' is Smart Memory's own background extraction,
  // and other types (e.g. expression classification) are extension background
  // calls that should not dismiss the overlay.
  eventSource.on(event_types.MESSAGE_SENT, () => {
    $('#sm_recap_overlay').remove();
    recapOverlayChatMeta = null;
    // If a recap is still generating when the message is sent, suppress the
    // popup - showing it after the response arrives would be confusing.
    if (recapRunningForChat !== null) recapSuppressed = true;
  });
  eventSource.on(event_types.GENERATION_STARTED, (type, _options, dryRun) => {
    // A dry run only assembles the prompt (the Prompt Manager does this every
    // time it re-renders on chat completion APIs). No message follows it, so
    // MESSAGE_RECEIVED never clears the flag: the next real reply would be
    // skipped by the pipeline, and an open recap would be closed for nothing.
    if (dryRun) return;
    // Only track normal generations - quiet generations are background calls
    // from other extensions (e.g. auto-summary) and do not produce the
    // CHARACTER_MESSAGE_RENDERED events this flag is designed to suppress.
    // Setting the flag for quiet types causes extraction to be silently
    // skipped when another extension fires a quiet generation between
    // MESSAGE_RECEIVED and CHARACTER_MESSAGE_RENDERED.
    if (type === 'normal') {
      generationInProgress = true;
      $('#sm_recap_overlay').remove();
      recapOverlayChatMeta = null;
    }
  });
  eventSource.on(event_types.MESSAGE_RECEIVED, () => {
    generationInProgress = false;
  });
  // Allow external extensions to dismiss the recap overlay programmatically
  // (e.g. Discord Connector can dispatch this when the user sends a command
  // remotely and the blocking modal is preventing it from responding).
  $(document).on('smart_memory:dismiss_recap', () => {
    $('#sm_recap_overlay').remove();
    recapOverlayChatMeta = null;
  });
  // Profile B: auto-regenerate canon when the user manually resolves an arc
  // and a summary was successfully generated for it.
  $(document).on('smart_memory:arc_resolved_with_summary', async (e, characterName, groupId) => {
    const settings = getSettings();
    const charName = groupId ? selectedGroupCharacter : characterName;
    if (
      settings.canon_enabled &&
      settings.arcs_enabled &&
      charName &&
      !isFreshStart() &&
      getHardwareProfile() === 'b'
    ) {
      await generateCanon(charName)
        .then(() => injectCanon(charName))
        .catch((err) => console.error('[SmartMemory] Auto-canon after manual resolve error:', err));
    }
  });
  eventSource.on(event_types.GROUP_WRAPPER_STARTED, onGroupWrapperStarted);
  eventSource.on(event_types.GROUP_MEMBER_DRAFTED, onGroupMemberDrafted);
  eventSource.on(event_types.GROUP_WRAPPER_FINISHED, onGroupWrapperFinished);
  eventSource.on(event_types.GROUP_UPDATED, onGroupUpdated);

  // Warn when the user creates a checkpoint or branch without read-only mode
  // active. Long-term memories will continue forming in the current chat and
  // will not roll back if they later switch to the checkpoint/branch.
  $(document).on('click', '.mes_create_bookmark, .mes_create_branch', () => {
    if (!isFreshStart()) {
      toastr.warning(
        'Smart Memory is still active. Enable read-only mode first to keep this session consequence-free.',
        'Smart Memory',
        { timeOut: 7000, positionClass: 'toast-bottom-right' },
      );
    }
  });

  // When the user swipes, immediately abort any in-flight Ollama or
  // OpenAI-compat memory generation. Without this, the swipe generation request
  // queues behind the memory model on the same Ollama instance and ST aborts it
  // before the memory model finishes, reverting the swipe counter. The aborted
  // memory operation returns an empty response and is skipped cleanly - it will
  // retry on the next accepted message.
  eventSource.on(event_types.MESSAGE_SWIPED, () => {
    abortCurrentMemoryGeneration();
  });

  // When messages are deleted, everything that remembers a chat position has
  // to follow the chat down.
  eventSource.on(event_types.MESSAGE_DELETED, () => {
    // Without this the next replies are no longer than the remembered length,
    // look like swipes, and are skipped by the whole pipeline until the chat
    // has regrown past its old length.
    lastKnownChatLength = Math.min(lastKnownChatLength, getContext().chat?.length ?? 0);
    // The stored scene start can point past the end of the chat. Pull it back
    // so the scene in progress does not skip the messages written afterwards.
    if (getSettings().enabled) ensureSceneStart();
  });

  onChatChanged();

  // ---- Slash commands -----------------------------------------------------

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-check',
      callback: async () => {
        const characterName = getCurrentCharacterName();
        if (!characterName) return 'No character active.';
        const contradictions = await checkContinuity(characterName);
        if (contradictions.length === 0) {
          toastr.info('No contradictions found.', 'Smart Memory', {
            timeOut: 4000,
            positionClass: 'toast-bottom-right',
          });
          return 'No contradictions found.';
        }
        const message = contradictions.map((c, i) => `${i + 1}. ${c}`).join('\n');
        toastr.warning(
          `${contradictions.length} contradiction${contradictions.length === 1 ? '' : 's'} found. Check the Smart Memory panel for details.`,
          'Smart Memory',
          { timeOut: 8000, positionClass: 'toast-bottom-right' },
        );
        return message;
      },
      helpString:
        'Checks the last AI response for contradictions against established facts and memories.',
      returns: ARGUMENT_TYPE.STRING,
    }),
  );

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-summarize',
      callback: async () => {
        if (compactionRunning) return 'Compaction already running.';
        compactionRunning = true;
        setStatusMessage('Extracting short-term memories...');
        try {
          const summary = await runCompaction();
          if (summary) {
            injectSummary(summary);
            updateShortTermUI(summary);
            setStatusMessage('Summary updated.');
            toastr.success('Short-term summary updated.', 'Smart Memory', {
              timeOut: 4000,
              positionClass: 'toast-bottom-right',
            });
            return summary;
          }
          toastr.info('Nothing to summarize yet.', 'Smart Memory', {
            timeOut: 4000,
            positionClass: 'toast-bottom-right',
          });
          return 'Nothing to summarize yet.';
        } finally {
          compactionRunning = false;
        }
      },
      helpString: 'Forces Smart Memory to generate or update the short-term context summary now.',
      returns: ARGUMENT_TYPE.STRING,
    }),
  );

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-extract',
      callback: async () => {
        if (extractionRunning) return 'Extraction already running.';
        const characterName = getCurrentCharacterName();
        if (!characterName) return 'No character active.';
        extractionRunning = true;
        setStatusMessage(`Extracting memories for ${characterName}...`);
        try {
          const context = getContext();
          const recentLongTerm = getStableExtractionWindowWithFallback(context.chat, 20);
          const recentSession = getStableExtractionWindowWithFallback(context.chat, 40);
          const recentArcs = getStableExtractionWindowWithFallback(context.chat, 100);
          if (!isFreshStart()) {
            await extractAndStoreMemories(characterName, recentLongTerm, setStatusMessage);
            await extractArcs(recentArcs, characterName);
            await extractSessionMemories(recentSession);
          }
          await injectMemories(characterName);
          injectRelationshipHistory(characterName);
          await injectSessionMemories();
          injectArcs();
          updateLongTermUI(characterName);
          updateRelationshipHistoryUI(characterName);
          updateSessionUI();
          updateArcsUI();
          saveSettingsDebounced();
          setStatusMessage('Extraction complete.');
          toastr.success('Memory extraction complete.', 'Smart Memory', {
            timeOut: 4000,
            positionClass: 'toast-bottom-right',
          });
          return 'Memory extraction complete.';
        } finally {
          extractionRunning = false;
        }
      },
      helpString:
        'Forces Smart Memory to extract long-term memories, session details, and story arcs from the current chat now.',
      returns: ARGUMENT_TYPE.STRING,
    }),
  );

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-recap',
      callback: async () => {
        const recap = await generateRecap();
        if (!recap) {
          toastr.error('Recap generation failed.', 'Smart Memory', {
            timeOut: 4000,
            positionClass: 'toast-bottom-right',
          });
          return 'Recap generation failed.';
        }
        recapOverlayChatMeta = getContext().chatMetadata;
        displayRecap(recap);
        setStatusMessage('Recap displayed.');
        return recap;
      },
      helpString:
        'Generates a "Previously on..." recap of the current chat and displays it as a popup.',
      returns: ARGUMENT_TYPE.STRING,
    }),
  );

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-search',
      callback: async (args, query) => {
        const q = String(query || '').trim();
        if (!q) {
          toastr.warning('Usage: /sm-search <query>', 'Smart Memory', {
            timeOut: 3000,
            positionClass: 'toast-bottom-right',
          });
          return '';
        }

        const characterName = getCurrentCharacterName();
        const ltMemories = characterName
          ? loadCharacterMemories(characterName).filter((m) => !m.superseded_by)
          : [];
        const sessionMems = loadSessionMemories().filter((m) => !m.superseded_by);
        const allMems = [
          ...ltMemories.map((m) => ({ ...m, _tier: 'long-term' })),
          ...sessionMems.map((m) => ({ ...m, _tier: 'session' })),
        ];

        if (allMems.length === 0) {
          toastr.info('No memories to search.', 'Smart Memory', {
            timeOut: 3000,
            positionClass: 'toast-bottom-right',
          });
          return '';
        }

        const topK = Math.max(1, Math.min(50, Number(args?.k) || 10));
        const minScore = Math.max(0, Math.min(1, args?.min !== undefined ? Number(args.min) : 0.5));
        const qLower = q.toLowerCase();
        const memTexts = allMems.map((m) =>
          String(m.content || '')
            .toLowerCase()
            .trim(),
        );
        const vectorMap = await getEmbeddingBatch([qLower, ...memTexts]);
        const queryVec = vectorMap.get(qLower) ?? null;

        const scored = allMems
          .map((mem, i) => {
            const memText = memTexts[i];
            const memVec = vectorMap.get(memText) ?? null;
            const score =
              queryVec && memVec
                ? cosineSimilarity(queryVec, memVec)
                : jaccardSimilarity(qLower, memText);
            return { mem, score };
          })
          .filter(({ score }) => score >= minScore);

        scored.sort((a, b) => b.score - a.score);
        const top = scored.slice(0, topK);
        showSearchResults(q, top);
        return `Found ${top.length} result${top.length === 1 ? '' : 's'} for "${q}".`;
      },
      namedArgumentList: [
        SlashCommandNamedArgument.fromProps({
          name: 'k',
          description: 'number of results to return (default 10, max 50)',
          typeList: [ARGUMENT_TYPE.NUMBER],
          isRequired: false,
          defaultValue: '10',
        }),
        SlashCommandNamedArgument.fromProps({
          name: 'min',
          description: 'minimum similarity score to include a result (default 0.5, range 0-1)',
          typeList: [ARGUMENT_TYPE.NUMBER],
          isRequired: false,
          defaultValue: '0.5',
        }),
      ],
      unnamedArgumentList: [new SlashCommandArgument('search query', [ARGUMENT_TYPE.STRING], true)],
      helpString:
        'Searches long-term and session memories by semantic similarity. Displays top matching memories with type and tier labels. Optional: k sets result count (default 10, max 50); min sets the minimum similarity threshold to filter weak matches (default 0.5, range 0-1).',
      returns: ARGUMENT_TYPE.STRING,
    }),
  );

  smLog('[SmartMemory] Loaded.');
});
