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
 * Settings panel: what acts on the open chat as a whole, not on one tier.
 *
 * bindMemorizeChat  - Memorize Chat and its Cancel
 * bindClearChat     - Forget This Chat
 * bindReadOnly      - Fresh Start and the read-only switch
 * bindPerChatMemories - the "separate memories in every chat" switch of the character shown
 * bindMemoryGraph   - the memory graph button
 * bindContinuity    - continuity checker: settings and Check Now
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { MODULE_NAME, META_KEY } from './constants.js';
import { loadAndInjectSummary } from './compaction.js';
import {
  injectMemories,
  loadCharacterMemories,
  clearCharacterMemories,
  clearRelationshipHistory,
  injectRelationshipHistory,
  isReadOnly,
} from './longterm.js';
import { clearEpistemicKnowledge, injectEpistemicKnowledge } from './epistemic.js';
import { injectSessionMemories, clearSessionMemories } from './session.js';
import { startReadOnly, endReadOnly } from './read-only.js';
import { injectSceneHistory, clearSceneHistory } from './scenes.js';
import { injectArcs, clearArcs, clearArcSummaries } from './arcs.js';
import { checkContinuity, generateRepair, injectRepair, clearRepair } from './continuity.js';
import { clearCanon, injectCanon } from './canon.js';
import { keepsMemoriesPerChat, setMemoriesPerChat } from './character-store.js';
import { clearSessionEntityRegistry, ensureCharacterMigrated } from './graph-migration.js';
import { clearStateLedger, injectStateLedger } from './state-ledger.js';
import { injectProfiles, clearProfiles } from './profiles.js';
import { maybeInjectUnified } from './unified-inject.js';
import { state, getSelectedCharacterName, getChatCharacters } from './pipeline-state.js';
import { isMemorizeRunning, cancelMemorizeChat, runMemorizeChat } from './memorize.js';
import { showMemoryGraph } from './graph.js';
import { updateEntityPanel } from './ui-entities.js';
import { updateLongTermUI, updateSessionUI } from './ui-memories.js';
import {
  updateRelationshipHistoryUI,
  updateEpistemicUI,
  updateScenesUI,
  updateArcsUI,
  updateShortTermUI,
  updateCanonUI,
  updateProfilesUI,
} from './ui-story.js';
import {
  setStatusMessage,
  updateReadOnlyUI,
  updatePerChatUI,
  updateTokenDisplay,
  showContinuityResult,
  showQueuedRepair,
  setContinuityBadge,
  clearContinuityResult,
} from './ui.js';
import { showError, panelJob, isCatchUpRunning } from './settings-shared.js';
import { bindCheckbox } from './settings-bindings.js';

/**
 * Binds the Memorize Chat button and its Cancel.
 */
export function bindMemorizeChat() {
  $('#sm_catch_up').on('click', async function () {
    if (state.extractionRunning || state.compactionRunning || isMemorizeRunning()) {
      toastr.warning('An extraction is already running.', 'Smart Memory', { timeOut: 3000 });
      return;
    }
    const characterName = getSelectedCharacterName();
    if (!characterName) {
      toastr.warning('No character is active.', 'Smart Memory', { timeOut: 3000 });
      return;
    }
    // Read-only keeps this chat out of memory. Memorizing it is the opposite.
    if (isReadOnly()) {
      toastr.warning(
        'This chat is in read-only mode. Switch read-only off before memorizing it.',
        'Smart Memory',
        { timeOut: 5000, positionClass: 'toast-bottom-right' },
      );
      return;
    }

    // In a group chat long-term extraction runs for every enabled member, not
    // just the one in the selector.
    const characters = getChatCharacters();

    // Warn if memories already exist for any of them.
    if (characters.some((name) => loadCharacterMemories(name).length > 0)) {
      if (
        !(await callGenericPopup(
          'Memories already exist for one or more characters. Running Memorize Chat again may add near-duplicate entries on top of existing ones.\n\nContinue?',
          POPUP_TYPE.CONFIRM,
        ))
      )
        return;
    }

    $('#sm_catch_up').hide();
    $('#sm_cancel_catch_up').show().prop('disabled', false);
    try {
      await runMemorizeChat(characterName, characters);
    } catch (err) {
      showError('Memorize Chat', err);
      setStatusMessage('Memorize Chat failed.');
    } finally {
      $('#sm_cancel_catch_up').hide();
      $('#sm_catch_up').show();
    }
  });

  $('#sm_cancel_catch_up').on('click', function () {
    cancelMemorizeChat();
    $(this).prop('disabled', true);
    setStatusMessage('Cancelling...');
  });
}

/**
 * Binds Forget This Chat: clears everything remembered about the open chat.
 */
