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
 * Reading a stretch of existing chat into memory, in chunks. Each chunk goes
 * through the same extraction pass the automatic pipeline runs.
 *
 * Memorize Chat reads the whole chat this way, then detects scenes over all
 * of it, consolidates, and writes the summary and the profiles. Committing a
 * read-only session reads only the messages written while read-only was on.
 *
 * A Memorize Chat run has its own token. Cancel and a chat change stop that
 * run for good; the shared flags cannot do this, because a chat change resets
 * them for the newly opened chat while the old run is still waiting on the
 * model.
 *
 * isMemorizeRunning    - true while a Memorize Chat run is in progress, including one whose chat was left
 * cancelMemorizeChat   - stops the run in progress and aborts its model call
 * runMemorizeChat      - runs Memorize Chat for the open chat
 * commitReadOnlyWindow - extracts the messages of a read-only session that the user decided to keep
 */

import { saveSettingsDebounced, getMaxContextSize } from '../../../../script.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { MODULE_NAME, META_KEY, EXTRACTION_MAX_CHARS, estimateTokens } from './constants.js';
import { abortCurrentMemoryGeneration, memory_sources } from './generate.js';
import { runCompaction, injectSummary } from './compaction.js';
import {
  consolidateMemories,
  injectMemories,
  injectRelationshipHistory,
  isReadOnly,
} from './longterm.js';
import { consolidateSessionMemories, injectSessionMemories } from './session.js';
import {
  loadSceneHistory,
  saveSceneHistory,
  summarizeScene,
  detectSceneBreakAI,
  sceneSimilarity,
  setSceneStart,
  injectSceneHistory,
} from './scenes.js';
import { detectSceneBreakHeuristic } from './parsers.js';
import { injectArcs } from './arcs.js';
import {
  isEpistemicEnabled,
  extractEpistemicKnowledge,
  injectEpistemicKnowledge,
  resetEpistemicWarnFlag,
} from './epistemic.js';
import { injectStateLedger } from './state-ledger.js';
import { generateProfiles, injectProfiles, loadProfiles } from './profiles.js';
import { maybeInjectUnified } from './unified-inject.js';
import { state, chatSwitchGuard } from './pipeline-state.js';
import {
  runExtractionPass,
  getStableExtractionWindowWithFallback,
  stableCutoff,
} from './pipeline.js';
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
import { setStatusMessage, updateTokenDisplay } from './ui.js';

// Most messages one chunk holds, whatever their length.
const CATCH_UP_CHUNK_SIZE = 20;

// The run in progress, if any.
let activeRun = null;

/**
 * Returns true while a Memorize Chat run is in progress. That includes a run
 * whose chat was left and that is still waiting for its last model call.
 * @returns {boolean}
 */
export function isMemorizeRunning() {
  return activeRun !== null;
}

/**
 * Stops the run in progress. The model call in flight is aborted instead of
 * waited out, which on a local model can be minutes. The interrupted chunk is
 * not counted as processed.
 */
export function cancelMemorizeChat() {
  if (activeRun) activeRun.cancelled = true;
  abortCurrentMemoryGeneration();
}

/**
 * Runs the extraction pass over a stretch of chat, one chunk after another.
 *
 * Each tier loads what it has stored and shows it to the model, so a chunk
 * builds on what the chunks before it found. After every chunk that was read
 * to the end, the chat's extraction cutoff moves past it, so the automatic
 * pipeline carries on from there instead of reading the same messages again.
 *
 * @param {object} job
 * @param {Array} job.messages - The messages to read, in chat order. Objects from the chat array.
 * @param {string[]} job.characters - Every character whose long-term memories are extracted.
 * @param {string} job.panelCharacter - The character the panel shows.
 * @param {string|null} job.groupId - The group's id in a group chat.
 * @param {function(): boolean} job.stopped - True once nothing more may be asked or written.
 * @param {string} job.label - How every status line starts, for example "Memorizing...".
 * @param {boolean} [job.profilesWithLastChunk=false] - Write profiles and canon as part of the last chunk's pass.
 * @returns {Promise<boolean>} True when every chunk was read to the end.
 * @throws When a memory call fails. The chunk it failed on is not counted as
 *   read, and the error says how far the run got.
 */
