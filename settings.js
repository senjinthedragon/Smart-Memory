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
 * The settings panel. bindSettingsUI binds the controls at the top of the
 * panel itself (master switch, simple or advanced mode, total budget,
 * extraction frequency, group member selector) and calls one function for
 * every other section, in the order the sections were always bound:
 *
 *   settings-sources.js     where the memory model and the embeddings come from
 *   settings-model-test.js  the model test button
 *   settings-memory.js      short-term, canon, consolidation, long-term, session, profiles
 *   settings-story.js       relationships, perspectives, state ledger, scenes, arcs, recap
 *   settings-chat.js        Memorize Chat, Forget This Chat, read-only, memory graph, continuity
 *   settings-general.js     activity indicator, logging, auto-tune, unified injection, macros, About
 *   settings-shared.js      what those modules share (error toast, panelJob, refusals)
 *
 * The settings themselves (defaults, loading, migrations) are in
 * settings-defaults.js.
 *
 * bindSettingsUI   - wires all settings panel controls; takes a ctrl object
 *                    with the few index.js functions it needs, so this module
 *                    never imports from index.js. Shared flags come from
 *                    pipeline-state.js
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { defaultSettings } from './settings-defaults.js';
import { extension_settings } from '../../../extensions.js';
import { MODULE_NAME } from './constants.js';
import { injectMemories, isReadOnly } from './longterm.js';
import { injectSessionMemories } from './session.js';
import { injectCanon } from './canon.js';
import { injectProfiles, loadProfiles } from './profiles.js';
import { maybeInjectUnified } from './unified-inject.js';
import { state, getSelectedCharacterName } from './pipeline-state.js';
import { isMemorizeRunning } from './memorize.js';
import {
  TUNABLE_TIERS,
  totalBudgetFromSettings,
  applyTotalBudget,
  reinjectAfterBudgetChange,
  autoTuneBudgets,
} from './budgets.js';
import { updateLongTermUI, updateSessionUI } from './ui-memories.js';
import {
  updateRelationshipHistoryUI,
  updateEpistemicUI,
  updateCanonUI,
  updateProfilesUI,
} from './ui-story.js';
import { updateReadOnlyUI, updatePerChatUI, updateTokenDisplay } from './ui.js';
import { bindModelSource, bindEmbeddings } from './settings-sources.js';
import { bindModelTest } from './settings-model-test.js';
import {
  bindShortTerm,
  bindCanon,
  bindConsolidation,
  bindLongTerm,
  bindSession,
  bindProfiles,
} from './settings-memory.js';
import {
  bindRelationships,
  bindPerspectives,
  bindStateLedger,
  bindScenes,
  bindArcs,
  bindRecap,
} from './settings-story.js';
import {
  bindMemorizeChat,
  bindClearChat,
  bindReadOnly,
  bindPerChatMemories,
  bindMemoryGraph,
  bindContinuity,
} from './settings-chat.js';
import { applyInjectionOverrideUI, bindGeneral, bindAbout } from './settings-general.js';

// ---- Settings mode helpers -----------------------------------------------

// Extraction frequency presets for the simple-mode dropdown.
const EXTRACTION_FREQUENCY_MAP = { low: 5, medium: 3, high: 1 };

/**
 * Shows or hides advanced-only controls based on the current settings mode.
 * Also syncs the simplified budget slider value from the current per-tier totals.
 * @param {'simple'|'advanced'} mode
 */
function applySettingsMode(mode) {
  const isSimple = mode === 'simple';
  $('.sm-advanced-only').toggle(!isSimple);
  $('.sm-simple-only').toggle(isSimple);
  if (isSimple) {
    const total = totalBudgetFromSettings(extension_settings[MODULE_NAME]);
    $('#sm_total_budget').val(total);
    $('#sm_total_budget_value').text(total);
    syncExtractionFrequency();
  }
}

/**
 * Makes the simple-mode frequency dropdown show what the two "extract every"
 * settings really are. After a change in advanced mode they can match none of
 * the presets; a "Custom" entry is shown then, instead of a preset that is
 * not in effect.
 */