export function bindClearChat() {
  $('#sm_clear_chat_context').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (
      !(await callGenericPopup(
        'Clear all Smart Memory context for this chat?\n\nLong-term memories, relationship history, Perspectives & Secrets, state cards, canon, and pinned arcs are not affected.',
        POPUP_TYPE.CONFIRM,
      ))
    )
      return;

    const characterName = getSelectedCharacterName();
    const context = getContext();
    if (!context.chatMetadata) context.chatMetadata = {};
    if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
    // Wipe short-term summary state.
    delete context.chatMetadata[META_KEY].summary;
    delete context.chatMetadata[META_KEY].summaryEnd;
    delete context.chatMetadata[META_KEY].summaryUpdated;
    // A queued correction was written against what has just been forgotten.
    clearRepair();

    // Clear the other chat-scoped tiers. Started together, so that all of
    // them have changed this chat's metadata before any save is awaited.
    await Promise.all([
      clearSessionMemories(),
      clearSessionEntityRegistry(),
      clearSceneHistory(),
      clearArcs(),
      clearArcSummaries(),
      clearProfiles(),
    ]);
    // Epistemic knowledge is kept per character in extension_settings and is
    // intentionally NOT cleared here. The state ledger is part of this chat's
    // metadata and is not cleared either: the confirmation above tells the
    // user that state cards are not affected.
    await context.saveMetadata();

    // Clearing chatMetadata means loadAndInjectSummary will clear the slot.
    loadAndInjectSummary();
    injectSessionMemories();
    injectSceneHistory();
    injectArcs();
    injectProfiles(characterName);
    injectStateLedger();
    injectEpistemicKnowledge(characterName, characterName);
    maybeInjectUnified();

    updateShortTermUI(null);
    updateEpistemicUI(characterName);
    updateSessionUI();
    updateScenesUI();
    updateArcsUI();
    updateProfilesUI(null);
    updateEntityPanel(characterName);
    updateTokenDisplay();
    setContinuityBadge(null);
    clearContinuityResult();
    setStatusMessage('Chat context cleared.');
  });
}

/**
 * Binds the Fresh Start button and the read-only switch.
 */
export function bindReadOnly() {
  $('#sm_fresh_start_button').on('click', async function () {
    if (isCatchUpRunning()) return;
    const characterName = getSelectedCharacterName();
    const nameLabel = characterName ? `"${characterName}"` : 'this character';
    if (
      !(await callGenericPopup(
        `Fresh Start for ${nameLabel} - this will permanently delete all Smart Memory data for this character and chat.\n\nThis cannot be undone. Continue?`,
        POPUP_TYPE.CONFIRM,
      ))
    )
      return;

    // Clear long-term memories, relationship history, epistemic knowledge, and canon for the character.
    if (characterName) {
      clearCharacterMemories(characterName);
      clearRelationshipHistory(characterName);
      clearEpistemicKnowledge(characterName);
      clearCanon(characterName);
      saveSettingsDebounced();
    }

    // Clear all chat-scoped tiers.
    const context = getContext();
    if (!context.chatMetadata) context.chatMetadata = {};
    if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
    delete context.chatMetadata[META_KEY].summary;
    delete context.chatMetadata[META_KEY].summaryEnd;
    delete context.chatMetadata[META_KEY].summaryUpdated;
    // A queued correction was written against what has just been forgotten.
    clearRepair();
    delete context.chatMetadata[META_KEY].lastExtractCutoff;

    // Started together, so that all of them have changed this chat's
    // metadata before any save is awaited.
    await Promise.all([
      clearSessionMemories(),
      clearSessionEntityRegistry(),
      clearSceneHistory(),
      clearArcs(),
      clearArcSummaries(),
      clearProfiles(characterName),
      clearStateLedger(),
    ]);
    // Dismiss any open recap modal.
    $('#sm_recap_overlay').remove();

    await context.saveMetadata();

    // Clear all injection slots. Relationship history and Perspectives &
    // Secrets have slots of their own, and in unified mode everything sits in
    // one block that has to be rebuilt, or the next reply is still written
    // with what was just deleted.
    loadAndInjectSummary();
    await injectMemories(characterName);
    injectRelationshipHistory(characterName);
    injectEpistemicKnowledge(characterName, characterName);
    injectSessionMemories();
    injectSceneHistory();
    injectArcs();
    injectProfiles(characterName);
    injectStateLedger();
    maybeInjectUnified();

    updateShortTermUI(null);
    updateLongTermUI(characterName);
    updateRelationshipHistoryUI(characterName);
    updateEpistemicUI(characterName);
    updateReadOnlyUI(isReadOnly());
    updateSessionUI();
    updateScenesUI();
    updateArcsUI();
    updateCanonUI(characterName);
    updateProfilesUI(null);
    updateEntityPanel(characterName);
    updateTokenDisplay();
    setContinuityBadge(null);
    clearContinuityResult();
    setStatusMessage('Fresh start complete.');
    toastr.success(`All memories cleared for ${nameLabel}.`, 'Smart Memory', {
      timeOut: 4000,
      positionClass: 'toast-bottom-right',
    });
  });

  $('#sm_read_only').on('change', async function () {
    try {
      if ($(this).prop('checked')) {
        await startReadOnly();
      } else {
        const outcome = await endReadOnly(getSelectedCharacterName(), getChatCharacters());
        // The chat was switched while the question was open or the session
        // was being read. The panel shows another chat now.
        if (outcome === 'left') return;
        if (outcome === 'busy') {
          toastr.info(
            'A memory pass is running. Switch read-only off when it has finished.',
            'Smart Memory',
            { timeOut: 5000, positionClass: 'toast-bottom-right' },
          );
        }
      }
    } catch (err) {
      showError('Read-only mode', err);
    }

    // The box follows what is stored, not what was clicked: read-only stays
    // on when the question was closed without an answer or a pass is running.
    updateReadOnlyUI(isReadOnly());
    await injectMemories(getSelectedCharacterName());
    await injectSessionMemories();
    updateSessionUI();
  });
}