async function extractInChunks({
  messages,
  characters,
  panelCharacter,
  groupId,
  stopped,
  label,
  profilesWithLastChunk = false,
}) {
  const context = getContext();
  const total = messages.length;

  // When the main API does the memory work, a chunk gets 35% of its context
  // size, leaving the remainder for prompt overhead (instructions, existing
  // memories) and the model response. A separate memory model has a context
  // of its own that the main API's setting says nothing about, so there only
  // the cap below applies.
  // A chunk never exceeds EXTRACTION_MAX_CHARS: the extractors fit their
  // excerpt to that size and keep the most recent messages, so a larger
  // chunk would have its first messages cut off unread.
  const settings = extension_settings[MODULE_NAME];
  const usesMainApi = (settings.source ?? memory_sources.main) === memory_sources.main;
  const tokenBudget = usesMainApi
    ? Math.max(500, Math.floor(getMaxContextSize(0) * 0.35))
    : Infinity;
  let i = 0;
  while (i < total) {
    if (stopped()) return false;

    // Yield to the browser event loop at the start of each chunk so the
    // UI remains responsive and the cancel button stays clickable even
    // when individual model calls complete quickly (e.g. cached responses).
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Build the chunk by accumulating messages until the token budget or
    // the message cap is reached. Always include at least one message so
    // a single very long message does not stall the loop forever.
    const chunk = [];
    let chunkTokens = 0;
    let chunkChars = 0;
    for (let j = i; j < total && chunk.length < CATCH_UP_CHUNK_SIZE; j++) {
      const msg = messages[j];
      const line = `${msg.name}: ${msg.mes}`;
      const msgTokens = estimateTokens(line);
      // +2 for the blank line the excerpt puts between messages.
      const msgChars = line.length + 2;
      if (
        chunk.length > 0 &&
        (chunkTokens + msgTokens > tokenBudget || chunkChars + msgChars > EXTRACTION_MAX_CHARS)
      )
        break;
      chunk.push(msg);
      chunkTokens += msgTokens;
      chunkChars += msgChars;
    }
    const processed = Math.min(i + chunk.length, total);
    const pct = Math.round((processed / total) * 100);
    const done = i;
    setStatusMessage(`${label} (${done}/${total} messages, ${Math.round((done / total) * 100)}%)`);

    const { completed, failed } = await runExtractionPass({
      sessionMessages: chunk,
      longtermMessages: chunk,
      arcMessages: chunk,
      characters,
      panelCharacter,
      groupId,
      stopped,
      withProfiles: profilesWithLastChunk && processed >= total,
      onStep: (what) => setStatusMessage(`${label} (${done}/${total} messages - ${what})`),
    });
    // A chunk that was interrupted is not counted as processed: the
    // extraction cutoff stays where it was. If the chat was left, the
    // injection slots and panels now belong to another chat.
    if (!completed) return false;
    // A chunk whose memory call failed was not read. Carrying on would skip
    // it for good, and the chunks after it would most likely fail the same
    // way: stop here and say so.
    if (failed) {
      throw new Error(
        `Stopped after ${done} of ${total} messages because a memory call failed: ${failed.message}`,
        { cause: failed },
      );
    }

    // Every message of the chunk was read, so the cutoff goes after its
    // last one. A message that was deleted meanwhile is not found, which
    // leaves the cutoff where it is.
    const meta = context.chatMetadata?.[META_KEY];
    if (meta) {
      const cutoff = context.chat.lastIndexOf(chunk[chunk.length - 1]) + 1;
      if (cutoff > (meta.lastExtractCutoff ?? 0)) {
        meta.lastExtractCutoff = cutoff;
        context.saveMetadata().catch(console.error);
      }
    }

    // Update progress and token display after each chunk so the user can
    // see memories accumulating in real time rather than only at the end.
    setStatusMessage(`${label} (${processed}/${total} messages, ${pct}%)`);
    updateTokenDisplay();

    i += chunk.length;
  }
  return true;
}

