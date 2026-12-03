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
 * Settings management: default values, settings migration, and UI binding.
 *
 * defaultSettings  - canonical default values for all extension_settings keys
 * loadSettings     - runs the settings migrations that are due, then fills missing keys with defaults
 * bindSettingsUI   - wires all settings panel controls; takes a ctrl object
 *                    with the few index.js functions it needs, so this module
 *                    never imports from index.js. Shared flags come from
 *                    pipeline-state.js
 */

import {
  extension_prompt_types,
  extension_prompt_roles,
  setExtensionPrompt,
  saveSettingsDebounced,
  stopGeneration,
} from '../../../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { getContext, extension_settings } from '../../../extensions.js';
import {
  MODULE_NAME,
  META_KEY,
  PROMPT_KEY_PROFILES,
  PROMPT_KEY_CANON,
  SCENE_FALLBACK_MESSAGES,
  generateMemoryId,
} from './constants.js';
import {
  memory_sources,
  thinking_modes,
  fetchOllamaModels,
  findInstalledModel,
  looksLikeEmbeddingModel,
  abortCurrentMemoryGeneration,
} from './generate.js';
import { parseDescriptorList } from './parsers.js';
import { runCompaction, injectSummary, loadAndInjectSummary } from './compaction.js';
import {
  extractAndStoreMemories,
  injectMemories,
  loadCharacterMemories,
  clearCharacterMemories,
  clearRelationshipHistory,
  loadRelationshipHistory,
  saveRelationshipHistory,
  injectRelationshipHistory,
  isReadOnly,
} from './longterm.js';
import {
  clearEpistemicKnowledge,
  injectEpistemicKnowledge,
  loadEpistemicKnowledge,
  saveEpistemicKnowledge,
} from './epistemic.js';
import { generateRecap, displayRecap } from './recap.js';
import { extractSessionMemories, injectSessionMemories, clearSessionMemories } from './session.js';
import { startReadOnly, endReadOnly } from './read-only.js';
import {
  summarizeScene,
  injectSceneHistory,
  loadSceneHistory,
  saveSceneHistory,
  clearSceneHistory,
  getOpenSceneMessages,
  setSceneStart,
} from './scenes.js';
import {
  extractArcs,
  injectArcs,
  clearArcs,
  clearArcSummaries,
  loadArcSummaries,
  syncResolvedArcsToGroup,
} from './arcs.js';
import { runModelTest } from './model-test.js';

/** Set to true while a model test is running to allow cancellation. */
let modelTestRunning = false;
import { checkContinuity, generateRepair, injectRepair, clearRepair } from './continuity.js';
import {
  getHardwareProfile,
  getEmbeddingBatch,
  clearEmbeddingFailed,
  saveEmbeddingApiKey,
  hasEmbeddingApiKey,
} from './embeddings.js';
import { clearCanon, generateCanon, injectCanon, saveCanon } from './canon.js';
import { clearSessionEntityRegistry } from './graph-migration.js';
import { clearStateLedger, injectStateLedger } from './state-ledger.js';
import { generateProfiles, injectProfiles, clearProfiles, loadProfiles } from './profiles.js';
import { clearUnifiedSlot, injectUnified, maybeInjectUnified } from './unified-inject.js';
import {
  state,
  chatSwitchGuard,
  getSelectedCharacterName,
  getChatCharacters,
} from './pipeline-state.js';
import { isMemorizeRunning, cancelMemorizeChat, runMemorizeChat } from './memorize.js';
import {
  TUNABLE_TIERS,
  totalBudgetFromSettings,
  applyTotalBudget,
  reinjectAfterBudgetChange,
  autoTuneBudgets,
} from './budgets.js';
import { getStableExtractionWindowWithFallback } from './pipeline.js';
import { showMemoryGraph } from './graph.js';
import {
  setStatusMessage,
  updateLongTermUI,
  updateRelationshipHistoryUI,
  updateEpistemicUI,
  updateSessionUI,
  updateScenesUI,
  updateArcsUI,
  updateShortTermUI,
  updateCanonUI,
  updateProfilesUI,
  updateReadOnlyUI,
  updateEntityPanel,
  updateTokenDisplay,
  updateEmbeddingNotice,
  showContinuityResult,
  showQueuedRepair,
} from './ui.js';

// ---- Default settings ---------------------------------------------------

