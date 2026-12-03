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
 * Settings panel: the tiers that hold what is remembered. One function per
 * section of the panel, each binding the section's settings and buttons.
 *
 * bindShortTerm      - short-term summary: settings, Summarize Now, editing the summary
 * bindCanon          - canon: settings, Generate Canon, editing the canon
 * bindConsolidation  - consolidation of long-term memories
 * bindLongTerm       - long-term memory: settings, Extract Now, Clear
 * bindSession        - session memory: settings, Extract Now, Clear
 * bindProfiles       - character and user profiles: settings, Regenerate
 */

import {
  extension_prompt_types,
  setExtensionPrompt,
  saveSettingsDebounced,
} from '../../../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { MODULE_NAME, META_KEY, PROMPT_KEY_PROFILES, PROMPT_KEY_CANON } from './constants.js';
import { runCompaction, injectSummary } from './compaction.js';
import {
  extractAndStoreMemories,
  injectMemories,
  clearCharacterMemories,
  clearRelationshipHistory,
  injectRelationshipHistory,
} from './longterm.js';
import { clearEpistemicKnowledge, injectEpistemicKnowledge } from './epistemic.js';
import { extractSessionMemories, injectSessionMemories, clearSessionMemories } from './session.js';
import { loadArcSummaries } from './arcs.js';
import { clearCanon, generateCanon, injectCanon, saveCanon } from './canon.js';
import { clearSessionEntityRegistry } from './graph-migration.js';
import { clearStateLedger, injectStateLedger } from './state-ledger.js';
import { generateProfiles, injectProfiles, loadProfiles } from './profiles.js';
import { maybeInjectUnified } from './unified-inject.js';
import { state, getSelectedCharacterName } from './pipeline-state.js';
import { reinjectAfterBudgetChange } from './budgets.js';
import { getStableExtractionWindowWithFallback } from './pipeline.js';
import { updateEntityPanel } from './ui-entities.js';
import { updateLongTermUI, updateSessionUI } from './ui-memories.js';
import {
  updateRelationshipHistoryUI,
  updateEpistemicUI,
  updateShortTermUI,
  updateCanonUI,
  updateProfilesUI,
} from './ui-story.js';
import { setStatusMessage, updateTokenDisplay } from './ui.js';
import { panelJob, isCatchUpRunning, refusedInReadOnly } from './settings-shared.js';
import {
  bindCheckbox,
  bindSlider,
  bindNumber,
  bindText,
  bindPlacement,
} from './settings-bindings.js';

/**
 * Binds the short-term summary: its settings, the Summarize Now button and
 * the box the summary can be edited in.
 */
export function bindShortTerm() {
  bindCheckbox('sm_compaction_enabled', 'compaction_enabled');

  bindSlider('sm_compaction_threshold', 'compaction_threshold', { suffix: '%' });

  bindSlider('sm_compaction_response_length', 'compaction_response_length');

  bindText('sm_compaction_template', 'compaction_template');

  bindPlacement('compaction');

  $('#sm_summarize_now').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (state.compactionRunning) return;
    await panelJob(
      this,
      'Summary generation',
      'Extracting short-term memories...',
      async (left) => {
        const summary = await runCompaction();
        if (left()) return;
        if (!summary) {
          setStatusMessage('Nothing to summarize yet.');
          return;
        }
        injectSummary(summary);
        updateShortTermUI(summary);
        maybeInjectUnified();
        updateTokenDisplay();
        setStatusMessage('Summary updated.');
      },
      'compactionRunning',
    );
  });

  // Allow manual edits to the summary textarea to take effect immediately.
  $('#sm_current_summary').on('input', function () {
    const context = getContext();
    if (!context.chatMetadata) context.chatMetadata = {};
    if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
    const val = $(this).val();
    context.chatMetadata[META_KEY].summary = val;
    context.saveMetadata();
    injectSummary(val);
  });
}

/**
 * Binds the canon: its settings, the Generate Canon button and the box the
 * canon can be edited in.
 */