/**
 * Runs Memorize Chat for the open chat.
 *
 * Holds state.extractionRunning and state.compactionRunning for its whole
 * duration, which keeps the automatic pipeline out of the way.
 *
 * @param {string} characterName - The character the panel shows; their injections and panels are refreshed.
 * @param {string[]} characters - Every character whose long-term memories are extracted.
 * @returns {Promise<'completed'|'cancelled'|'left'|'busy'|'read-only'>} How the run ended. 'left' means the
 *   chat was switched. 'read-only' means the chat is in read-only mode and nothing was done.
 * @throws If a step fails while the run's chat is still the open one.
 */
export async function runMemorizeChat(characterName, characters) {
  if (state.extractionRunning || state.compactionRunning || activeRun) return 'busy';
  // Read-only keeps the chat out of memory. A run would skip the extraction
  // tiers and still write scenes, the summary and the extraction cutoff.
  if (isReadOnly()) return 'read-only';

  const context = getContext();
  state.extractionRunning = true;
  state.compactionRunning = true;
  // index.js sets this flag on every chat change or reload. From here on it
  // being true means the chat this run belongs to is no longer the open one.
  state.catchUpCancelled = false;
  const run = { chatId: context.chatId, cancelled: false, chatLeft: false, failed: null };
  activeRun = run;
  // True from the moment SillyTavern starts to load or close a chat, which is
  // before the chat id changes and before index.js hears of it.
  const switched = chatSwitchGuard();
  // Both checks latch: once true they stay true, so nothing that happens
  // later (the user returning to the chat, a flag being reset) revives a run.
  // chatLeft: the run must not touch chat data, injections or panels again.
  const chatLeft = () => {
    if (state.catchUpCancelled || switched() || getContext().chatId !== run.chatId) {
      run.chatLeft = true;
    }
    return run.chatLeft;
  };
  // stopped: no further model calls or writes. Passed to the tier functions
  // as their abort check so a write after a slow model call is skipped too.
  // A failed memory call ends the run like a Cancel does: what was stored so
  // far is kept and shown, nothing more is asked.
  const stopped = () => run.cancelled || run.failed !== null || chatLeft();

  try {
    const settings = extension_settings[MODULE_NAME];

    // Use the stable window first so an in-progress trailing swipe candidate
    // is not ingested during catch-up.
    const stableChat = getStableExtractionWindowWithFallback(context.chat, context.chat.length);

    // Filter to real messages only so system/hidden entries don't inflate
    // the chunk count or confuse the model.
    const allMessages = stableChat.filter((m) => m.mes && !m.is_system);

    // The chat goes through the extraction pass chunk by chunk. Profiles
    // are left for the end of the run: they are written from the stored
    // memories, so once is enough.
    await extractInChunks({
      messages: allMessages,
      characters,
      panelCharacter: characterName,
      groupId: context.groupId ?? null,
      stopped,
      label: 'Memorizing...',
    }).catch((err) => {
      run.failed = err;
    });

    if (!stopped()) {
      // Scene: walk through the full chat detecting and summarizing scenes.
      // When scene_ai_detect is enabled, AI detection runs on each reply
      // together with the user message it answers, as in live play. When
      // disabled, the heuristic checks every message.
      if (settings.scene_enabled) {
        setStatusMessage('Detecting scene breaks...');
        const sceneHistory = loadSceneHistory();
        const max = settings.scene_max_history ?? 5;
        const minMessages = settings.scene_min_messages ?? 3;
        let sceneBuffer = [];
        let prevAiMsg = '';
        // Every scene found in the chat, oldest first, as message arrays.
        // Summaries are written afterwards and only for the scenes that can
        // end up in the history: it holds the newest `max`, so summarising
        // the others would spend a model call each on text that is dropped.
        const foundScenes = [];

        /**
         * Deduplicates a candidate summary against the last three stored scenes,
         * mirroring the check in processSceneBreak. Returns true if the summary
         * is too similar to an existing entry and should be skipped.
         */
        const isDuplicateScene = async (candidate) => {
          const recent = sceneHistory.slice(-3);
          for (const prev of recent) {
            const { score, semantic } = await sceneSimilarity(candidate, prev.summary);
            const threshold = semantic ? 0.82 : 0.55;
            if (score >= threshold) return true;
          }
          return false;
        };

        for (let msgIdx = 0; msgIdx < allMessages.length; msgIdx++) {
          if (stopped()) break;
          const msg = allMessages[msgIdx];

          const msgText = msg.mes ?? '';
          const isAiMsg = !msg.is_user;

          if (isAiMsg && settings.scene_ai_detect) {
            setStatusMessage(`Detecting scene breaks... (${msgIdx + 1}/${allMessages.length})`);
          }

          // A message that opens a new scene ends the one before it, so the
          // check runs before the message joins the buffer: the scene that
          // ends is everything collected so far.
          // AI detection runs once per exchange, on the reply, and reads the
          // user message before it as well: transitions are often written by
          // the user ("a year passed") and not echoed in the reply. The live
          // pipeline does the same.
          const answered = isAiMsg && sceneBuffer.at(-1)?.is_user ? sceneBuffer.at(-1).mes : '';
          const exchangeText = [answered, msgText].filter(Boolean).join('\n');
          const isBreak =
            sceneBuffer.length >= minMessages &&
            (settings.scene_ai_detect
              ? isAiMsg && (await detectSceneBreakAI(exchangeText, prevAiMsg))
              : detectSceneBreakHeuristic(msgText));

          if (isAiMsg) prevAiMsg = msgText;

          if (isBreak) {
            // A reply that opens a new scene takes the user message it
            // answers along, the same way the live path treats an exchange.
            const carried = isAiMsg && sceneBuffer.at(-1)?.is_user ? [sceneBuffer.pop()] : [];
            foundScenes.push(sceneBuffer);
            // Knowledge builds up over the whole chat, so this runs for
            // every scene, not only the ones whose summary is kept.
            if (!stopped() && isEpistemicEnabled()) {
              setStatusMessage(`Scene ${foundScenes.length}: extracting epistemic knowledge...`);
              await extractEpistemicKnowledge(sceneBuffer, characterName).catch((err) => {
                console.error('[SmartMemory] Memorize Chat: epistemic extraction error:', err);
              });
            }
            sceneBuffer = carried;
          }
          sceneBuffer.push(msg);
        }

        // The messages after the last break are the scene in progress. They
        // are archived as a scene too when there are enough of them.
        const tailIsScene = !stopped() && sceneBuffer.length >= minMessages;
        if (tailIsScene) {
          foundScenes.push(sceneBuffer);
          if (isEpistemicEnabled()) {
            setStatusMessage('Extracting epistemic knowledge from final scene...');
            await extractEpistemicKnowledge(sceneBuffer, characterName).catch((err) => {
              console.error(
                '[SmartMemory] Memorize Chat: epistemic extraction error (final):',
                err,
              );
            });
          }
        }

        // Summarise the newest scenes only.
        let tailArchived = false;
        const toSummarise = foundScenes.slice(-max);
        for (let n = 0; n < toSummarise.length; n++) {
          if (stopped()) break;
          const scene = toSummarise[n];
          setStatusMessage(`Summarizing scene ${n + 1} of ${toSummarise.length}...`);
          const sceneSummary = await summarizeScene(scene).catch((err) => {
            console.error('[SmartMemory] Memorize Chat: scene summary failed:', err);
            return null;
          });
          if (sceneSummary && !(await isDuplicateScene(sceneSummary))) {
            sceneHistory.push({ summary: sceneSummary, ts: Date.now(), source_memory_ids: [] });
            if (sceneHistory.length > max) sceneHistory.splice(0, sceneHistory.length - max);
          }
          if (tailIsScene && scene === sceneBuffer) tailArchived = Boolean(sceneSummary);
        }

        // Record where the scene in progress begins now, so the next live
        // scene break does not summarise messages this run already covered.
        // If the remaining messages were archived above, the next scene
        // starts after them; otherwise they are still the open scene.
        // Skipped when the run was stopped.
        if (!stopped() && allMessages.length > 0) {
          const liveChat = getContext().chat;
          const firstOpen = tailArchived ? -1 : liveChat.indexOf(sceneBuffer[0]);
          const afterLast = liveChat.indexOf(allMessages[allMessages.length - 1]) + 1;
          setSceneStart(firstOpen >= 0 ? firstOpen : afterLast || liveChat.length);
        }

        // Scenes summarised before a Cancel are kept. After a chat change
        // this would write the old chat's scenes into the chat now open.
        if (!chatLeft()) {
          await saveSceneHistory(sceneHistory).catch((err) => {
            console.error('[SmartMemory] Memorize Chat: scene history save failed:', err);
          });
          updateTokenDisplay();
        }
      }

      // Final consolidation pass for any entries that didn't accumulate enough
      // to hit the per-chunk threshold (e.g. a type that only got 1-2 new entries
      // across the whole chat). Forces consolidation regardless of threshold.
      if (!stopped() && settings.longterm_enabled && settings.consolidation_enabled) {
        for (const name of characters) {
          if (stopped()) break;
          setStatusMessage(`Consolidating long-term memories for ${name}...`);
          await consolidateMemories(name, true).catch((err) => {
            console.error('[SmartMemory] Memorize Chat: final consolidation failed:', err);
          });
        }
        updateTokenDisplay();
      }
      if (!stopped() && settings.session_enabled) {
        setStatusMessage('Consolidating session memories...');
        await consolidateSessionMemories(true, stopped).catch((err) => {
          console.error('[SmartMemory] Memorize Chat: final session consolidation failed:', err);
        });
        updateTokenDisplay();
      }

      // Short-term compaction runs once at the end - it uses the real token
      // count to decide what to include, so chunking doesn't apply.
      if (!stopped() && settings.compaction_enabled) {
        setStatusMessage('Extracting short-term memories...');
        await runCompaction({ includeLastMessage: true })
          .then((summary) => {
            if (summary && !chatLeft()) {
              injectSummary(summary);
              updateShortTermUI(summary);
            }
          })
          .catch((err) => {
            console.error('[SmartMemory] Memorize Chat: compaction failed:', err);
          });
        updateTokenDisplay();
      }
    }

    // Generate character & world profiles once at the end of a completed run.
    // Skipped on cancel - partial data may produce low-quality profiles.
    if (!stopped() && settings.profiles_enabled) {
      for (const name of characters) {
        if (stopped()) break;
        setStatusMessage(`Generating character & world profiles for ${name}...`);
        const profiles = await generateProfiles(name, stopped).catch((err) => {
          console.error('[SmartMemory] Memorize Chat: profile generation failed:', err);
          return null;
        });
        // Update UI with the selected character's profiles - other characters'
        // profiles are stored but only the active character is displayed.
        if (profiles && name === characterName && !chatLeft()) {
          injectProfiles(name);
          updateProfilesUI(profiles);
        }
      }
      // If the selected character wasn't in the group (edge case), inject
      // whatever profiles exist for them anyway.
      if (!characters.includes(characterName) && !chatLeft()) {
        injectProfiles(characterName);
      }
    }

    // The chat this run belonged to is no longer open. Its injection slots
    // and panels have been rebuilt for the chat that is, so leave them alone.
    if (chatLeft()) return 'left';

    // Re-inject and refresh UI for everything processed so far, whether the
    // run completed or was cancelled partway through.
    await injectMemories(characterName);
    injectRelationshipHistory(characterName);
    // Awaited: the unified block below is built from what is in the slots.
    await injectSessionMemories();
    injectSceneHistory();
    injectArcs();
    injectStateLedger();
    // Reset the warn flag so the final inject can prompt if needed,
    // then pass warn=true so a single exact-fit dialog fires if the full list
    // exceeds the current budget.
    resetEpistemicWarnFlag();
    injectEpistemicKnowledge(characterName, characterName, false, true, true);
    injectProfiles(characterName);
    updateEntityPanel(characterName);
    updateLongTermUI(characterName);
    updateRelationshipHistoryUI(characterName);
    updateEpistemicUI(characterName);
    updateSessionUI();
    updateScenesUI();
    updateArcsUI();
    updateProfilesUI(loadProfiles(characterName));
    maybeInjectUnified();
    updateTokenDisplay();
    saveSettingsDebounced();

    // Thrown only now, after the panels show what the run did store.
    if (run.failed) throw run.failed;

    if (stopped()) {
      setStatusMessage('Memorize Chat cancelled.');
      toastr.warning('Memorize Chat cancelled. Partial results have been saved.', 'Smart Memory', {
        timeOut: 5000,
        positionClass: 'toast-bottom-right',
      });
    } else {
      setStatusMessage('Memorize Chat complete.');
      toastr.success('Memorize Chat finished.', 'Smart Memory', {
        timeOut: 4000,
        positionClass: 'toast-bottom-right',
      });
    }
    return stopped() ? 'cancelled' : 'completed';
  } catch (err) {
    if (chatLeft()) return 'left';
    throw err;
  } finally {
    if (activeRun === run) activeRun = null;
    // The shared flags belong to the chat that is open. After a chat change
    // they were already reset for the new chat, where a background pass may
    // be holding them now.
    if (!chatLeft()) {
      state.extractionRunning = false;
      state.compactionRunning = false;
    }
  }
}