function syncExtractionFrequency() {
  const s = extension_settings[MODULE_NAME];
  const $select = $('#sm_extraction_frequency');
  $select.find('option[value="custom"]').remove();
  const longTerm = s.longterm_extract_every;
  const session = s.session_extract_every;
  const preset = Object.keys(EXTRACTION_FREQUENCY_MAP).find(
    (name) => EXTRACTION_FREQUENCY_MAP[name] === longTerm && longTerm === session,
  );
  if (preset) {
    $select.val(preset);
    return;
  }
  const label =
    longTerm === session
      ? `Custom (every ${longTerm} messages)`
      : `Custom (long-term every ${longTerm}, session every ${session})`;
  $select.append($('<option value="custom">').text(label)).val('custom');
}

// Typing in the panel re-injects once the typing has paused this long.
const REINJECT_DELAY_MS = 400;

// Parts of the panel where a field holds stored content, not a setting.
const CONTENT_EDITORS =
  '.sm_memory_item, .sm_arc_item, .sm_add_memory_form, .sm_state_card_editor, #sm_relationship_add_form';

/**
 * Binds all settings panel controls to their corresponding settings values.
 * Each control reads from extension_settings[MODULE_NAME] on mount and writes
 * back on change, calling saveSettingsDebounced() to persist.
 *
 * @param {Object} ctrl - Callbacks from index.js: clearAllInjections, onChatChanged.
 */
