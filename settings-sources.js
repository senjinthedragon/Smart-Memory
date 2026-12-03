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
 * Settings panel: where the models come from. The memory model's source with
 * its per-source settings, and the embeddings section.
 *
 * bindModelSource  - source picker, Ollama / OpenAI compatible / connection profile settings,
 *                    generation budget, thinking, hardware profile
 * bindEmbeddings   - embeddings on/off, source, model, thresholds, test button
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { MODULE_NAME } from './constants.js';
import {
  memory_sources,
  thinking_modes,
  fetchOllamaModels,
  findInstalledModel,
  looksLikeEmbeddingModel,
} from './generate.js';
import {
  getHardwareProfile,
  getEmbeddingBatch,
  clearEmbeddingFailed,
  getEmbeddingFailure,
  saveEmbeddingApiKey,
  hasEmbeddingApiKey,
} from './embeddings.js';
import { updateEmbeddingNotice } from './ui.js';
import { bindCheckbox, bindText } from './settings-bindings.js';

/**
 * Fills a model dropdown from the list of installed models and selects the
 * configured one.
 *
 * A configured model that is not in the list stays configured and is shown
 * as "(not installed)". It used to be replaced by the first model in the
 * list and saved, which silently changed the model: the default embedding
 * model "nomic-embed-text" never matched Ollama's "nomic-embed-text:latest"
 * and became whatever chat model sorted first.
 *
 * @param {jQuery} $select
 * @param {string[]} models - Installed model names.
 * @param {string} configured - The model in the settings.
 * @param {function(string): boolean} suggestable - Which models may be picked when nothing is
 *   configured.
 * @returns {string} The model that is selected now ('' when there is none).
 */
function fillModelSelect($select, models, configured, suggestable) {
  $select.empty();
  if (models.length === 0 && !configured) {
    $select.append('<option value="">No models found</option>');
    return '';
  }
  for (const name of models) $select.append($('<option>', { value: name, text: name }));

  let chosen = findInstalledModel(configured, models);
  if (!chosen && configured) {
    $select.prepend($('<option>', { value: configured, text: `${configured} (not installed)` }));
    chosen = configured;
  }
  if (!chosen) chosen = models.find(suggestable) ?? '';
  if (!chosen) $select.prepend('<option value="">Choose a model</option>');
  $select.val(chosen);
  return chosen;
}

/**
 * Fetches installed Ollama models and populates the memory model dropdown.
 * Falls back to the manual text input when Ollama cannot be reached.
 * @param {object} [options]
 * @param {boolean} [options.quiet=false] - No error toast. For the refresh at page load: an
 *   Ollama that is not running is then not news, and the manual field says the rest.
 */
async function refreshOllamaModels({ quiet = false } = {}) {
  const $select = $('#sm_ollama_model');
  const $manual = $('#sm_ollama_model_manual');
  const $btn = $('#sm_ollama_refresh');
  const prevModel = extension_settings[MODULE_NAME].ollama_model;
  $btn.prop('disabled', true);
  try {
    const models = await fetchOllamaModels();
    const chosen = fillModelSelect(
      $select,
      models,
      prevModel,
      (name) => !looksLikeEmbeddingModel(name),
    );
    if (chosen !== (prevModel ?? '')) {
      extension_settings[MODULE_NAME].ollama_model = chosen;
      saveSettingsDebounced();
    }
    // Fetch succeeded - use the dropdown and hide the manual fallback.
    $select.show();
    $manual.hide();
    $btn.show();
  } catch (err) {
    if (!quiet) {
      toastr.error(
        `Could not reach Ollama at ${extension_settings[MODULE_NAME].ollama_url || 'http://localhost:11434'}. Is it running?`,
        'Smart Memory',
      );
    }
    console.error('[SmartMemory] Ollama model fetch failed:', err);
    // Fetch failed - reveal the manual text input and hide the refresh
    // button (it would just fail again until Ollama is reachable).
    $select.hide();
    $manual.val(prevModel ?? '').show();
    $btn.hide();
  } finally {
    $btn.prop('disabled', false);
  }
}