export const defaultSettings = {
  enabled: true,
  settings_mode: 'simple',
  extraction_frequency: 'medium',

  // LLM source for all memory operations (extraction, summarization, recap)
  source: memory_sources.main,

  // Ollama direct source settings
  ollama_url: 'http://localhost:11434',
  ollama_model: '',

  // OpenAI Compatible source settings
  openai_compat_url: '',
  openai_compat_key: '',
  openai_compat_model: '',

  // ST connection profile source: ID of the saved profile to use for extraction
  connection_profile_id: null,

  // Maximum tokens the Memory LLM may generate per extraction call.
  // 8192 covers any thinking model comfortably. -1 means unlimited (Ollama only).
  generation_budget: 8192,

  // When a reasoning model may think during memory work (Ollama source only).
  // 'auto' - quick yes/no and keyword calls skip thinking, extraction keeps it
  // 'off'  - no memory call thinks
  // 'on'   - thinking is left to the model
  memory_thinking: 'auto',

  // Minimum number of AI messages between long-term and session injection refreshes.
  // 1 = refresh on every extraction pass (default / current behaviour).
  // Higher values keep the injected block stable for longer, preserving prompt cache
  // hits on cloud APIs. Chat history covers the gap for recent events.
  injection_refresh_period: 1,

  // OpenAI Compatible embedding API key
  embedding_api_key: '',

  // Short-term (compaction)
  compaction_enabled: true,
  compaction_threshold: 80,
  compaction_keep_recent: 10,
  compaction_response_length: 2000,
  compaction_position: extension_prompt_types.IN_PROMPT,
  compaction_depth: 0,
  compaction_role: extension_prompt_roles.SYSTEM,
  compaction_template: 'Story so far:\n{{summary}}',

  // Consolidation (shared across tiers)
  consolidation_enabled: true,
  longterm_consolidation_threshold_fact: 4,
  longterm_consolidation_threshold_relationship: 3,
  longterm_consolidation_threshold_preference: 3,
  longterm_consolidation_threshold_event: 4,
  session_consolidation_threshold_scene: 3,
  session_consolidation_threshold_revelation: 3,
  session_consolidation_threshold_development: 3,
  session_consolidation_threshold_detail: 3,

  // Long-term
  longterm_enabled: true,
  longterm_extract_every: 3,
  longterm_max_memories: 25,
  longterm_response_length: 600,
  longterm_inject_budget: 500,
  longterm_position: extension_prompt_types.IN_PROMPT,
  longterm_depth: 2,
  longterm_role: extension_prompt_roles.SYSTEM,
  longterm_triggered_depth: 4,
  longterm_triggers_enabled: false,
  longterm_template: 'Memories from previous conversations:\n{{memories}}',

  // Relationship history
  relationships_enabled: true,
  relationships_inject_budget: 250,
  relationships_position: extension_prompt_types.IN_CHAT,
  relationships_depth: 5,
  relationships_role: extension_prompt_roles.SYSTEM,
  relationships_template: 'Relationship history:\n{{relationships}}',

  // Session memory
  session_enabled: true,
  session_extract_every: 3,
  session_max_memories: 30,
  session_response_length: 500,
  session_inject_budget: 400,
  session_position: extension_prompt_types.IN_CHAT,
  session_depth: 3,
  session_role: extension_prompt_roles.SYSTEM,
  session_template: 'Details from this session:\n{{session}}',

  // Scene detection
  scene_enabled: true,
  scene_ai_detect: false,
  scene_max_history: 5,
  scene_min_messages: 3,
  scene_summary_length: 200,
  scene_inject_budget: 300,
  scene_position: extension_prompt_types.IN_CHAT,
  scene_depth: 6,
  scene_role: extension_prompt_roles.SYSTEM,

  // Story arcs
  arcs_enabled: true,
  arcs_max: 10,
  arcs_response_length: 400,
  arcs_inject_budget: 700,
  arcs_position: extension_prompt_types.IN_CHAT,
  arcs_depth: 2,
  arcs_role: extension_prompt_roles.SYSTEM,
  arc_summary_response_length: 300,
  canon_response_length: 600,
  canon_enabled: true,
  canon_inject_budget: 800,
  canon_position: extension_prompt_types.IN_PROMPT,
  canon_depth: 0,
  canon_role: extension_prompt_roles.SYSTEM,
  canon_template: 'Character history:\n{{canon}}',

  // Away recap
  recap_enabled: true,
  recap_threshold_hours: 4,
  recap_response_length: 300,

  // Continuity
  continuity_response_length: 300,
  continuity_auto_check: true,
  continuity_auto_repair: false,

  // Semantic embedding deduplication
  embedding_enabled: true,
  embedding_source: 'ollama',
  embedding_url: '',
  embedding_model: 'nomic-embed-text',
  embedding_keep: false,

  // Character/world profiles
  profiles_enabled: true,
  profiles_stale_threshold_minutes: 30,
  // 0 = regenerate only on extraction passes; positive = also regenerate every N
  // messages even if extraction did not run (Profile B only - too expensive on local).
  profiles_regen_every: 0,
  profiles_response_length: 600,
  profiles_inject_budget: 400,
  profiles_position: extension_prompt_types.IN_PROMPT,
  profiles_depth: 1,
  profiles_role: extension_prompt_roles.SYSTEM,
  profiles_template: '{{profiles}}',

  // Perspectives & Secrets (epistemic tracking)
  epistemic_enabled: true,
  epistemic_inject_unaware: true,
  epistemic_secondhand_framing: true,
  epistemic_response_length: 400,
  epistemic_inject_budget: 200,
  epistemic_depth: 1,
  epistemic_position: extension_prompt_types.IN_CHAT,
  epistemic_role: extension_prompt_roles.SYSTEM,

  // State Ledger (structured entity state cards)
  state_ledger_enabled: false,
  state_ledger_inject_budget: 200,
  state_ledger_depth: 1,
  state_ledger_position: extension_prompt_types.IN_CHAT,
  state_ledger_role: extension_prompt_roles.SYSTEM,

  // Hardware profile - 'auto' | 'a' | 'b'
  // 'auto': detect from memory source (ollama/webllm -> A, main/openai_compat -> B)
  // 'a': force Profile A (local/low-VRAM behaviour)
  // 'b': force Profile B (hosted/high-performance behaviour)
  hardware_profile: 'auto',

  // Automatically reallocate the per-tier token budget after each extraction pass,
  // based on actual observed demand. Tiers with unused headroom give it to tiers
  // that are trimming content. The configured total budget is treated as a hard cap.
  // Off by default so manually tuned advanced budgets are not overwritten.
  auto_tune_budgets: false,

  // Show a non-blocking activity indicator while background extraction is running.
  // Gives users a visible signal that Smart Memory is working so they know not
  // to send a new message until it finishes.
  show_activity_indicator: true,

  // Verbose logging - when false, operational extraction/migration logs are
  // suppressed. Errors (console.error) are always shown regardless of this flag.
  verbose_logging: false,

  // Experimental: merge all tier content into a single IN_PROMPT block instead
  // of injecting each tier into its own named slot at different depths/positions.
  unified_injection: false,
  unified_position: 2, // extension_prompt_types.BEFORE_PROMPT (Before Main Prompt)
  unified_depth: 0,
  unified_role: 0, // extension_prompt_roles.SYSTEM

  // Force macro injection mode for all tiers regardless of character card content.
  // Use this when macros are placed in instruct templates (which cannot be auto-detected
  // from character card fields). Auto-detection handles the common case of macros placed
  // in the system prompt or other card fields without needing this toggle.
  macros_enabled: false,

  // Per-character memory storage (populated at runtime by longterm.js)
  characters: {},
};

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