export function bindSettingsUI(ctrl) {
  const s = extension_settings[MODULE_NAME];

  // The enable checkboxes in the section headers need no click handling: a
  // browser does not fold a <details> for a click on a control inside its
  // <summary>. (A handler that stopped the click used to sit here. It ran at
  // document level, after the fact, and did nothing.)

  // ---- Drawer height ---------------------------------------------------
  // SillyTavern slides a drawer open and shut with jQuery and stops a slide
  // that is still running when the header is clicked again. A stopped slide
  // leaves the height it had reached on the element, and jQuery puts the
  // overflow back to visible. From then on everything that makes the panel
  // taller (a section opened, a list filled) is drawn over whatever follows
  // the panel on the page. Once the sliding is over the leftovers are
  // removed, so the drawer is as tall as its content again.
  $('#smart_memory_settings .inline-drawer-toggle').on('click', function () {
    const $content = $(this).closest('.inline-drawer').find('>.inline-drawer-content');
    // SillyTavern's handler sits on the document and runs after this one.
    setTimeout(() => {
      $content.promise().done(() => {
        if ($content.is(':animated')) return;
        $content.css({
          height: '',
          'padding-top': '',
          'padding-bottom': '',
          'margin-top': '',
          'margin-bottom': '',
        });
      });
    }, 0);
  });

  // ---- Master toggle ---------------------------------------------------
  $('#sm_enabled')
    .prop('checked', s.enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].enabled = $(this).prop('checked');
      saveSettingsDebounced();
      if (!extension_settings[MODULE_NAME].enabled) {
        // Remove all injections immediately so nothing lingers in the prompt.
        ctrl.clearAllInjections();
      } else {
        // Restore injections from stored data so the user picks up where they left off.
        ctrl.onChatChanged();
      }
    });

  // ---- Settings mode toggle --------------------------------------------
  $('#sm_settings_mode_advanced')
    .prop('checked', s.settings_mode === 'advanced')
    .on('change', function () {
      const mode = $(this).prop('checked') ? 'advanced' : 'simple';
      extension_settings[MODULE_NAME].settings_mode = mode;
      saveSettingsDebounced();
      applySettingsMode(mode);
      applyInjectionOverrideUI();
    });

  // ---- Simplified total budget slider ----------------------------------
  $('#sm_total_budget')
    .val(totalBudgetFromSettings(s))
    .on('input', function () {
      const total = parseInt($(this).val(), 10);
      $('#sm_total_budget_value').text(total);
      applyTotalBudget(total, extension_settings[MODULE_NAME]);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });

  $('#sm_reset_budgets').on('click', function () {
    const cur = extension_settings[MODULE_NAME];
    const budgetKeys = [
      'longterm_inject_budget',
      'session_inject_budget',
      'scene_inject_budget',
      'arcs_inject_budget',
      'canon_inject_budget',
      'profiles_inject_budget',
      'relationships_inject_budget',
      'epistemic_inject_budget',
      'state_ledger_inject_budget',
    ];
    for (const key of budgetKeys) {
      cur[key] = defaultSettings[key];
    }
    // Sync all slider DOM elements to the restored values.
    for (const { setting, slider, display, fmt } of TUNABLE_TIERS) {
      $(`#${slider}`).val(cur[setting]);
      $(`#${display}`).text(fmt(cur[setting]));
    }
    // Sync the simple-mode total slider.
    const total = totalBudgetFromSettings(cur);
    $('#sm_total_budget').val(total);
    $('#sm_total_budget_value').text(total);
    saveSettingsDebounced();
    reinjectAfterBudgetChange(getSelectedCharacterName());
  });

  // Apply initial mode on load.
  applySettingsMode(s.settings_mode ?? 'simple');

  // ---- Group chat character selector -----------------------------------
  $('#sm_group_char_select').on('change', async function () {
    const selection = $(this).val() || null;
    state.selectedGroupCharacter = selection;
    updateLongTermUI(state.selectedGroupCharacter);
    updateRelationshipHistoryUI(state.selectedGroupCharacter);
    updateEpistemicUI(state.selectedGroupCharacter);
    updateSessionUI();
    updateReadOnlyUI(isReadOnly());
    updatePerChatUI();
    updateCanonUI(state.selectedGroupCharacter);
    updateProfilesUI(loadProfiles(state.selectedGroupCharacter));
    // Re-inject the character-specific slots so updateTokenDisplay reads
    // the selected character's content rather than whoever responded last.
    // onGroupMemberDrafted will overwrite these again before the next Generate().
    await injectMemories(selection);
    if (state.selectedGroupCharacter !== selection) return;
    await injectSessionMemories();
    injectCanon(selection);
    injectProfiles(selection);
    maybeInjectUnified();
    updateTokenDisplay();
    autoTuneBudgets(selection);
  });

  bindModelSource(s);
  bindModelTest();

  // ---- Extraction frequency (simple mode) ----------------------------
  syncExtractionFrequency();
  $('#sm_extraction_frequency').on('change', function () {
    const freq = $(this).val();
    // "Custom" only reports values set in advanced mode. It sets nothing.
    if (!(freq in EXTRACTION_FREQUENCY_MAP)) return;
    const every = EXTRACTION_FREQUENCY_MAP[freq];
    const settings = extension_settings[MODULE_NAME];
    settings.extraction_frequency = freq;
    settings.longterm_extract_every = every;
    settings.session_extract_every = every;
    saveSettingsDebounced();
    // Keep the advanced sliders in sync so switching to advanced mode shows the right values.
    $('#sm_longterm_extract_every').val(every);
    $('#sm_longterm_extract_every_value').text(every);
    $('#sm_session_extract_every').val(every);
    $('#sm_session_extract_every_value').text(every);
    syncExtractionFrequency();
  });

  bindShortTerm();
  bindCanon();
  bindConsolidation(s);
  bindLongTerm();
  bindRelationships();
  bindPerspectives(s);
  bindStateLedger(s);
  bindSession();
  bindScenes();
  bindArcs();
  bindRecap(s);
  bindMemorizeChat();
  bindClearChat();
  bindReadOnly();
  bindPerChatMemories();
  bindEmbeddings(s);
  bindProfiles(s);
  bindMemoryGraph();
  bindContinuity();
  bindGeneral(s);
  bindAbout();

  // ---- Any setting changed: bring the prompt up to date ----------------
  // Nearly every setting decides what goes into the prompt, or where. The
  // handlers above store the new value; this puts it into effect, so that a
  // tier switched off, a moved injection position or an edited template does
  // not wait for the next memory pass. One listener for the whole panel: the
  // re-inject used to be a line in each handler, and about half of them did
  // not have it.
  let reinjectTimer = null;
  $('#smart_memory_settings').on('change input', 'input, select, textarea', function (e) {
    // Editors for stored content save and inject through their own buttons.
    if (e?.target?.closest?.(CONTENT_EDITORS)) return;
    clearTimeout(reinjectTimer);
    reinjectTimer = setTimeout(() => {
      // A pass that is running injects everything itself when it is done.
      if (state.extractionRunning || isMemorizeRunning()) return;
      reinjectAfterBudgetChange(getSelectedCharacterName()).catch(console.error);
    }, REINJECT_DELAY_MS);
  });
}