/**
 * Fetches installed Ollama models and populates the embedding model dropdown.
 * Uses the embedding-specific URL so users can point embeddings at a separate
 * Ollama instance. Falls back to the manual text input on failure.
 * @param {object} [options]
 * @param {boolean} [options.quiet=false] - No error toast (page load).
 */
async function refreshEmbeddingModels({ quiet = false } = {}) {
  const $select = $('#sm_embedding_model');
  const $manual = $('#sm_embedding_model_manual');
  const $btn = $('#sm_embedding_refresh');
  const prevModel = extension_settings[MODULE_NAME].embedding_model;
  const embeddingUrl = extension_settings[MODULE_NAME].embedding_url || 'http://localhost:11434';
  $btn.prop('disabled', true);
  try {
    const models = await fetchOllamaModels(embeddingUrl);
    // With nothing configured only an embedding model is suggested, never
    // a chat model.
    const chosen = fillModelSelect($select, models, prevModel, looksLikeEmbeddingModel);
    if (chosen !== (prevModel ?? '')) {
      extension_settings[MODULE_NAME].embedding_model = chosen;
      clearEmbeddingFailed();
      saveSettingsDebounced();
    }
    updateEmbeddingNotice();
    $select.show();
    $manual.hide();
    $btn.show();
  } catch (err) {
    if (!quiet) {
      toastr.error(`Could not reach Ollama at ${embeddingUrl}. Is it running?`, 'Smart Memory');
    }
    console.error('[SmartMemory] Embedding model fetch failed:', err);
    $select.hide();
    $manual.val(prevModel ?? '').show();
    $btn.hide();
  } finally {
    $btn.prop('disabled', false);
  }
}