export function bindCanon() {
  bindCheckbox('sm_canon_enabled', 'canon_enabled', () => {
    if (!extension_settings[MODULE_NAME].canon_enabled) {
      setExtensionPrompt(PROMPT_KEY_CANON, '', extension_prompt_types.NONE, 0);
      updateTokenDisplay();
    } else {
      injectCanon(getSelectedCharacterName());
      updateTokenDisplay();
    }
  });

  bindSlider('sm_canon_inject_budget', 'canon_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  bindText('sm_canon_template', 'canon_template');

  bindPlacement('canon');

  // Allow manual edits to the canon textarea to take effect immediately.
  $('#sm_canon_display').on('input', function () {
    const characterName = getSelectedCharacterName();
    if (!characterName) return;
    const val = $(this).val().trim();
    if (val) {
      saveCanon(characterName, val);
      injectCanon(characterName);
    } else {
      clearCanon(characterName);
    }
    updateTokenDisplay();
  });

  $('#sm_generate_canon').on('click', async function () {
    if (isCatchUpRunning()) return;
    const characterName = getSelectedCharacterName();
    if (!characterName) {
      toastr.warning('No character loaded.', 'Smart Memory');
      return;
    }
    if (loadArcSummaries().length === 0) {
      toastr.warning(
        'Canon requires at least one resolved arc summary. Resolve a story arc first.',
        'Smart Memory',
      );
      return;
    }
    await panelJob(this, 'Canon generation', 'Generating canon summary...', async (left) => {
      const text = await generateCanon(characterName);
      if (left()) return;
      if (text) {
        injectCanon(characterName);
        updateCanonUI(characterName);
        maybeInjectUnified();
        updateTokenDisplay();
        setStatusMessage('Canon summary updated.');
      } else {
        setStatusMessage('');
        toastr.warning('Canon generation returned no output.', 'Smart Memory');
      }
    });
  });
}

/**
 * Binds the consolidation switch.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindConsolidation(s) {
  bindCheckbox('sm_consolidate_enabled', 'consolidation_enabled');

  for (const [type, defVal] of [
    ['fact', 4],
    ['relationship', 3],
    ['preference', 3],
    ['event', 4],
  ]) {
    const key = `longterm_consolidation_threshold_${type}`;
    const spanId = `#sm_longterm_threshold_${type}_value`;
    $(`#sm_longterm_threshold_${type}`)
      .val(s[key] ?? defVal)
      .on('input', function () {
        const val = parseInt($(this).val(), 10);
        extension_settings[MODULE_NAME][key] = val;
        $(spanId).text(val);
        saveSettingsDebounced();
      });
    $(spanId).text(s[key] ?? defVal);
  }

  for (const [type, defVal] of [
    ['scene', 3],
    ['revelation', 3],
    ['development', 3],
    ['detail', 3],
  ]) {
    const key = `session_consolidation_threshold_${type}`;
    const spanId = `#sm_session_threshold_${type}_value`;
    $(`#sm_session_threshold_${type}`)
      .val(s[key] ?? defVal)
      .on('input', function () {
        const val = parseInt($(this).val(), 10);
        extension_settings[MODULE_NAME][key] = val;
        $(spanId).text(val);
        saveSettingsDebounced();
      });
    $(spanId).text(s[key] ?? defVal);
  }
}

/**
 * Binds long-term memory: its settings, Extract Now and Clear.
 */
export function bindLongTerm() {
  bindCheckbox('sm_longterm_enabled', 'longterm_enabled', () =>
    injectMemories(getSelectedCharacterName()).catch(console.error),
  );

  bindSlider('sm_longterm_extract_every', 'longterm_extract_every');

  bindSlider('sm_longterm_max_memories', 'longterm_max_memories');

  bindText('sm_longterm_template', 'longterm_template');

  bindPlacement('longterm');

  bindNumber('sm_longterm_triggered_depth', 'longterm_triggered_depth', { on: 'change' });

  bindCheckbox('sm_longterm_triggers_enabled', 'longterm_triggers_enabled');

  bindSlider('sm_longterm_inject_budget', 'longterm_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  $('#sm_extract_now').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (refusedInReadOnly()) return;
    if (state.consolidationRunning) return;
    const characterName = getSelectedCharacterName();
    if (!characterName) return;
    await panelJob(
      this,
      'Memory extraction',
      `Extracting memories for ${characterName}...`,
      async (left) => {
        const context = getContext();
        const stable = getStableExtractionWindowWithFallback(context.chat, 20);
        // In a group, a member's memories come from the messages that member
        // was part of, as in the automatic pass.
        const recentMessages = context.groupId
          ? stable.filter((m) => m.is_user || m.name === characterName)
          : stable;
        const count = await extractAndStoreMemories(characterName, recentMessages, (text) => {
          if (!left()) setStatusMessage(text);
        });
        // Long-term memories belong to the character, so they are kept even
        // when the chat was switched meanwhile. Only the panel is left alone.
        saveSettingsDebounced();
        if (left()) return;
        await injectMemories(characterName);
        injectRelationshipHistory(characterName);
        maybeInjectUnified();
        updateLongTermUI(characterName);
        updateRelationshipHistoryUI(characterName);
        updateEpistemicUI(characterName);
        updateTokenDisplay();
        setStatusMessage(
          count > 0
            ? `${count} new memor${count === 1 ? 'y' : 'ies'} saved for ${characterName}.`
            : `No new memories found for ${characterName}.`,
        );
      },
      'extractionRunning',
    );
  });

  $('#sm_clear_memories').on('click', async function () {
    if (isCatchUpRunning()) return;
    const characterName = getSelectedCharacterName();
    if (!characterName) return;
    if (!(await callGenericPopup(`Clear all memories for "${characterName}"?`, POPUP_TYPE.CONFIRM)))
      return;
    clearCharacterMemories(characterName);
    clearRelationshipHistory(characterName);
    clearEpistemicKnowledge(characterName);
    clearCanon(characterName);
    saveSettingsDebounced();
    updateLongTermUI(characterName);
    updateCanonUI(characterName);
    updateRelationshipHistoryUI(characterName);
    updateEpistemicUI(characterName);
    await injectMemories(null).catch(console.error);
    injectRelationshipHistory(null);
    injectEpistemicKnowledge(null, null);
    injectStateLedger();
    maybeInjectUnified();
    // The character's entities went with the memories.
    updateEntityPanel(characterName);
    updateTokenDisplay();
    setStatusMessage('Memories cleared.');
  });
}

