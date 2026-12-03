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
 * Settings panel: the tiers that follow the story. One function per section
 * of the panel, each binding the section's settings and buttons.
 *
 * bindRelationships  - relationship history: settings, the add form, Clear
 * bindPerspectives   - Perspectives & Secrets: settings, the add form, Clear
 * bindStateLedger    - state ledger settings
 * bindScenes         - scenes: detection settings, Extract Now, Clear
 * bindArcs           - story arcs: settings, Extract Now, Clear
 * bindRecap          - away recap: settings, Recap Now
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { MODULE_NAME, SCENE_FALLBACK_MESSAGES, generateMemoryId } from './constants.js';
import { parseDescriptorList } from './parsers.js';
import {
  clearRelationshipHistory,
  loadRelationshipHistory,
  saveRelationshipHistory,
  injectRelationshipHistory,
} from './longterm.js';
import {
  clearEpistemicKnowledge,
  injectEpistemicKnowledge,
  loadEpistemicKnowledge,
  saveEpistemicKnowledge,
} from './epistemic.js';
import { generateRecap, displayRecap } from './recap.js';
import {
  summarizeScene,
  injectSceneHistory,
  loadSceneHistory,
  saveSceneHistory,
  clearSceneHistory,
  getOpenSceneMessages,
  setSceneStart,
} from './scenes.js';
import { extractArcs, injectArcs, clearArcs, syncResolvedArcsToGroup } from './arcs.js';
import { getHardwareProfile } from './embeddings.js';
import { injectStateLedger } from './state-ledger.js';
import { maybeInjectUnified } from './unified-inject.js';
import { getSelectedCharacterName } from './pipeline-state.js';
import { reinjectAfterBudgetChange } from './budgets.js';
import { getStableExtractionWindowWithFallback } from './pipeline.js';
import {
  updateRelationshipHistoryUI,
  updateEpistemicUI,
  updateScenesUI,
  updateArcsUI,
} from './ui-story.js';
import { setStatusMessage, updateTokenDisplay } from './ui.js';
import { panelJob, isCatchUpRunning, refusedInReadOnly } from './settings-shared.js';
import { bindCheckbox, bindSlider, bindPlacement } from './settings-bindings.js';

/**
 * Binds the relationship history: its settings, the form that adds a pair,
 * and Clear.
 */