// ---- Settings loading and migration -------------------------------------

// One function per settings version, oldest first. Entry N takes stored
// settings from version N to N + 1 and runs once: loadSettings records the
// version reached in `settings_version`. A step sees the settings as they
// were stored, before missing keys are filled with defaults, so it can tell
// "never set" from "set to the default". Never remove or reorder a step;
// add new ones at the end.
const SETTINGS_MIGRATIONS = [
  // 0 -> 1: the fixes that used to be applied on every load, before settings
  // had a version. Each compares against an old default, so running them
  // forever meant a user could never choose that value again.
  (s) => {
    // Old bracket-wrapped template defaults become plain text. Bracket
    // notation in injections bleeds into RP output - the model mimics it.
    const templates = {
      compaction_template: {
        from: '[Story so far:\n{{summary}}]',
        to: 'Story so far:\n{{summary}}',
      },
      longterm_template: {
        from: '[Memories from previous conversations:\n{{memories}}]',
        to: 'Memories from previous conversations:\n{{memories}}',
      },
      session_template: {
        from: '[Details from this session:\n{{session}}]',
        to: 'Details from this session:\n{{session}}',
      },
    };
    for (const [key, { from, to }] of Object.entries(templates)) {
      if (s[key] === from) s[key] = to;
    }

    // 1500 tokens was too tight for a 9-section summary, causing truncated output.
    if (s.compaction_response_length === 1500) s.compaction_response_length = 2000;

    // 400 was too tight once the adaptive budget applies a 0.8x multiplier
    // during intimate scenes, dropping the oldest arc from injection. 200 is
    // the pre-1.3.0 default.
    if (s.arcs_inject_budget === 200 || s.arcs_inject_budget === 400) s.arcs_inject_budget = 700;

    // longterm_consolidate -> consolidation_enabled (now controls both tiers).
    // If a user had explicitly disabled long-term consolidation, carry that
    // intent forward.
    if (Object.hasOwn(s, 'longterm_consolidate') && !Object.hasOwn(s, 'consolidation_enabled')) {
      s.consolidation_enabled = s.longterm_consolidate;
    }
  },

  // 1 -> 2: earlier versions replaced the configured Ollama embedding model
  // with the first model in Ollama's list whenever the configured name was
  // not found there, and the default "nomic-embed-text" never was: Ollama
  // lists it as "nomic-embed-text:latest". That put a chat model in the
  // embedding setting of anyone who had not picked a model by hand. Which
  // model they meant cannot be known, so the setting is left alone and only
  // marked. The panel points it out once (see the embedding section of
  // bindSettingsUI).
  (s) => {
    const usesOllama = (s.embedding_source ?? 'ollama') === 'ollama';
    if (
      usesOllama &&
      s.embedding_enabled !== false &&
      s.embedding_model &&
      !looksLikeEmbeddingModel(s.embedding_model)
    ) {
      s.embedding_model_suspect = true;
    }
  },
];

