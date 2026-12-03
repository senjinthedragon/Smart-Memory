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
 * Settings panel: the settings that belong to no single tier.
 *
 * applyInjectionOverrideUI  - hides the per-tier placement controls while unified injection
 *                             or macro mode decides the placement
 * bindGeneral               - activity indicator, verbose logging, budget auto-tune, unified
 *                             injection, injection refresh period, macro mode
 * bindAbout                 - the About button
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { extension_settings } from '../../../extensions.js';
import { MODULE_NAME } from './constants.js';
import { loadAndInjectSummary } from './compaction.js';
import { injectMemories } from './longterm.js';
import { injectSessionMemories } from './session.js';
import { injectSceneHistory } from './scenes.js';
import { injectArcs } from './arcs.js';
import { injectCanon } from './canon.js';
import { injectProfiles } from './profiles.js';
import { clearUnifiedSlot, injectUnified, maybeInjectUnified } from './unified-inject.js';
import { getSelectedCharacterName } from './pipeline-state.js';
import { autoTuneBudgets } from './budgets.js';
import { updateShortTermUI, updateTokenDisplay } from './ui.js';

/**
 * Shows the per-tier position, depth and role blocks only when they have an
 * effect: in advanced mode, with neither unified injection nor macro mode
 * on. Budget and template blocks stay visible, because they still decide
 * what is trimmed and how it is formatted when the placement is done
 * elsewhere.
 */
export function applyInjectionOverrideUI() {
  const cur = extension_settings[MODULE_NAME];
  const unified = cur.unified_injection ?? false;
  const macros = cur.macros_enabled ?? false;
  const hide = unified || macros;
  const advanced = (cur.settings_mode ?? 'simple') === 'advanced';
  // Per-tier position/depth/role blocks are advanced-only and hidden by override modes.
  // Both conditions must be met to show them: advanced mode on and no override active.
  // Exclude sm_unified_position - it belongs to the unified block's own settings.
  $('[name$="_position"]:not([name="sm_unified_position"]), #sm_longterm_triggered_depth')
    .closest('.sm-block')
    .toggle(!hide && advanced);
  // Unified sub-settings are only relevant when unified injection is on,
  // macro mode is off, and advanced mode is active.
  $('#sm_unified_settings').toggle(unified && !macros && advanced);
}

/**
 * Binds the settings that belong to no single tier: the activity indicator,
 * verbose logging, budget auto-tune, unified injection with its placement,
 * the injection refresh period and macro mode.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindGeneral(s) {
  $('#sm_show_activity_indicator')
    .prop('checked', s.show_activity_indicator ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].show_activity_indicator = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_verbose_logging')
    .prop('checked', s.verbose_logging)
    .on('change', function () {
      extension_settings[MODULE_NAME].verbose_logging = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_auto_tune_budgets')
    .prop('checked', s.auto_tune_budgets ?? false)
    .on('change', function () {
      extension_settings[MODULE_NAME].auto_tune_budgets = $(this).prop('checked');
      saveSettingsDebounced();
      if ($(this).prop('checked')) autoTuneBudgets(getSelectedCharacterName());
    });

  $('#sm_unified_injection')
    .prop('checked', s.unified_injection ?? false)
    .on('change', function () {
      const enabled = $(this).prop('checked');
      extension_settings[MODULE_NAME].unified_injection = enabled;
      saveSettingsDebounced();
      applyInjectionOverrideUI();
      if (enabled) {
        injectUnified();
      } else {
        // Restore individual slots from stored data so the normal path
        // resumes immediately without waiting for the next generation.
        const characterName = getSelectedCharacterName();
        clearUnifiedSlot();
        const summary = loadAndInjectSummary();
        updateShortTermUI(summary);
        injectMemories(characterName);
        injectSessionMemories();
        injectSceneHistory();
        injectArcs();
        injectCanon(characterName);
        injectProfiles(characterName);
      }
      updateTokenDisplay();
    });
  $('[name="sm_unified_position"]')
    .filter(`[value="${s.unified_position ?? 2}"]`)
    .prop('checked', true);
  $('[name="sm_unified_position"]').on('change', function () {
    extension_settings[MODULE_NAME].unified_position = Number($(this).val());
    saveSettingsDebounced();
    maybeInjectUnified();
  });

  $('#sm_unified_depth')
    .val(s.unified_depth ?? 0)
    .on('change', function () {
      extension_settings[MODULE_NAME].unified_depth = Number($(this).val());
      saveSettingsDebounced();
      maybeInjectUnified();
    });

  $('#sm_unified_role')
    .val(s.unified_role ?? 0)
    .on('change', function () {
      extension_settings[MODULE_NAME].unified_role = Number($(this).val());
      saveSettingsDebounced();
      maybeInjectUnified();
    });

  const refreshPeriod = s.injection_refresh_period ?? 1;
  $('#sm_injection_refresh_period')
    .val(refreshPeriod)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      $('#sm_injection_refresh_period_value').text(val);
      extension_settings[MODULE_NAME].injection_refresh_period = val;
      saveSettingsDebounced();
    });
  $('#sm_injection_refresh_period_value').text(refreshPeriod);

  $('#sm_macros_enabled')
    .prop('checked', s.macros_enabled ?? false)
    .on('change', function () {
      const enabled = $(this).prop('checked');
      extension_settings[MODULE_NAME].macros_enabled = enabled;
      saveSettingsDebounced();
      applyInjectionOverrideUI();
    });
  applyInjectionOverrideUI();
}

/**
 * Binds the About button.
 */
export function bindAbout() {
  $('#sm_about').on('click', async function () {
    // Populate version from manifest.json so it stays in sync automatically.
    try {
      const manifest = await fetch(
        '/scripts/extensions/third-party/Smart-Memory/manifest.json',
      ).then((r) => r.json());
      $('#sm_about_version').text(manifest.version ?? '');
    } catch {
      $('#sm_about_version').text('');
    }
    const $modal = $('#sm_about_modal').clone().show();
    // Remove IDs from the clone so they do not duplicate the hidden template's IDs in the DOM.
    $modal.find('[id]').addBack('[id]').removeAttr('id');
    await callGenericPopup($modal[0], POPUP_TYPE.DISPLAY, '', {
      wide: false,
      large: false,
    });
  });
}
