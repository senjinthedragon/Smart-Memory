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
  META_KEY,
} from './constants.js';
import { abortCurrentMemoryGeneration } from './generate.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import {
  ARGUMENT_TYPE,
  SlashCommandArgument,
  SlashCommandNamedArgument,
} from '../../../slash-commands/SlashCommandArgument.js';

import { runCompaction, injectSummary, loadAndInjectSummary } from './compaction.js';
import {
  injectMemories,
  loadCharacterMemories,
  isReadOnly,
  injectRelationshipHistory,
} from './longterm.js';
import { updateLastActive, getAwayHours, generateRecap, displayRecap } from './recap.js';
import { injectSessionMemories, loadSessionMemories } from './session.js';
import { injectSceneHistory, ensureSceneStart } from './scenes.js';
import {
  injectArcs,
  mergePersistentArcs,
  mergeGroupPersistentArcs,
  pruneOrphanedGroupArcs,
} from './arcs.js';
import { checkContinuity, clearRepair, loadAndInjectRepair } from './continuity.js';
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
import { injectProfiles, loadProfiles } from './profiles.js';
import { setPassTurnType } from './memory-utils.js';
import {
  state,
  chatSwitchGuard,
  getCurrentCharacterName,
  getCurrentGroup,
} from './pipeline-state.js';
import { clearUnifiedSlot, maybeInjectUnified } from './unified-inject.js';
import { registerSmartMemoryMacros } from './macros.js';
import { smLog } from './logging.js';
import {
  injectEpistemicKnowledge,
  loadAndInjectEpistemicKnowledge,
  resetEpistemicWarnFlag,
} from './epistemic.js';
import { loadAndInjectStateLedger } from './state-ledger.js';
import { updateEntityPanel } from './ui-entities.js';
import { updateLongTermUI, updateSessionUI, initTypePickers } from './ui-memories.js';
import {
  updateShortTermUI,
  updateScenesUI,
  updateArcsUI,
  updateCanonUI,
  updateProfilesUI,
  updateRelationshipHistoryUI,
  updateEpistemicUI,
} from './ui-story.js';
import {
  setStatusMessage,
  updateTokenDisplay,
  updateReadOnlyUI,
  updatePerChatUI,
  updateEmbeddingNotice,
  setContinuityBadge,
  clearContinuityResult,
  startActivityLoader,
  stopActivityLoader,
  showSearchResults,
  initTooltips,
  showContinuityResult,
} from './ui.js';
import { defaultSettings, loadSettings } from './settings-defaults.js';
import { bindSettingsUI } from './settings.js';
import { autoTuneBudgets } from './budgets.js';
import { scheduleTurn, runManualPass, refreshStaleProfiles } from './pipeline.js';
import { clearTierTrimStats, resetTrimToastFlag, markChatLoadComplete } from './trim-stats.js';

// ---- Module-level state -------------------------------------------------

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

// ---- Helpers ------------------------------------------------------------

/** Returns the settings object for this extension. */
function getSettings() {
  return extension_settings[MODULE_NAME];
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
 * A new message in a solo chat is handed to scheduleTurn (pipeline.js), which
 * runs compaction, scene detection and extraction in the background. In a
 * group chat this handler only notes who replied: the round's work starts
 * when the round ends, in onGroupWrapperFinished.
 */
async function onCharacterMessageRendered(messageId, type) {
  // Skip intermediate streaming renders - MESSAGE_RECEIVED clears this flag
  // before the final CHARACTER_MESSAGE_RENDERED fires in both streaming and
  // non-streaming paths, so extraction only runs once per completed message.
  if (state.generationInProgress) return;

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
  const isSwipe = currentLength <= state.lastKnownChatLength;
  state.lastKnownChatLength = currentLength;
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
    if (name) state.respondedThisRound.add(name);

    updateLastActive().catch(console.error);
    return;
  }

  const characterName = getCurrentCharacterName();
  scheduleTurn({ characters: characterName ? [characterName] : [] });
}