export function bindRelationships() {
  bindCheckbox('sm_relationships_enabled', 'relationships_enabled', () => {
    const characterName = getSelectedCharacterName();
    injectRelationshipHistory(characterName);
  });

  bindSlider('sm_relationships_inject_budget', 'relationships_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  bindPlacement('relationships');

  $('#sm_add_relationship').on('click', function () {
    $('#sm_relationship_add_form').removeData('editing').show();
    $('#sm_rel_subject').val('').focus();
    $('#sm_rel_target').val('');
    $('#sm_rel_descriptors').val('');
  });

  $('#sm_rel_cancel').on('click', function () {
    $('#sm_relationship_add_form').removeData('editing').hide();
  });

  $('#sm_rel_save').on('click', function () {
    const characterName = getSelectedCharacterName();
    if (!characterName) return;

    const subject = $('#sm_rel_subject').val().trim();
    const target = $('#sm_rel_target').val().trim();
    const descriptorsRaw = $('#sm_rel_descriptors').val().trim();

    if (!subject || !target || !descriptorsRaw) return;

    const descriptors = parseDescriptorList(descriptorsRaw);

    if (descriptors.length === 0) return;
    const key = `${subject}→${target}`;

    const h = loadRelationshipHistory(characterName);

    // If editing an existing pair under a different key, remove the old entry.
    const editingKey = $('#sm_relationship_add_form').data('editing');
    if (editingKey && editingKey !== key) delete h[editingKey];

    h[key] = { descriptors, updatedAt: Date.now() };
    saveRelationshipHistory(characterName, h);
    saveSettingsDebounced();
    injectRelationshipHistory(characterName);
    updateRelationshipHistoryUI(characterName);
    $('#sm_relationship_add_form').removeData('editing').hide();
  });

  $('#sm_clear_relationships').on('click', async function () {
    const characterName = getSelectedCharacterName();
    if (!characterName) return;
    if (
      !(await callGenericPopup(
        `Clear all relationship history for "${characterName}"?`,
        POPUP_TYPE.CONFIRM,
      ))
    )
      return;
    clearRelationshipHistory(characterName);
    saveSettingsDebounced();
    injectRelationshipHistory(null);
    updateRelationshipHistoryUI(characterName);
  });
}

/**
 * Binds Perspectives & Secrets: its settings, the form that adds an entry,
 * and Clear.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindPerspectives(s) {
  $('#sm_epistemic_enabled')
    .prop('checked', s.epistemic_enabled ?? true)
    .on('change', async function () {
      const enabling = $(this).prop('checked');
      if (enabling && getHardwareProfile() === 'a') {
        const confirmed = await callGenericPopup(
          'Perspectives & Secrets works best with a cloud-based LLM or a strong capable local model (e.g. Gemma 4).\n\nWeaker models may produce low-quality extractions. Use the model test in the Configuration section to check whether your model is up to the task.',
          POPUP_TYPE.CONFIRM,
          '',
          { okButton: 'I understand', cancelButton: 'Cancel' },
        );
        if (!confirmed) {
          $(this).prop('checked', false);
          return;
        }
      }
      extension_settings[MODULE_NAME].epistemic_enabled = enabling;
      saveSettingsDebounced();
      const characterName = getSelectedCharacterName();
      injectEpistemicKnowledge(characterName, characterName);
    });

  bindCheckbox('sm_epistemic_inject_unaware', 'epistemic_inject_unaware');

  bindCheckbox('sm_epistemic_secondhand_framing', 'epistemic_secondhand_framing');

  bindSlider('sm_epistemic_inject_budget', 'epistemic_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  bindPlacement('epistemic');

  // Show/hide the target field when type changes to/from "hiding".
  $('#sm_ep_type').on('change', function () {
    $('.sm_ep_target_field').toggle($(this).val() === 'hiding');
  });

  $('#sm_epistemic_add').on('click', function () {
    $('#sm_ep_type').val('knows');
    $('#sm_ep_subject').val('');
    $('#sm_ep_target').val('');
    $('#sm_ep_content').val('');
    $('.sm_ep_target_field').hide();
    $('#sm_epistemic_add_form').removeData('editing').show();
    $('#sm_ep_subject').focus();
  });

  $('#sm_ep_cancel').on('click', function () {
    $('#sm_epistemic_add_form').removeData('editing').hide();
  });

  $('#sm_ep_save').on('click', function () {
    const characterName = getSelectedCharacterName();
    if (!characterName) return;

    const type = $('#sm_ep_type').val();
    const subject = $('#sm_ep_subject').val().trim();
    const target = type === 'hiding' ? $('#sm_ep_target').val().trim() : '';
    const content = $('#sm_ep_content').val().trim();

    if (!subject || !content) return;
    if (type === 'hiding' && !target) return;

    const entries = loadEpistemicKnowledge(characterName);
    const editingId = $('#sm_epistemic_add_form').data('editing');

    if (editingId) {
      // Update the existing entry in place.
      const idx = entries.findIndex((e) => e.id === editingId);
      if (idx !== -1) {
        entries[idx] = { ...entries[idx], type, subject, target, content };
      }
    } else {
      entries.push({ id: generateMemoryId(), type, subject, target, content, ts: Date.now() });
    }

    saveEpistemicKnowledge(characterName, entries);
    injectEpistemicKnowledge(characterName, characterName);
    updateEpistemicUI(characterName);
    updateTokenDisplay();
    $('#sm_epistemic_add_form').removeData('editing').hide();
  });

  $('#sm_epistemic_clear').on('click', async function () {
    const characterName = getSelectedCharacterName();
    if (!characterName) return;
    if (
      !(await callGenericPopup(
        `Clear all Perspectives & Secrets entries for "${characterName}"?`,
        POPUP_TYPE.CONFIRM,
      ))
    )
      return;
    clearEpistemicKnowledge(characterName);
    injectEpistemicKnowledge(null, null);
    updateEpistemicUI(characterName);
    updateTokenDisplay();
  });
}

/**
 * Binds the state ledger settings.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindStateLedger(s) {
  $('#sm_state_ledger_enabled')
    .prop('checked', s.state_ledger_enabled ?? false)
    .on('change', async function () {
      const enabling = $(this).prop('checked');
      if (enabling && getHardwareProfile() === 'a') {
        const confirmed = await callGenericPopup(
          'State Ledger works best with a cloud-based LLM or a strong capable local model (e.g. Gemma 4).\n\nWeaker models may invent field values that are not in the scene, producing inaccurate entity state. Use the model test in the Configuration section to check whether your model is up to the task.',
          POPUP_TYPE.CONFIRM,
          '',
          { okButton: 'I understand', cancelButton: 'Cancel' },
        );
        if (!confirmed) {
          $(this).prop('checked', false);
          return;
        }
      }
      extension_settings[MODULE_NAME].state_ledger_enabled = enabling;
      saveSettingsDebounced();
      injectStateLedger();
    });

  bindSlider('sm_state_ledger_inject_budget', 'state_ledger_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  bindPlacement('state_ledger');
}

/**
 * Binds the scenes: detection settings, Extract Now and Clear.
 */
export function bindScenes() {
  bindCheckbox('sm_scene_enabled', 'scene_enabled', () => injectSceneHistory());

  bindCheckbox('sm_scene_ai_detect', 'scene_ai_detect');

  bindSlider('sm_scene_max_history', 'scene_max_history');

  bindPlacement('scene');

  bindSlider('sm_scene_inject_budget', 'scene_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  $('#sm_extract_scenes_now').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (refusedInReadOnly()) return;
    await panelJob(
      this,
      'Scene extraction',
      'Summarizing current scene...',
      async (left) => {
        const context = getContext();
        // Summarise the scene in progress. If it has no messages yet (a scene
        // was just archived), fall back to the last messages of the chat.
        const chatLength = context.chat.length;
        const openScene = getOpenSceneMessages();
        const messages = openScene.some((m) => m.mes && !m.is_system)
          ? openScene
          : context.chat.slice(-SCENE_FALLBACK_MESSAGES);
        const summary = await summarizeScene(messages);
        // The scene history is loaded after the model call, so without this
        // check the summary would be filed in the chat that is open by then.
        if (left()) return;
        if (!summary) {
          setStatusMessage('Scene summary failed.');
          return;
        }
        const history = loadSceneHistory();
        const max = extension_settings[MODULE_NAME].scene_max_history ?? 5;
        history.push({ summary, ts: Date.now() });
        if (history.length > max) history.splice(0, history.length - max);
        // The scene was just archived - the next one starts with whatever
        // comes after the messages that were summarised.
        setSceneStart(chatLength);
        await saveSceneHistory(history);
        injectSceneHistory();
        maybeInjectUnified();
        updateScenesUI();
        updateTokenDisplay();
        setStatusMessage('Scene added to history.');
      },
      'extractionRunning',
    );
  });

  $('#sm_clear_scenes').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (!(await callGenericPopup('Clear all scene history for this chat?', POPUP_TYPE.CONFIRM)))
      return;
    await clearSceneHistory();
    injectSceneHistory();
    updateScenesUI();
    setStatusMessage('Scene history cleared.');
  });
}