/**
 * Prepares the stored settings for use: brings settings saved by an older
 * version up to date, then fills every key that is missing with its default.
 * Called once at startup.
 */
export function loadSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = {};
  }
  const s = extension_settings[MODULE_NAME];

  // Settings from before versioning have no version and get every step.
  const storedVersion = Number.isInteger(s.settings_version) ? s.settings_version : 0;
  for (let version = storedVersion; version < SETTINGS_MIGRATIONS.length; version++) {
    SETTINGS_MIGRATIONS[version](s);
  }

  // A default that is an object is copied. Handing out the default itself
  // would make the stored settings and defaultSettings one and the same
  // object, and every character saved on a first run would end up in the
  // defaults.
  for (const [key, value] of Object.entries(defaultSettings)) {
    if (s[key] === undefined) s[key] = structuredClone(value);
  }

  if (s.settings_version !== SETTINGS_MIGRATIONS.length) {
    s.settings_version = SETTINGS_MIGRATIONS.length;
    saveSettingsDebounced();
  }
}

// ---- Settings UI binding ------------------------------------------------

/**
 * Shows a toastr error notification for a failed Smart Memory operation.
 * Used by all manual button handlers so failures are visible to the user.
 * @param {string} operation - Short label for what failed (e.g. "Summary generation").
 * @param {Error} err - The caught error.
 */
function showError(operation, err) {
  console.error(`[SmartMemory] ${operation} failed:`, err);
  toastr.error(`${operation} failed. Check the browser console for details.`, 'Smart Memory', {
    timeOut: 6000,
    positionClass: 'toast-bottom-right',
  });
}

/**
 * Runs the job behind a panel button that asks the model for something.
 *
 * The button is disabled until the job ends. The job is handed `left`, a
 * check that turns true once another chat has been opened. The model can
 * take minutes, and whatever a job stores, injects or shows afterwards lands
 * in the chat that is open by then: a job passes `left` to the tier function
 * as its abort check where the function takes one, and returns right after
 * an await when `left()` is true. An error from a job whose chat was left is
 * logged and not shown.
 *
 * @param {HTMLElement} button - The clicked button.
 * @param {string} title - What the job is, for the error message.
 * @param {string} status - Status line while the job runs.
 * @param {function(function(): boolean): Promise<void>} job - Receives `left`.
 * @param {'extractionRunning'|'compactionRunning'|'continuityCheckRunning'|null} [flag] -
 *   A running flag of pipeline-state.js to hold while the job runs, which
 *   keeps the automatic pipeline from doing the same work at the same time.
 * @returns {Promise<void>}
 */
async function panelJob(button, title, status, job, flag = null) {
  const left = chatSwitchGuard();
  const $button = $(button).prop('disabled', true);
  if (flag) state[flag] = true;
  setStatusMessage(status);
  try {
    await job(left);
  } catch (err) {
    if (left()) {
      console.error(`[SmartMemory] ${title} failed after its chat was closed:`, err);
    } else {
      showError(title, err);
      setStatusMessage('');
    }
  } finally {
    $button.prop('disabled', false);
    // After a chat change the flag was reset for the chat that is open now,
    // where another job may be holding it.
    if (flag && !left.flagsReset()) state[flag] = false;
  }
}

/**
 * Binds all settings panel controls to their corresponding settings values.
 * Each control reads from extension_settings[MODULE_NAME] on mount and writes
 * back on change, calling saveSettingsDebounced() to persist.
 *
 * @param {Object} ctrl - Callbacks from index.js: clearAllInjections, onChatChanged.
 */