/**
 * Binds the "separate memories in every chat" switch. It belongs to the
 * character the panel shows: their long-term data is then read from and
 * written to the open chat instead of the store all their chats share
 * (character-store.js).
 */
export function bindPerChatMemories() {
  $('#sm_per_chat_memories').on('change', async function () {
    const characterName = getSelectedCharacterName();
    const perChat = $(this).prop('checked');
    // Memory work that has loaded this character's memories stops before it
    // saves them into the other store, so its results would be thrown away.
    if (!characterName || isCatchUpRunning() || state.consolidationRunning) {
      updatePerChatUI();
      return;
    }

    setMemoriesPerChat(characterName, perChat);
    // The store now in use may be older than the current format.
    ensureCharacterMigrated(characterName);

    // Everything that comes from the character's store is read again: what
    // goes into the prompt, and what the panel lists.
    injectCanon(characterName);
    await injectMemories(characterName);
    if (getSelectedCharacterName() !== characterName) return;
    injectRelationshipHistory(characterName);
    injectEpistemicKnowledge(characterName, characterName);
    maybeInjectUnified();
    updateLongTermUI(characterName);
    updateRelationshipHistoryUI(characterName);
    updateEpistemicUI(characterName);
    updateCanonUI(characterName);
    updateEntityPanel(characterName);
    updatePerChatUI();
    updateTokenDisplay();

    const count = loadCharacterMemories(characterName).filter((m) => !m.superseded_by).length;
    toastr.info(
      keepsMemoriesPerChat(characterName)
        ? `${characterName} now keeps separate memories in every chat. This chat has ${count} of its own.`
        : `${characterName} shares one set of memories between all chats again.`,
      'Smart Memory',
      { timeOut: 6000, positionClass: 'toast-bottom-right', escapeHtml: true },
    );
  });
}

/**
 * Binds the button that opens the memory graph.
 */
export function bindMemoryGraph() {
  $('#sm_open_graph_btn').on('click', () => {
    showMemoryGraph(getSelectedCharacterName());
  });
}

/**
 * Binds the continuity checker: its settings and the button that checks now.
 */
export function bindContinuity() {
  bindCheckbox('sm_auto_check', 'continuity_auto_check');

  bindCheckbox('sm_auto_repair', 'continuity_auto_repair');

  $('#sm_check_continuity').on('click', async function () {
    if (state.continuityCheckRunning) return;
    const characterName = getSelectedCharacterName();
    $('#sm_continuity_result').hide().empty();
    await panelJob(
      this,
      'Continuity check',
      'Checking continuity...',
      async (left) => {
        const contradictions = await checkContinuity(characterName);
        if (left()) return;
        showContinuityResult(contradictions);
        if (contradictions.length === 0) {
          setStatusMessage('Continuity OK.');
          return;
        }
        setStatusMessage(
          `${contradictions.length} contradiction${contradictions.length === 1 ? '' : 's'} found.`,
        );

        // If auto-repair is on, generate a corrective note and inject it for
        // the next AI turn. The note is cleared automatically once that
        // response has been rendered.
        if (!extension_settings[MODULE_NAME].continuity_auto_repair) return;
        setStatusMessage('Generating repair...');
        try {
          const note = await generateRepair(contradictions, characterName);
          if (left()) return;
          injectRepair(note);
          showQueuedRepair(note, () => {
            clearRepair();
            setStatusMessage('Correction cancelled.');
          });
          setStatusMessage('Correction queued.');
          toastr.info('Correction queued for next response.', 'Smart Memory');
        } catch (repairErr) {
          console.error('[SmartMemory] Repair generation failed:', repairErr);
          if (left()) return;
          showQueuedRepair(null);
          setStatusMessage('Repair failed - see console.');
        }
      },
      'continuityCheckRunning',
    );
  });
}