/**
 * Binds the story arcs: their settings, Extract Now and Clear.
 */
export function bindArcs() {
  bindCheckbox('sm_arcs_enabled', 'arcs_enabled', () => injectArcs());

  bindSlider('sm_arcs_max', 'arcs_max');

  bindPlacement('arcs');

  bindSlider('sm_arcs_inject_budget', 'arcs_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  $('#sm_extract_arcs_now').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (refusedInReadOnly()) return;
    await panelJob(
      this,
      'Arc extraction',
      'Extracting story arcs...',
      async (left) => {
        const context = getContext();
        const recentMessages = getStableExtractionWindowWithFallback(context.chat, 100);
        // A resolved arc is also removed from the character's pinned arcs,
        // which needs the character's name. A group's pinned arcs belong to
        // the group and are updated after the call.
        const soloCharacter = context.groupId ? null : getSelectedCharacterName();
        const count = await extractArcs(recentMessages, soloCharacter, left);
        if (left()) return;
        if (context.groupId) syncResolvedArcsToGroup(context.groupId);
        injectArcs();
        maybeInjectUnified();
        updateArcsUI();
        updateTokenDisplay();
        setStatusMessage(
          count > 0 ? `${count} arc${count === 1 ? '' : 's'} found.` : 'No new arcs found.',
        );
      },
      'extractionRunning',
    );
  });

  $('#sm_clear_arcs').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (!(await callGenericPopup('Clear all story arcs for this chat?', POPUP_TYPE.CONFIRM)))
      return;
    await clearArcs();
    injectArcs();
    updateArcsUI();
    setStatusMessage('Arcs cleared.');
  });
}

/**
 * Binds the away recap: its settings and the Recap Now button.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindRecap(s) {
  bindCheckbox('sm_recap_enabled', 'recap_enabled');

  $('#sm_recap_threshold')
    .val(s.recap_threshold_hours)
    .on('input', function () {
      const val = parseFloat($(this).val());
      extension_settings[MODULE_NAME].recap_threshold_hours = val;
      $('#sm_recap_threshold_value').text(val + 'h');
      saveSettingsDebounced();
    });
  $('#sm_recap_threshold_value').text(s.recap_threshold_hours + 'h');

  $('#sm_recap_now').on('click', async function () {
    await panelJob(this, 'Recap generation', 'Generating recap...', async (left) => {
      const recap = await generateRecap();
      if (left()) return;
      if (recap) {
        displayRecap(recap);
        setStatusMessage('Recap displayed.');
      } else {
        setStatusMessage('Recap failed.');
      }
    });
  });
}