/**
 * Binds where the memory model comes from: the source and its own settings
 * (Ollama, an OpenAI compatible server, a connection profile), the generation
 * budget, thinking and the hardware profile.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindModelSource(s) {
  /**
   * Shows or hides the per-source settings sections based on the current source.
   * @param {string} source
   */
  function updateSourceSections(source) {
    $('#sm_ollama_settings').toggle(source === memory_sources.ollama);
    $('#sm_openai_compat_settings').toggle(source === memory_sources.openai_compatible);
    $('#sm_connection_profile_settings').toggle(source === memory_sources.connection_profile);
  }

  /**
   * Populates the connection profile picker with all profiles saved in the connection manager.
   * Shows a placeholder if the connection manager has no profiles or is unavailable.
   */
  function populateConnectionProfilePicker() {
    const $select = $('#sm_connection_profile_id');
    $select.empty();
    const profiles = extension_settings?.connectionManager?.profiles ?? [];
    // Filter by mode (cc = Chat Completion, tc = Text Completion). This covers all
    // sub-types including ollama, koboldcpp, etc. - profile.api holds the sub-type
    // string, not the top-level mode, so filtering by api would exclude most profiles.
    const compatible = profiles.filter((p) => p.mode === 'cc' || p.mode === 'tc');
    if (compatible.length === 0) {
      $select.append('<option value="">- no compatible profiles found -</option>');
      return;
    }
    compatible
      .slice()
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
      .forEach((p) => {
        $select.append($('<option>', { value: p.id, text: p.name ?? p.id }));
      });
    // Restore previously saved selection, or auto-save the first option so the
    // setting is never null when profiles are available (the browser auto-selects
    // the first option but does not fire a change event, so we save it explicitly).
    const saved = extension_settings[MODULE_NAME].connection_profile_id;
    if (saved && compatible.some((p) => p.id === saved)) {
      $select.val(saved);
    } else {
      const firstId = compatible[0].id;
      $select.val(firstId);
      extension_settings[MODULE_NAME].connection_profile_id = firstId;
      saveSettingsDebounced();
    }
  }

  const currentSource = s.source ?? memory_sources.main;
  $('#sm_source')
    .val(currentSource)
    .on('change', function () {
      const source = $(this).val();
      extension_settings[MODULE_NAME].source = source;
      saveSettingsDebounced();
      updateSourceSections(source);
      if (source === memory_sources.ollama && !extension_settings[MODULE_NAME].ollama_model) {
        refreshOllamaModels();
      }
      // Re-evaluate the auto-detected hardware profile when the source
      // changes: its label, and the rows only one of the profiles shows.
      updateProfileLabel();
      syncProfileGating();
    });

  updateSourceSections(currentSource);

  // Connection profile picker
  populateConnectionProfilePicker();
  $('#sm_connection_profile_id').on('change', function () {
    extension_settings[MODULE_NAME].connection_profile_id = $(this).val() || null;
    saveSettingsDebounced();
  });

  // Ollama URL field
  $('#sm_ollama_url')
    .val(s.ollama_url ?? 'http://localhost:11434')
    .on('change', function () {
      extension_settings[MODULE_NAME].ollama_url = $(this).val().trim();
      saveSettingsDebounced();
      // Refresh models when the URL changes so the list reflects the new instance.
      refreshOllamaModels();
    });

  // Ollama model dropdown - saves on selection change.
  $('#sm_ollama_model').on('change', function () {
    extension_settings[MODULE_NAME].ollama_model = $(this).val();
    saveSettingsDebounced();
  });

  // Manual text fallback - saves on blur/change so a typed name persists
  // across reloads even when Ollama is not reachable from this browser.
  $('#sm_ollama_model_manual').on('change', function () {
    extension_settings[MODULE_NAME].ollama_model = $(this).val().trim();
    saveSettingsDebounced();
  });

  // When the memory model may think. Read by generate.js on every call.
  $('#sm_memory_thinking')
    .val(s.memory_thinking ?? thinking_modes.off)
    .on('change', function () {
      extension_settings[MODULE_NAME].memory_thinking = $(this).val();
      saveSettingsDebounced();
    });

  // Populate Ollama model list on load if Ollama is already selected.
  if (currentSource === memory_sources.ollama) {
    refreshOllamaModels({ quiet: true });
  }

  // Ollama refresh button
  $('#sm_ollama_refresh').on('click', () => refreshOllamaModels());

  // OpenAI Compatible fields
  $('#sm_openai_compat_url')
    .val(s.openai_compat_url ?? '')
    .on('change', function () {
      extension_settings[MODULE_NAME].openai_compat_url = $(this).val().trim();
      saveSettingsDebounced();
    });

  $('#sm_openai_compat_key')
    .val(s.openai_compat_key ?? '')
    .on('change', function () {
      extension_settings[MODULE_NAME].openai_compat_key = $(this).val();
      saveSettingsDebounced();
    });

  bindText('sm_openai_compat_model', 'openai_compat_model', { trim: true });
  bindCheckbox('sm_openai_compat_no_thinking', 'openai_compat_no_thinking');

  // Generation budget slider + unlimited checkbox
  const genBudget = s.generation_budget ?? 8192;
  const isUnlimited = genBudget === -1;
  $('#sm_generation_budget')
    .val(isUnlimited ? 8192 : genBudget)
    .prop('disabled', isUnlimited)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      $('#sm_generation_budget_value').text(val.toLocaleString() + ' tokens');
      extension_settings[MODULE_NAME].generation_budget = val;
      saveSettingsDebounced();
    });
  $('#sm_generation_budget_unlimited')
    .prop('checked', isUnlimited)
    .on('change', function () {
      const unlimited = $(this).is(':checked');
      $('#sm_generation_budget').prop('disabled', unlimited);
      const val = unlimited ? -1 : parseInt($('#sm_generation_budget').val(), 10);
      $('#sm_generation_budget_value').text(
        unlimited ? 'Unlimited' : val.toLocaleString() + ' tokens',
      );
      extension_settings[MODULE_NAME].generation_budget = val;
      saveSettingsDebounced();
    });
  $('#sm_generation_budget_value').text(
    isUnlimited ? 'Unlimited' : genBudget.toLocaleString() + ' tokens',
  );

  // Hardware profile override
  const PROFILE_LABELS = {
    a: 'Profile A: local / low-VRAM - minimal model calls, heuristic-only signals.',
    b: 'Profile B: hosted / high-performance - richer extraction, all retrieval signals active.',
  };

  /** Updates the descriptive label below the hardware profile select. */
  function updateProfileLabel() {
    const active = getHardwareProfile();
    $('#sm_hardware_profile_label').text(PROFILE_LABELS[active] ?? '');
  }

  /**
   * Dims and disables settings that only apply to Profile B when Profile A is
   * active, so users are not confused by controls that silently do nothing.
   */
  function syncProfileGating() {
    const isB = getHardwareProfile() === 'b';
    $('#smart_memory_settings .sm-profile-b-only').each(function () {
      $(this).toggleClass('sm-gated', !isB);
      $(this).find('input, select, button').prop('disabled', !isB);
    });
  }

  $('#sm_hardware_profile')
    .val(s.hardware_profile ?? 'auto')
    .on('change', function () {
      extension_settings[MODULE_NAME].hardware_profile = $(this).val();
      saveSettingsDebounced();
      updateProfileLabel();
      syncProfileGating();
    });

  updateProfileLabel();
  syncProfileGating();
}

