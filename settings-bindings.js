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
 * Binders for the controls of the settings panel that do nothing but hold a
 * setting. Each shows the stored value when the panel is built and, when the
 * user changes the control, stores the new value and saves the settings.
 * What a change means for the prompt is not their business: one listener for
 * the whole panel re-injects after any change (see bindSettingsUI). A control
 * that has to do more than store gets an `after` function, or a handler of
 * its own next to the others.
 *
 * bindCheckbox  - checkbox <-> boolean setting
 * bindSlider    - range input with its value label (#<id>_value) <-> whole number
 * bindNumber    - number field, or select with numeric values <-> whole number
 * bindText      - text field or textarea <-> string
 * bindRadios    - radio group (by name) <-> whole number
 * bindPlacement - the position, depth and role controls of one tier
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { MODULE_NAME } from './constants.js';

/**
 * The stored settings. Asked for anew every time: a handler must write to
 * the object that is current when the user acts.
 * @returns {object}
 */
const settings = () => extension_settings[MODULE_NAME];

/**
 * Binds a checkbox to a boolean setting.
 * @param {string} id - Element id, without the #.
 * @param {string} key - Settings key.
 * @param {function(boolean): void} [after] - Called with the new value once it is stored.
 */
export function bindCheckbox(id, key, after) {
  $(`#${id}`)
    .prop('checked', settings()[key])
    .on('change', function () {
      const on = $(this).prop('checked');
      settings()[key] = on;
      saveSettingsDebounced();
      after?.(on);
    });
}

/**
 * Binds a range input to a whole-number setting and keeps the label next to
 * it (the element with the id `<id>_value`) showing the value.
 * @param {string} id - Element id of the input, without the #.
 * @param {string} key - Settings key.
 * @param {object} [options]
 * @param {string} [options.suffix=''] - Text after the number in the label, for example '%'.
 * @param {function(number): void} [options.after] - Called with the new value once it is stored.
 */
export function bindSlider(id, key, { suffix = '', after } = {}) {
  const show = (value) => $(`#${id}_value`).text(suffix ? value + suffix : value);
  show(settings()[key]);
  $(`#${id}`)
    .val(settings()[key])
    .on('input', function () {
      const value = parseInt($(this).val(), 10);
      settings()[key] = value;
      show(value);
      saveSettingsDebounced();
      after?.(value);
    });
}

/**
 * Binds a number field, or a select whose values are numbers, to a
 * whole-number setting.
 * @param {string} id - Element id, without the #.
 * @param {string} key - Settings key.
 * @param {object} [options]
 * @param {'input'|'change'} [options.on='input'] - The event that stores the value.
 * @param {function(number): void} [options.after] - Called with the new value once it is stored.
 */
export function bindNumber(id, key, { on = 'input', after } = {}) {
  $(`#${id}`)
    .val(settings()[key])
    .on(on, function () {
      const value = parseInt($(this).val(), 10);
      settings()[key] = value;
      saveSettingsDebounced();
      after?.(value);
    });
}

/**
 * Binds a text field or a textarea to a string setting.
 * @param {string} id - Element id, without the #.
 * @param {string} key - Settings key.
 * @param {object} [options]
 * @param {boolean} [options.trim=false] - Store the text without spaces around it.
 */
export function bindText(id, key, { trim = false } = {}) {
  $(`#${id}`)
    .val(settings()[key])
    .on('input', function () {
      const text = $(this).val();
      settings()[key] = trim ? text.trim() : text;
      saveSettingsDebounced();
    });
}

/**
 * Binds a group of radio buttons to a whole-number setting: the button whose
 * value is the stored number is the checked one.
 * @param {string} name - The name the radio buttons share.
 * @param {string} key - Settings key.
 * @param {function(number): void} [after] - Called with the new value once it is stored.
 */
export function bindRadios(name, key, after) {
  $(`input[name="${name}"][value="${settings()[key]}"]`).prop('checked', true);
  $(`input[name="${name}"]`).on('change', function () {
    const value = parseInt($(this).val(), 10);
    settings()[key] = value;
    saveSettingsDebounced();
    after?.(value);
  });
}

/**
 * Binds the three controls that say where a tier's text goes in the prompt:
 * the position radio buttons (`sm_<tier>_position`), the depth field
 * (`sm_<tier>_depth`) and the role select (`sm_<tier>_role`). The settings
 * keys are the same names without the `sm_`.
 * @param {string} tier - The tier's prefix in ids and settings keys, for example 'session'.
 */
export function bindPlacement(tier) {
  bindRadios(`sm_${tier}_position`, `${tier}_position`);
  bindNumber(`sm_${tier}_depth`, `${tier}_depth`);
  bindNumber(`sm_${tier}_role`, `${tier}_role`, { on: 'change' });
}