// Debounce timer for onChatChanged. ST fires both CHAT_LOADED and CHAT_CHANGED
// on a fresh load, sometimes before context.groupId is set. Collapsing them
// into one deferred run ensures the context is stable before we act on it.
let chatChangedTimer = null;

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
  ++state.chatLoadId;
  // A pass still running for the previous chat must not shift the budgets of
  // the injections made for this one.
  setPassTurnType(null);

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

  state.messagesSinceLastExtraction = 0;
  state.messagesSinceLastProfileRegen = 0;
  state.compactionRunning = false;
  state.extractionRunning = false;
  state.continuityCheckRunning = false;
  recapSuppressed = false;
  state.catchUpCancelled = true;
  stopActivityLoader(activeRecapHandle);
  activeRecapHandle = null;
  state.respondedThisRound = new Set();
  state.selectedGroupCharacter = null;
  setContinuityBadge(null);
  clearContinuityResult();
  setStatusMessage('');
  // Initialise to the current chat length so the first CHARACTER_MESSAGE_RENDERED
  // after a chat load is not mistaken for a new message when the user swipes
  // immediately without generating anything first. A swipe does not grow the
  // chat array, so currentLength <= lastKnownChatLength correctly identifies it.
  state.lastKnownChatLength = getContext().chat?.length ?? 0;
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
    if (state.selectedGroupCharacter) ensureCharacterMigrated(state.selectedGroupCharacter);
    await injectMemories(state.selectedGroupCharacter);
    injectRelationshipHistory(state.selectedGroupCharacter);
    loadAndInjectEpistemicKnowledge(state.selectedGroupCharacter, state.selectedGroupCharacter);
    loadAndInjectStateLedger();
    await injectSessionMemories();
    injectCanon(state.selectedGroupCharacter);
    injectProfiles(state.selectedGroupCharacter);
    loadAndInjectRepair();
    updateLongTermUI(state.selectedGroupCharacter);
    updateRelationshipHistoryUI(state.selectedGroupCharacter);
    updateEpistemicUI(state.selectedGroupCharacter);
    updateSessionUI();
    updateReadOnlyUI(isReadOnly());
    updatePerChatUI();
    updateCanonUI(state.selectedGroupCharacter);
    updateProfilesUI(loadProfiles(state.selectedGroupCharacter));
    updateEntityPanel(state.selectedGroupCharacter);

    maybeInjectUnified();
    updateTokenDisplay();
    autoTuneBudgets(state.selectedGroupCharacter);
    refreshStaleProfiles();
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

  const freshStart = isReadOnly();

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
  updateReadOnlyUI(freshStart);
  updatePerChatUI();
  updateSessionUI();
  updateScenesUI();
  updateArcsUI();
  updateCanonUI(characterName);
  updateProfilesUI(loadProfiles(characterName));
  maybeInjectUnified();
  updateTokenDisplay();
  autoTuneBudgets(characterName);
  updateEmbeddingNotice();
  refreshStaleProfiles();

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
  const group = getCurrentGroup(context);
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
  if (state.selectedGroupCharacter && members.includes(state.selectedGroupCharacter)) {
    $select.val(state.selectedGroupCharacter);
  } else {
    state.selectedGroupCharacter = members[0];
    $select.val(state.selectedGroupCharacter);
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
  state.respondedThisRound = new Set();
  state.repairInjectedThisRound = false;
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
  if (!state.repairInjectedThisRound) {
    loadAndInjectRepair();
    state.repairInjectedThisRound = true;
  } else {
    clearRepair();
  }

  // In unified mode the slots filled above are merged into the single block
  // and emptied. Without this the block would still hold the content built
  // for the selected member at the end of the last round, next to this
  // member's own slots: everything twice, and half of it someone else's.
  maybeInjectUnified();

  // The token display is NOT updated here. Injecting this character's slots
  // is correct for the model, but updating the display here would overwrite
  // the selected character's token bars with the generating character's data.
  // onGroupWrapperFinished restores the selected character's slots and
  // updates the display once the entire round is done.
}

