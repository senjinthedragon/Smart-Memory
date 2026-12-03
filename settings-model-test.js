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
 * Settings panel: the model test. The test itself is in model-test.js; this
 * is its button and the paginated result under it.
 *
 * bindModelTest  - the Test Extraction Model button
 */

import { stopGeneration } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { MODULE_NAME } from './constants.js';
import { memory_sources, abortCurrentMemoryGeneration } from './generate.js';
import { runModelTest } from './model-test.js';

/** Set to true while a model test is running to allow cancellation. */
let modelTestRunning = false;

/**
 * Binds the Test Extraction Model button: runs the fixed test scenario through
 * the extraction tiers, shows the result tier by tier, and cancels a running
 * test when clicked again.
 */
export function bindModelTest() {
  $('#sm_model_test_btn').on('click', async function () {
    const $btn = $(this);
    const $result = $('#sm_model_test_result');

    const resetBtn = () =>
      $btn
        .prop('disabled', false)
        .html(
          '<i class="fa-solid fa-flask"></i> <span>Test Extraction Model <span class="sm-info" data-tooltip="Runs a fixed test scenario through all extraction tiers. Use this to check whether your configured model is suitable for Smart Memory before committing to a session.">ⓘ</span></span>',
        );

    // If a test is already running, cancel it and give immediate feedback.
    if (modelTestRunning) {
      modelTestRunning = false;
      // A memory model on Ollama or an OpenAI-compatible server is called by
      // this extension directly: that call is aborted here. SillyTavern's
      // stop only reaches calls made through the main API, and with another
      // source it would stop a roleplay reply that is being written instead.
      abortCurrentMemoryGeneration();
      const source = extension_settings[MODULE_NAME].source ?? memory_sources.main;
      if (source === memory_sources.main) stopGeneration();
      $btn
        .prop('disabled', true)
        .html('<i class="fa-solid fa-spinner fa-spin"></i> <span>Cancelling...</span>');
      $result
        .show()
        .html(
          '<div class="sm_model_test_running"><i class="fa-solid fa-spinner fa-spin"></i> Cancelling extraction test...</div>',
        );
      return;
    }

    modelTestRunning = true;
    $btn.html('<i class="fa-solid fa-circle-stop"></i> <span>Stop Testing</span>');
    $result
      .show()
      .html(
        '<div class="sm_model_test_running"><i class="fa-solid fa-spinner fa-spin"></i> Running extraction test...</div>' +
          '<div class="sm_model_test_preview_wrap" hidden>' +
          '<div class="sm_model_test_preview_header">Thinking</div>' +
          '<div class="sm_model_test_preview"></div>' +
          '</div>',
      );

    // Live preview during streaming (Ollama and local OpenAI Compatible only - see
    // generateMemoryExtract). Throttled to avoid flooding the DOM with per-token
    // updates on fast local models. Only shown for thinking models - a model with
    // no thinking output gets no preview at all, since the point is watching
    // reasoning for repetition/loops, not narrating final output token-by-token.
    // The box scrolls to its own bottom on every update so the newest tokens stay
    // visible instead of being clipped by the fixed-height overflow.
    let lastPreviewUpdate = 0;
    const PREVIEW_THROTTLE_MS = 150;
    const PREVIEW_TAIL_CHARS = 400;
    const onChunk = ({ thinking }) => {
      if (!thinking) return;
      const now = Date.now();
      if (now - lastPreviewUpdate < PREVIEW_THROTTLE_MS) return;
      lastPreviewUpdate = now;
      const tail =
        thinking.length > PREVIEW_TAIL_CHARS ? thinking.slice(-PREVIEW_TAIL_CHARS) : thinking;
      $result.find('.sm_model_test_preview_wrap').prop('hidden', false);
      const $preview = $result.find('.sm_model_test_preview').text(`…${tail}`);
      $preview.scrollTop($preview[0].scrollHeight);
    };

    let outcome;
    try {
      outcome = await runModelTest(
        () => !modelTestRunning,
        (current, total, name) => {
          $result
            .find('.sm_model_test_running')
            .html(
              `<i class="fa-solid fa-spinner fa-spin"></i> Running extraction test... (${current}/${total}: ${name})`,
            );
          $result.find('.sm_model_test_preview_wrap').prop('hidden', true);
          $result.find('.sm_model_test_preview').text('');
        },
        onChunk,
      );
    } catch (err) {
      console.error('[SmartMemory] Model test failed:', err);
      $result.html(
        '<div class="sm_model_test_fail"><i class="fa-solid fa-circle-xmark"></i> Test failed with an error. Check the browser console for details.</div>',
      );
      modelTestRunning = false;
      resetBtn();
      return;
    }

    modelTestRunning = false;
    resetBtn();

    if (outcome.cancelled) {
      $result.html(
        '<div class="sm_model_test_running"><i class="fa-solid fa-circle-xmark"></i> Test cancelled.</div>',
      );
      return;
    }

    if (outcome.failedTier) {
      $result.html(
        `<div class="sm_model_test_fail"><i class="fa-solid fa-circle-xmark"></i> <strong>${outcome.failedTier}</strong> returned no output. Your model may not be suitable for Smart Memory, or may need a stronger prompt style. Consider trying a different model.</div>`,
      );
      return;
    }

    // Core tiers passed - render paginated tier review. Optional tiers (State
    // Ledger, Perspectives & Secrets) may still be empty without failing the
    // test - note that in the header rather than hiding the results.
    const tiers = outcome.tiers;
    let current = 0;
    const emptyOptional = tiers.filter((t) => t.empty && !t.required);
    const passHeader = emptyOptional.length
      ? `<i class="fa-solid fa-circle-check"></i> Core tiers returned output. ` +
        `${emptyOptional.map((t) => t.name).join(', ')} (optional) returned no output - ` +
        `this model may need a stronger prompt style for that tier specifically.`
      : '<i class="fa-solid fa-circle-check"></i> All tiers returned output.';

    $result.html(`
      <div class="sm_model_test_pass_header">
        ${passHeader}
      </div>
      <div id="sm_model_test_tier_area"></div>
    `);

    function renderTier() {
      const tier = tiers[current];
      const sc = tier.scenario;
      const scenarioLines = sc.messages.map((m) => `${m.name}: ${m.mes ?? m.text}`).join('\n');
      const charactersNote = `Characters: ${sc.characters.join(', ')}`;
      const readWarning = sc.showReadWarning
        ? 'Read through this before judging - it is the only way to catch invented facts that look plausible.'
        : 'Reference scenario for this tier.';
      const $area = $('<div>');
      $area.append(
        $('<div class="sm_model_test_tier_name">').html(
          `${tier.name} <span class="sm_model_test_tier_pos">${current + 1} / ${tiers.length}</span>`,
        ),
      );
      const $details = $('<details class="sm_model_test_scenario">');
      $details.append($('<summary>').text('View test scenario'));
      $details.append(
        $('<p class="sm_model_test_scenario_note">').text(`${charactersNote}. ${readWarning}`),
      );
      $details.append(
        $('<textarea class="sm_model_test_output text_pole" readonly>').val(scenarioLines),
      );
      $area.append($details);
      $area.append($('<div class="sm_model_test_tier_hint">').text(tier.hint));
      $area.append(
        $('<textarea class="sm_model_test_output text_pole" readonly>').val(tier.items.join('\n')),
      );
      const $nav = $('<div class="sm_model_test_nav">');
      $nav.append(
        $('<button class="menu_button sm_model_test_prev">')
          .prop('disabled', current === 0)
          .html('&#8592; Previous'),
      );
      $nav.append(
        $('<button class="menu_button sm_model_test_next">')
          .prop('disabled', current === tiers.length - 1)
          .html('Next &#8594;'),
      );
      $area.append($nav);
      $('#sm_model_test_tier_area').empty().append($area);
      $area.find('.sm_model_test_prev').on('click', () => {
        if (current > 0) {
          current--;
          renderTier();
        }
      });
      $area.find('.sm_model_test_next').on('click', () => {
        if (current < tiers.length - 1) {
          current++;
          renderTier();
        }
      });
    }

    renderTier();
  });
}