/**
 * Binds session memory: its settings, Extract Now and Clear.
 */
export function bindSession() {
  bindCheckbox('sm_session_enabled', 'session_enabled', () => injectSessionMemories());

  bindSlider('sm_session_extract_every', 'session_extract_every');

  bindSlider('sm_session_max_memories', 'session_max_memories');

  bindText('sm_session_template', 'session_template');

  bindPlacement('session');

  bindSlider('sm_session_inject_budget', 'session_inject_budget', {
    after: () => reinjectAfterBudgetChange(getSelectedCharacterName()),
  });

  $('#sm_extract_session_now').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (refusedInReadOnly()) return;
    await panelJob(
      this,
      'Session extraction',
      'Extracting session memories...',
      async (left) => {
        const context = getContext();
        const recentMessages = getStableExtractionWindowWithFallback(context.chat, 40);
        const count = await extractSessionMemories(recentMessages, left);
        if (left()) return;
        await injectSessionMemories();
        maybeInjectUnified();
        updateSessionUI();
        updateTokenDisplay();
        setStatusMessage(
          count > 0
            ? `${count} session item${count === 1 ? '' : 's'} saved.`
            : 'No new session items found.',
        );
      },
      'extractionRunning',
    );
  });

  $('#sm_clear_session').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (
      !(await callGenericPopup(
        'Clear all session memories for this chat?\n\nThe entities found in this chat and their state cards are cleared with them.',
        POPUP_TYPE.CONFIRM,
      ))
    )
      return;
    // Started together: each changes the chat's metadata before its save is
    // awaited. One after the other, a chat switch during a save would send
    // the remaining clears to the chat opened since.
    await Promise.all([clearSessionMemories(), clearSessionEntityRegistry(), clearStateLedger()]);
    await injectSessionMemories();
    injectStateLedger();
    maybeInjectUnified();
    updateSessionUI();
    updateEntityPanel(getSelectedCharacterName());
    updateTokenDisplay();
    setStatusMessage('Session memories cleared.');
  });
}