/**
 * Fires after all characters in a group round have responded
 * (GROUP_WRAPPER_FINISHED). Hands the round to scheduleTurn (pipeline.js), so
 * compaction, scene detection, extraction and the continuity check run once
 * per round rather than once per character response.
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
  if (state.generationInProgress) return;
  const settings = getSettings();
  if (!settings.enabled) return;
  const context = getContext();
  if (!context.chat || context.chat.length === 0) return;

  // The members are copied now: the set is reset when the next round starts,
  // which can happen while this round's work is still running.
  scheduleTurn({ characters: [...state.respondedThisRound], groupId: context.groupId });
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
    clearAllInjections,
    onChatChanged,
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
    // Unified mode: build the single block from the slots as they are now,
    // before SillyTavern reads them for this prompt. The injectors only write
    // their own slot, and many panel actions (switching a tier off, editing
    // or deleting a memory, clearing the chat's context) call one injector
    // and nothing else. Without this the block would keep its old content
    // next to the freshly written slot until the next memory pass. Done for
    // dry runs too: the Prompt Manager's token counts should match.
    if (getSettings().enabled) maybeInjectUnified();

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
      state.generationInProgress = true;
      $('#sm_recap_overlay').remove();
      recapOverlayChatMeta = null;
    }
  });
  eventSource.on(event_types.MESSAGE_RECEIVED, () => {
    state.generationInProgress = false;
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
    const charName = groupId ? state.selectedGroupCharacter : characterName;
    if (
      settings.canon_enabled &&
      settings.arcs_enabled &&
      charName &&
      !isReadOnly() &&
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
    if (!isReadOnly()) {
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
    const context = getContext();
    const length = context.chat?.length ?? 0;
    state.lastKnownChatLength = Math.min(state.lastKnownChatLength, length);
    // The stored scene start can point past the end of the chat. Pull it back
    // so the scene in progress does not skip the messages written afterwards.
    if (getSettings().enabled) ensureSceneStart();
    // The same for the extraction position. Left past the end, the messages
    // written in place of the deleted ones would count as read once the chat
    // has grown back to it.
    const meta = context.chatMetadata?.[META_KEY];
    if (meta && meta.lastExtractCutoff > length) {
      meta.lastExtractCutoff = length;
      context.saveMetadataDebounced?.();
    }
  });

  onChatChanged();

  // ---- Slash commands -----------------------------------------------------

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-check',
      callback: async () => {
        const characterName = getCurrentCharacterName();
        if (!characterName) return 'No character active.';
        const chatChanged = chatSwitchGuard();
        const contradictions = await checkContinuity(characterName);
        // The toast below points at the panel, so the findings go there too,
        // unless the panel shows another chat by now.
        if (!chatChanged()) showContinuityResult(contradictions);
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
        if (state.compactionRunning) return 'Compaction already running.';
        const chatChanged = chatSwitchGuard();
        state.compactionRunning = true;
        setStatusMessage('Extracting short-term memories...');
        try {
          const summary = await runCompaction();
          // The summary belongs to the chat the command was given in.
          if (chatChanged()) return '';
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
          // After a chat change the flag was reset for the chat that is open
          // now, where another summary may be holding it.
          if (!chatChanged.flagsReset()) state.compactionRunning = false;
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
        setStatusMessage('Extracting memories...');
        const { status, stored, error } = await runManualPass();
        if (status === 'busy') return 'Extraction already running.';
        if (status === 'no-character') {
          setStatusMessage('');
          return 'No character active.';
        }
        if (status === 'stopped') return 'Extraction stopped: the chat was switched.';
        if (status === 'failed') {
          const reason = error?.message ?? 'unknown error';
          setStatusMessage(`Memory extraction failed (${reason}).`);
          toastr.error(`Memory extraction failed: ${reason}`, 'Smart Memory', {
            timeOut: 8000,
            positionClass: 'toast-bottom-right',
          });
          return `Memory extraction failed: ${reason}`;
        }
        setStatusMessage(
          stored > 0
            ? `Extraction complete: ${stored} item${stored === 1 ? '' : 's'} stored.`
            : 'Extraction complete.',
        );
        toastr.success('Memory extraction complete.', 'Smart Memory', {
          timeOut: 4000,
          positionClass: 'toast-bottom-right',
        });
        return 'Memory extraction complete.';
      },
      helpString:
        'Runs a full Smart Memory extraction pass over the recent chat now, without waiting for the extraction interval. Covers every enabled tier and, in a group chat, every member.',
      returns: ARGUMENT_TYPE.STRING,
    }),
  );

  SlashCommandParser.addCommandObject(
    SlashCommand.fromProps({
      name: 'sm-recap',
      callback: async () => {
        const chatChanged = chatSwitchGuard();
        const recap = await generateRecap();
        // A recap of the chat that was open when the command was given would
        // cover the chat that is open now.
        if (chatChanged()) return '';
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