/**
 * Binds the embeddings section: on/off, source, server, model, the similarity
 * thresholds and the test button.
 * @param {object} s - The extension's settings, for the values the controls start with.
 */
export function bindEmbeddings(s) {
  /**
   * Shows or hides source-specific UI elements based on the current embedding_source setting.
   * Ollama shows the model dropdown + refresh button + keep-in-memory.
   * OpenAI Compatible shows a plain model text field and hides Ollama-only controls.
   */
  function applyEmbeddingSourceUI() {
    const src = extension_settings[MODULE_NAME].embedding_source ?? 'ollama';
    const isOllama = src === 'ollama';
    $('#sm_embedding_model_ollama_row').toggle(isOllama);
    $('#sm_embedding_model_openai_row').toggle(!isOllama);
    $('#sm_embedding_api_key_row').toggle(!isOllama);
    $('#sm_embedding_keep_row').toggle(isOllama);
    $('#sm_embedding_install_hint_ollama').toggle(isOllama);
    $('#sm_embedding_install_hint_openai').toggle(!isOllama);
    if (!isOllama) {
      // Sync the OpenAI model text field with the stored setting.
      $('#sm_embedding_model_openai').val(extension_settings[MODULE_NAME].embedding_model ?? '');
      // Show whether a key is stored - never populate the field with the actual value.
      $('#sm_embedding_api_key')
        .val('')
        .attr('placeholder', hasEmbeddingApiKey() ? '(key stored)' : 'sk-...');
    }
  }

  $('#sm_embedding_enabled')
    .prop('checked', s.embedding_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].embedding_enabled = $(this).prop('checked');
      $('#sm_embedding_config').toggle(extension_settings[MODULE_NAME].embedding_enabled);
      // Reset failure flag so the next attempt gets a clean slate.
      clearEmbeddingFailed();
      $('#sm_embedding_test_result').text('');
      updateEmbeddingNotice();
      saveSettingsDebounced();
    });
  $('#sm_embedding_config').toggle(s.embedding_enabled);

  $('#sm_embedding_source')
    .val(s.embedding_source ?? 'ollama')
    .on('change', function () {
      extension_settings[MODULE_NAME].embedding_source = $(this).val();
      clearEmbeddingFailed();
      $('#sm_embedding_test_result').text('');
      applyEmbeddingSourceUI();
      saveSettingsDebounced();
      if (extension_settings[MODULE_NAME].embedding_source === 'ollama') {
        refreshEmbeddingModels();
      }
    });

  $('#sm_embedding_url')
    .val(s.embedding_url ?? '')
    .on('change', function () {
      extension_settings[MODULE_NAME].embedding_url = $(this).val().trim();
      clearEmbeddingFailed();
      $('#sm_embedding_test_result').text('');
      updateEmbeddingNotice();
      saveSettingsDebounced();
      if ((extension_settings[MODULE_NAME].embedding_source ?? 'ollama') === 'ollama') {
        refreshEmbeddingModels();
      }
    });

  // Embedding model dropdown - saves on selection change.
  $('#sm_embedding_model').on('change', function () {
    extension_settings[MODULE_NAME].embedding_model = $(this).val();
    clearEmbeddingFailed();
    $('#sm_embedding_test_result').text('');
    updateEmbeddingNotice();
    saveSettingsDebounced();
  });

  // Manual text fallback - shown when Ollama is not reachable from the browser.
  $('#sm_embedding_model_manual').on('input', function () {
    extension_settings[MODULE_NAME].embedding_model = $(this).val().trim();
    clearEmbeddingFailed();
    $('#sm_embedding_test_result').text('');
    updateEmbeddingNotice();
    saveSettingsDebounced();
  });

  // OpenAI Compatible model text field.
  $('#sm_embedding_model_openai').on('input', function () {
    extension_settings[MODULE_NAME].embedding_model = $(this).val().trim();
    clearEmbeddingFailed();
    $('#sm_embedding_test_result').text('');
    updateEmbeddingNotice();
    saveSettingsDebounced();
  });

  // OpenAI Compatible embedding API key field - stored in extension_settings.
  $('#sm_embedding_api_key').on('change', function () {
    const value = $(this).val().trim();
    saveEmbeddingApiKey(value);
    $(this)
      .val('')
      .attr('placeholder', hasEmbeddingApiKey() ? '(key stored)' : 'sk-...');
    clearEmbeddingFailed();
    $('#sm_embedding_test_result').text('');
  });

  applyEmbeddingSourceUI();

  // Refresh button and auto-load on settings open (Ollama only).
  $('#sm_embedding_refresh').on('click', () => refreshEmbeddingModels());
  if (s.embedding_enabled && (s.embedding_source ?? 'ollama') === 'ollama') {
    refreshEmbeddingModels({ quiet: true });
  }

  // Set once by a settings migration when the embedding model looks like a
  // chat model that an earlier version selected by itself.
  if (s.embedding_model_suspect) {
    delete s.embedding_model_suspect;
    saveSettingsDebounced();
    toastr.warning(
      `The embedding model is set to "${s.embedding_model}", which looks like a chat model. Earlier versions could select one by mistake, and that makes every memory pass slower. Check Embeddings in the Smart Memory settings; the usual choice is nomic-embed-text.`,
      'Smart Memory',
      { timeOut: 0, extendedTimeOut: 0, closeButton: true },
    );
  }

  bindCheckbox('sm_embedding_keep', 'embedding_keep');

  $('#sm_embedding_test').on('click', async function () {
    const $btn = $(this);
    const $result = $('#sm_embedding_test_result');
    $btn.prop('disabled', true);
    $result.text('Testing...');
    try {
      // Fresh: a vector cached by an earlier test would report "Connected"
      // with the server stopped or the model renamed. Quiet: the reason is
      // printed here, a toast would say it twice.
      const map = await getEmbeddingBatch(['smart memory test'], { fresh: true, quiet: true });
      const vector = map.values().next().value;
      const $line = $('<span>');
      if (vector) {
        $line.css('color', 'var(--green, #5a8)').text(`Connected (${vector.length} dimensions)`);
        // A later failure is announced again.
        clearEmbeddingFailed();
      } else {
        // .text(): the reason can quote the server's answer.
        $line
          .css('color', 'var(--warning, #ca6)')
          .text(getEmbeddingFailure() ?? 'No answer. Embeddings are switched off.');
      }
      $result.empty().append($line);
    } catch (err) {
      $result.text(`The test itself failed: ${err.message}`);
    } finally {
      // Shown while embeddings fail, hidden again once a test succeeds.
      updateEmbeddingNotice();
      $btn.prop('disabled', false);
    }
  });

  // "Set up embeddings" link in the notice scrolls to the dedup section.
  $('#sm_embedding_notice_link').on('click', function (e) {
    e.preventDefault();
    const $dedup = $('#sm_embedding_enabled').closest('details');
    if ($dedup.length) {
      $dedup.prop('open', true);
      $dedup[0].scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  updateEmbeddingNotice();
}