export function bindSettingsUI(ctrl) {
  const s = extension_settings[MODULE_NAME];

  /**
   * Returns true and shows a warning toast if Memorize Chat, a memory pass
   * or a summary update is currently running. Use this to block manual
   * extract/clear buttons that would conflict with an in-progress job.
   * @returns {boolean}
   */
  function isCatchUpRunning() {
    // isMemorizeRunning also covers a run whose chat was left and that is
    // still finishing its last model call.
    if (isMemorizeRunning()) {
      toastr.warning(
        'Cannot do this while Memorize Chat is running. Cancel it first.',
        'Smart Memory',
        { timeOut: 4000, positionClass: 'toast-bottom-right' },
      );
      return true;
    }
    if (state.extractionRunning || state.compactionRunning) {
      toastr.warning('A memory pass is running. Try again when it has finished.', 'Smart Memory', {
        timeOut: 4000,
        positionClass: 'toast-bottom-right',
      });
      return true;
    }
    return false;
  }

  /**
   * True, with a message, when the chat is in read-only mode. Read-only
   * promises that nothing from this chat is written to memory. The automatic
   * pass keeps to that, and so do the buttons that extract by hand.
   * @returns {boolean}
   */
  function refusedInReadOnly() {
    if (!isReadOnly()) return false;
    toastr.warning(
      'This chat is in read-only mode, so nothing is extracted from it. Switch read-only off first.',
      'Smart Memory',
      { timeOut: 5000, positionClass: 'toast-bottom-right' },
    );
    return true;
  }

  // The enable checkboxes in the section headers need no click handling: a
  // browser does not fold a <details> for a click on a control inside its
  // <summary>. (A handler that stopped the click used to sit here. It ran at
  // document level, after the fact, and did nothing.)

  // ---- Master toggle --------------------------------------------------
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

  // ---- Settings mode toggle -------------------------------------------
  $('#sm_settings_mode_advanced')
    .prop('checked', s.settings_mode === 'advanced')
    .on('change', function () {
      const mode = $(this).prop('checked') ? 'advanced' : 'simple';
      extension_settings[MODULE_NAME].settings_mode = mode;
      saveSettingsDebounced();
      applySettingsMode(mode);
      applyInjectionOverrideUI();
    });

  // ---- Simplified total budget slider ---------------------------------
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

  // ---- Group chat character selector ----------------------------------
  $('#sm_group_char_select').on('change', async function () {
    const selection = $(this).val() || null;
    state.selectedGroupCharacter = selection;
    updateLongTermUI(state.selectedGroupCharacter);
    updateRelationshipHistoryUI(state.selectedGroupCharacter);
    updateEpistemicUI(state.selectedGroupCharacter);
    updateSessionUI();
    updateReadOnlyUI(isReadOnly());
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

  // ---- LLM source -----------------------------------------------------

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
    .val(s.memory_thinking ?? thinking_modes.auto)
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

  $('#sm_openai_compat_model')
    .val(s.openai_compat_model ?? '')
    .on('input', function () {
      extension_settings[MODULE_NAME].openai_compat_model = $(this).val().trim();
      saveSettingsDebounced();
    });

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

  // ---- Model test button --------------------------------------------------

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

  // ---- Short-term (compaction) ----------------------------------------
  $('#sm_compaction_enabled')
    .prop('checked', s.compaction_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].compaction_enabled = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_compaction_threshold')
    .val(s.compaction_threshold)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].compaction_threshold = val;
      $('#sm_compaction_threshold_value').text(val + '%');
      saveSettingsDebounced();
    });
  $('#sm_compaction_threshold_value').text(s.compaction_threshold + '%');

  $('#sm_compaction_response_length')
    .val(s.compaction_response_length)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].compaction_response_length = val;
      $('#sm_compaction_response_length_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_compaction_response_length_value').text(s.compaction_response_length);

  $('#sm_compaction_template')
    .val(s.compaction_template)
    .on('input', function () {
      extension_settings[MODULE_NAME].compaction_template = $(this).val();
      saveSettingsDebounced();
    });

  $(`input[name="sm_compaction_position"][value="${s.compaction_position}"]`).prop('checked', true);
  $('input[name="sm_compaction_position"]').on('change', function () {
    extension_settings[MODULE_NAME].compaction_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_compaction_depth')
    .val(s.compaction_depth)
    .on('input', function () {
      extension_settings[MODULE_NAME].compaction_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_compaction_role')
    .val(s.compaction_role)
    .on('change', function () {
      extension_settings[MODULE_NAME].compaction_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  // ---- Canon ----------------------------------------------------------

  $('#sm_canon_enabled')
    .prop('checked', s.canon_enabled ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].canon_enabled = $(this).prop('checked');
      saveSettingsDebounced();
      if (!extension_settings[MODULE_NAME].canon_enabled) {
        setExtensionPrompt(PROMPT_KEY_CANON, '', extension_prompt_types.NONE, 0);
        updateTokenDisplay();
      } else {
        injectCanon(getSelectedCharacterName());
        updateTokenDisplay();
      }
    });

  $('#sm_canon_inject_budget')
    .val(s.canon_inject_budget)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].canon_inject_budget = val;
      $('#sm_canon_inject_budget_value').text(val);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });
  $('#sm_canon_inject_budget_value').text(s.canon_inject_budget);

  $('#sm_canon_template')
    .val(s.canon_template)
    .on('input', function () {
      extension_settings[MODULE_NAME].canon_template = $(this).val();
      saveSettingsDebounced();
    });

  $(`input[name="sm_canon_position"][value="${s.canon_position}"]`).prop('checked', true);
  $('input[name="sm_canon_position"]').on('change', function () {
    extension_settings[MODULE_NAME].canon_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_canon_depth')
    .val(s.canon_depth)
    .on('input', function () {
      extension_settings[MODULE_NAME].canon_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_canon_role')
    .val(s.canon_role)
    .on('change', function () {
      extension_settings[MODULE_NAME].canon_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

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

  // ---- Consolidation --------------------------------------------------
  $('#sm_consolidate_enabled')
    .prop('checked', s.consolidation_enabled ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].consolidation_enabled = $(this).prop('checked');
      saveSettingsDebounced();
    });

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

  // ---- Long-term memory -----------------------------------------------
  $('#sm_longterm_enabled')
    .prop('checked', s.longterm_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].longterm_enabled = $(this).prop('checked');
      saveSettingsDebounced();
      injectMemories(getSelectedCharacterName()).catch(console.error);
    });

  $('#sm_longterm_extract_every')
    .val(s.longterm_extract_every)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].longterm_extract_every = val;
      $('#sm_longterm_extract_every_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_longterm_extract_every_value').text(s.longterm_extract_every);

  $('#sm_longterm_max_memories')
    .val(s.longterm_max_memories)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].longterm_max_memories = val;
      $('#sm_longterm_max_memories_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_longterm_max_memories_value').text(s.longterm_max_memories);

  $('#sm_longterm_template')
    .val(s.longterm_template)
    .on('input', function () {
      extension_settings[MODULE_NAME].longterm_template = $(this).val();
      saveSettingsDebounced();
    });

  $(`input[name="sm_longterm_position"][value="${s.longterm_position}"]`).prop('checked', true);
  $('input[name="sm_longterm_position"]').on('change', function () {
    extension_settings[MODULE_NAME].longterm_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_longterm_depth')
    .val(s.longterm_depth)
    .on('input', function () {
      extension_settings[MODULE_NAME].longterm_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_longterm_role')
    .val(s.longterm_role)
    .on('change', function () {
      extension_settings[MODULE_NAME].longterm_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_longterm_triggered_depth')
    .val(s.longterm_triggered_depth ?? 4)
    .on('change', function () {
      extension_settings[MODULE_NAME].longterm_triggered_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_longterm_triggers_enabled')
    .prop('checked', s.longterm_triggers_enabled ?? false)
    .on('change', function () {
      extension_settings[MODULE_NAME].longterm_triggers_enabled = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_longterm_inject_budget_value').text(s.longterm_inject_budget ?? 500);
  $('#sm_longterm_inject_budget')
    .val(s.longterm_inject_budget ?? 500)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].longterm_inject_budget = v;
      $('#sm_longterm_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });

  // ---- Relationship history controls ------------------------------------
  $('#sm_relationships_enabled')
    .prop('checked', s.relationships_enabled ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].relationships_enabled = $(this).prop('checked');
      saveSettingsDebounced();
      const characterName = getSelectedCharacterName();
      injectRelationshipHistory(characterName);
    });

  $('#sm_relationships_inject_budget_value').text(s.relationships_inject_budget ?? 250);
  $('#sm_relationships_inject_budget')
    .val(s.relationships_inject_budget ?? 250)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].relationships_inject_budget = v;
      $('#sm_relationships_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });

  $(`input[name="sm_relationships_position"][value="${s.relationships_position ?? 1}"]`).prop(
    'checked',
    true,
  );
  $('input[name="sm_relationships_position"]').on('change', function () {
    extension_settings[MODULE_NAME].relationships_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_relationships_depth')
    .val(s.relationships_depth ?? 5)
    .on('input', function () {
      extension_settings[MODULE_NAME].relationships_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_relationships_role')
    .val(s.relationships_role ?? 0)
    .on('change', function () {
      extension_settings[MODULE_NAME].relationships_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  // ---- Relationship history panel buttons -----------------------------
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

  // ---- Perspectives & Secrets bindings -----------------------------------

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

  $('#sm_epistemic_inject_unaware')
    .prop('checked', s.epistemic_inject_unaware ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].epistemic_inject_unaware = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_epistemic_secondhand_framing')
    .prop('checked', s.epistemic_secondhand_framing ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].epistemic_secondhand_framing = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_epistemic_inject_budget_value').text(s.epistemic_inject_budget ?? 200);
  $('#sm_epistemic_inject_budget')
    .val(s.epistemic_inject_budget ?? 200)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].epistemic_inject_budget = v;
      $('#sm_epistemic_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });

  $(`input[name="sm_epistemic_position"][value="${s.epistemic_position ?? 1}"]`).prop(
    'checked',
    true,
  );
  $('input[name="sm_epistemic_position"]').on('change', function () {
    extension_settings[MODULE_NAME].epistemic_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_epistemic_depth')
    .val(s.epistemic_depth ?? 1)
    .on('input', function () {
      extension_settings[MODULE_NAME].epistemic_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_epistemic_role')
    .val(s.epistemic_role ?? 0)
    .on('change', function () {
      extension_settings[MODULE_NAME].epistemic_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  // ---- State Ledger bindings ---------------------------------------------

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

  $('#sm_state_ledger_inject_budget_value').text(s.state_ledger_inject_budget ?? 200);
  $('#sm_state_ledger_inject_budget')
    .val(s.state_ledger_inject_budget ?? 200)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].state_ledger_inject_budget = v;
      $('#sm_state_ledger_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
    });

  $(`input[name="sm_state_ledger_position"][value="${s.state_ledger_position ?? 1}"]`).prop(
    'checked',
    true,
  );
  $('input[name="sm_state_ledger_position"]').on('change', function () {
    extension_settings[MODULE_NAME].state_ledger_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_state_ledger_depth')
    .val(s.state_ledger_depth ?? 1)
    .on('input', function () {
      extension_settings[MODULE_NAME].state_ledger_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_state_ledger_role')
    .val(s.state_ledger_role ?? 0)
    .on('change', function () {
      extension_settings[MODULE_NAME].state_ledger_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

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

  // ---- Session memory -------------------------------------------------
  $('#sm_session_enabled')
    .prop('checked', s.session_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].session_enabled = $(this).prop('checked');
      saveSettingsDebounced();
      injectSessionMemories();
    });

  $('#sm_session_extract_every')
    .val(s.session_extract_every)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].session_extract_every = val;
      $('#sm_session_extract_every_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_session_extract_every_value').text(s.session_extract_every);

  $('#sm_session_max_memories')
    .val(s.session_max_memories)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].session_max_memories = val;
      $('#sm_session_max_memories_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_session_max_memories_value').text(s.session_max_memories);

  $('#sm_session_template')
    .val(s.session_template)
    .on('input', function () {
      extension_settings[MODULE_NAME].session_template = $(this).val();
      saveSettingsDebounced();
    });

  $(`input[name="sm_session_position"][value="${s.session_position}"]`).prop('checked', true);
  $('input[name="sm_session_position"]').on('change', function () {
    extension_settings[MODULE_NAME].session_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_session_depth')
    .val(s.session_depth)
    .on('input', function () {
      extension_settings[MODULE_NAME].session_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_session_role')
    .val(s.session_role)
    .on('change', function () {
      extension_settings[MODULE_NAME].session_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_session_inject_budget_value').text(s.session_inject_budget ?? 400);
  $('#sm_session_inject_budget')
    .val(s.session_inject_budget ?? 400)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].session_inject_budget = v;
      $('#sm_session_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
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

  // ---- Scene detection ------------------------------------------------
  $('#sm_scene_enabled')
    .prop('checked', s.scene_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].scene_enabled = $(this).prop('checked');
      saveSettingsDebounced();
      injectSceneHistory();
    });

  $('#sm_scene_ai_detect')
    .prop('checked', s.scene_ai_detect)
    .on('change', function () {
      extension_settings[MODULE_NAME].scene_ai_detect = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_scene_max_history')
    .val(s.scene_max_history)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].scene_max_history = val;
      $('#sm_scene_max_history_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_scene_max_history_value').text(s.scene_max_history);

  $(`input[name="sm_scene_position"][value="${s.scene_position}"]`).prop('checked', true);
  $('input[name="sm_scene_position"]').on('change', function () {
    extension_settings[MODULE_NAME].scene_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_scene_depth')
    .val(s.scene_depth)
    .on('input', function () {
      extension_settings[MODULE_NAME].scene_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_scene_role')
    .val(s.scene_role)
    .on('change', function () {
      extension_settings[MODULE_NAME].scene_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_scene_inject_budget_value').text(s.scene_inject_budget ?? 300);
  $('#sm_scene_inject_budget')
    .val(s.scene_inject_budget ?? 300)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].scene_inject_budget = v;
      $('#sm_scene_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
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

  // ---- Story arcs -----------------------------------------------------
  $('#sm_arcs_enabled')
    .prop('checked', s.arcs_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].arcs_enabled = $(this).prop('checked');
      saveSettingsDebounced();
      injectArcs();
    });

  $('#sm_arcs_max')
    .val(s.arcs_max)
    .on('input', function () {
      const val = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].arcs_max = val;
      $('#sm_arcs_max_value').text(val);
      saveSettingsDebounced();
    });
  $('#sm_arcs_max_value').text(s.arcs_max);

  $(`input[name="sm_arcs_position"][value="${s.arcs_position}"]`).prop('checked', true);
  $('input[name="sm_arcs_position"]').on('change', function () {
    extension_settings[MODULE_NAME].arcs_position = parseInt($(this).val(), 10);
    saveSettingsDebounced();
  });

  $('#sm_arcs_depth')
    .val(s.arcs_depth)
    .on('input', function () {
      extension_settings[MODULE_NAME].arcs_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_arcs_role')
    .val(s.arcs_role)
    .on('change', function () {
      extension_settings[MODULE_NAME].arcs_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
    });

  $('#sm_arcs_inject_budget_value').text(s.arcs_inject_budget ?? 700);
  $('#sm_arcs_inject_budget')
    .val(s.arcs_inject_budget ?? 700)
    .on('input', function () {
      const v = parseInt($(this).val(), 10);
      extension_settings[MODULE_NAME].arcs_inject_budget = v;
      $('#sm_arcs_inject_budget_value').text(v);
      saveSettingsDebounced();
      reinjectAfterBudgetChange(getSelectedCharacterName());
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

  // ---- Away recap -----------------------------------------------------
  $('#sm_recap_enabled')
    .prop('checked', s.recap_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].recap_enabled = $(this).prop('checked');
      saveSettingsDebounced();
    });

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

  // ---- Memorize Chat --------------------------------------------------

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

  // ---- Clear Chat Context ---------------------------------------------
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
    setStatusMessage('Chat context cleared.');
  });

  // ---- Fresh Start ----------------------------------------------------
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
    setStatusMessage('Fresh start complete.');
    toastr.success(`All memories cleared for ${nameLabel}.`, 'Smart Memory', {
      timeOut: 4000,
      positionClass: 'toast-bottom-right',
    });
  });

  // ---- Embedding deduplication ----------------------------------------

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

  $('#sm_embedding_keep')
    .prop('checked', s.embedding_keep)
    .on('change', function () {
      extension_settings[MODULE_NAME].embedding_keep = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_embedding_test').on('click', async function () {
    const $btn = $(this);
    const $result = $('#sm_embedding_test_result');
    $btn.prop('disabled', true);
    $result.text('Testing...');
    try {
      // Fresh: a vector cached by an earlier test would report "Connected"
      // with the server stopped or the model renamed.
      const map = await getEmbeddingBatch(['smart memory test'], { fresh: true });
      if (map.size > 0) {
        $result.html('<span style="color: var(--green, #5a8)">Connected</span>');
        clearEmbeddingFailed();
        updateEmbeddingNotice();
      } else {
        // getEmbeddingBatch reports an unreachable server and a wrong model
        // name the same way: with nothing.
        $result.html(
          '<span style="color: var(--warning, #ca6)">No response - check that the embedding server is running, and the URL and model name</span>',
        );
      }
    } catch {
      $result.html(
        '<span style="color: var(--warning, #ca6)">Connection failed - check the embedding server and URL</span>',
      );
    } finally {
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

  // ---- Profiles -------------------------------------------------------
  $('#sm_profiles_enabled')
    .prop('checked', s.profiles_enabled)
    .on('change', function () {
      extension_settings[MODULE_NAME].profiles_enabled = $(this).prop('checked');
      saveSettingsDebounced();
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

  $('#sm_profiles_depth')
    .val(s.profiles_depth ?? 1)
    .on('input', function () {
      extension_settings[MODULE_NAME].profiles_depth = parseInt($(this).val(), 10);
      saveSettingsDebounced();
      injectProfiles(getSelectedCharacterName());
    });

  $('#sm_profiles_role')
    .val(s.profiles_role ?? extension_prompt_roles.SYSTEM)
    .on('change', function () {
      extension_settings[MODULE_NAME].profiles_role = parseInt($(this).val(), 10);
      saveSettingsDebounced();
      injectProfiles(getSelectedCharacterName());
    });

  updateProfilesUI(loadProfiles(getSelectedCharacterName()));

  // ---- Entity graph -------------------------------------------------------
  $('#sm_open_graph_btn').on('click', () => {
    showMemoryGraph(getSelectedCharacterName());
  });

  // ---- Continuity checker ---------------------------------------------
  $('#sm_auto_check')
    .prop('checked', s.continuity_auto_check)
    .on('change', function () {
      extension_settings[MODULE_NAME].continuity_auto_check = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#sm_auto_repair')
    .prop('checked', s.continuity_auto_repair)
    .on('change', function () {
      extension_settings[MODULE_NAME].continuity_auto_repair = $(this).prop('checked');
      saveSettingsDebounced();
    });

  // ---- Notifications --------------------------------------------------
  $('#sm_show_activity_indicator')
    .prop('checked', s.show_activity_indicator ?? true)
    .on('change', function () {
      extension_settings[MODULE_NAME].show_activity_indicator = $(this).prop('checked');
      saveSettingsDebounced();
    });

  // ---- Developer / debug ----------------------------------------------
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

  // Hides per-tier injection position/depth/role blocks when either unified
  // injection or macro mode is active - those controls have no effect in either mode.
  // Budget and template blocks stay visible: they still affect content trimming and
  // formatting even when placement is handled externally.
  function applyInjectionOverrideUI() {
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

  // ---- Any setting changed: bring the prompt up to date ------------------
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