/**
 * Binds the profiles: their settings and the Regenerate button.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindProfiles(s) {
  bindCheckbox('sm_profiles_enabled', 'profiles_enabled', () => {
    if (!extension_settings[MODULE_NAME].profiles_enabled) {
      setExtensionPrompt(PROMPT_KEY_PROFILES, '', extension_prompt_types.NONE, 0);
      updateTokenDisplay();
    } else {
      injectProfiles(getSelectedCharacterName());
    }
  });

  const $profilesThresholdVal = $('#sm_profiles_stale_threshold_value');
  const formatProfilesThreshold = (v) => (v >= 60 ? `${Math.round(v / 60)}h` : `${v}m`);
  $profilesThresholdVal.text(formatProfilesThreshold(s.profiles_stale_threshold_minutes ?? 30));
  $('#sm_profiles_stale_threshold')
    .val(s.profiles_stale_threshold_minutes ?? 30)
    .on('input', function () {
      const v = Number($(this).val());
      $profilesThresholdVal.text(formatProfilesThreshold(v));
      extension_settings[MODULE_NAME].profiles_stale_threshold_minutes = v;
      saveSettingsDebounced();
    });

  const $regenEveryVal = $('#sm_profiles_regen_every_value');
  const formatRegenEvery = (v) => (v === 0 ? 'extraction only' : `${v} msg${v === 1 ? '' : 's'}`);
  $regenEveryVal.text(formatRegenEvery(s.profiles_regen_every ?? 0));
  $('#sm_profiles_regen_every')
    .val(s.profiles_regen_every ?? 0)
    .on('input', function () {
      const v = Number($(this).val());
      $regenEveryVal.text(formatRegenEvery(v));
      extension_settings[MODULE_NAME].profiles_regen_every = v;
      saveSettingsDebounced();
    });

  $('#sm_profiles_regenerate').on('click', async function () {
    if (isCatchUpRunning()) return;
    if (refusedInReadOnly()) return;
    const characterName = getSelectedCharacterName();
    if (!characterName) {
      toastr.warning('No active character - profiles need a character.', 'Smart Memory', {
        timeOut: 3000,
        positionClass: 'toast-bottom-right',
      });
      return;
    }
    await panelJob(this, 'Profile generation', 'Generating profiles...', async (left) => {
      // The button always asks the model, even when nothing changed.
      const profiles = await generateProfiles(characterName, left, true);
      if (left()) return;
      if (profiles) {
        injectProfiles(characterName);
        maybeInjectUnified();
        updateProfilesUI(profiles);
        updateTokenDisplay();
        setStatusMessage('Profiles updated.');
      } else {
        setStatusMessage('Profile generation returned no output.');
      }
    });
  });

  const $profilesBudgetVal = $('#sm_profiles_inject_budget_value');
  $('#sm_profiles_inject_budget')
    .val(s.profiles_inject_budget ?? 400)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].profiles_inject_budget = val;
      $profilesBudgetVal.text(val + ' tokens');
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });
  $profilesBudgetVal.text((s.profiles_inject_budget ?? 400) + ' tokens');

  const currentProfilesPosition = s.profiles_position ?? extension_prompt_types.IN_PROMPT;
  $(`input[name="sm_profiles_position"][value="${currentProfilesPosition}"]`).prop('checked', true);
  $('input[name="sm_profiles_position"]').on('change', function () {
    extension_settings[MODULE_NAME].profiles_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
    injectProfiles(getSelectedCharacterName());
  });

  bindNumber('sm_profiles_depth', 'profiles_depth', {
    after: () => injectProfiles(getSelectedCharacterName()),
  });

  bindNumber('sm_profiles_role', 'profiles_role', {
    on: 'change',
    after: () => injectProfiles(getSelectedCharacterName()),
  });

  updateProfilesUI(loadProfiles(getSelectedCharacterName()));
}