/**
 * Extracts what was said during a read-only session the user decided to
 * keep. While read-only was on, the automatic pipeline left these messages
 * alone, so they are read now: session and long-term memories, arcs and the
 * state ledger chunk by chunk, then profiles once.
 *
 * Read-only has to be switched off before this is called, or the pass skips
 * every tier. The reply the chat ends on is left for the next automatic
 * pass, like everywhere else, because it can still be swiped away.
 *
 * Holds state.extractionRunning for its duration.
 *
 * @param {number} startIndex - Chat index where the read-only session began.
 * @param {string} characterName - The character the panel shows.
 * @param {string[]} characters - Every character whose long-term memories are extracted.
 * @returns {Promise<'completed'|'empty'|'left'|'busy'>} 'empty': nothing to read. 'left': the chat was switched.
 * @throws When a memory call fails. Read-only is off by then; the error says what to do.
 */
export async function commitReadOnlyWindow(startIndex, characterName, characters) {
  if (state.extractionRunning || activeRun) return 'busy';

  const context = getContext();
  const chatChanged = chatSwitchGuard();
  const messages = context.chat
    .slice(startIndex, stableCutoff(context.chat))
    .filter((m) => m.mes && !m.is_system);
  if (messages.length === 0) return 'empty';

  state.extractionRunning = true;
  try {
    await extractInChunks({
      messages,
      characters,
      panelCharacter: characterName,
      groupId: context.groupId ?? null,
      stopped: chatChanged,
      label: 'Committing read-only session...',
      profilesWithLastChunk: true,
    }).catch((err) => {
      if (chatChanged()) return;
      setStatusMessage('The read-only session was not read completely.');
      throw new Error(
        `${err.message}. Read-only is off. Use Memorize Chat to read the rest of the session once the memory model responds.`,
        { cause: err },
      );
    });
    if (chatChanged()) return 'left';
    saveSettingsDebounced();
    setStatusMessage('Session committed.');
    return 'completed';
  } finally {
    // After a chat change the flag belongs to the chat that is open now.
    if (!chatChanged.flagsReset()) state.extractionRunning = false;
  }
}
