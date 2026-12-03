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
 * The extension's settings as data: every key with its default value, and
 * what happens to stored settings when the extension starts. No UI code, so
 * anything can import it, tests included, without loading the panel.
 *
 * defaultSettings  - canonical default values for all extension_settings keys
 * loadSettings     - runs the settings migrations that are due, then fills missing keys with defaults
 */

import {
  extension_prompt_types,
  extension_prompt_roles,
  saveSettingsDebounced,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { MODULE_NAME } from './constants.js';
import { memory_sources, looksLikeEmbeddingModel } from './generate.js';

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
  // Experimental, opt-in: memory requests to the OpenAI Compatible source also
  // carry the fields that such servers use to switch thinking off. See
  // NO_THINKING_FIELDS in generate.js.
  openai_compat_no_thinking: false,

  // ST connection profile source: ID of the saved profile to use for extraction
  connection_profile_id: null,

  // Maximum tokens the Memory LLM may generate per extraction call.
  // 8192 covers any thinking model comfortably. -1 means unlimited (Ollama only).
  generation_budget: 8192,

  // When a reasoning model may think during memory work (Ollama source only).
  // 'off'  - no memory call thinks. The default: thinking is most of the time
  //          a memory call takes on local hardware and did not improve results
  //          in the measurements (4.5 to 14 times the wait on Gemma 4).
  // 'auto' - extraction, summaries and profiles think; quick yes/no and
  //          keyword calls still answer directly
  // 'on'   - thinking is left to the model on every call
  memory_thinking: 'off',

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

  // Per-character memory storage, shared by all chats with that character
  // (read and written through character-store.js)
  characters: {},

  // Names of characters that keep their memories separate in every chat
  // instead: their data sits in each chat's own metadata (character-store.js).
  per_chat_characters: [],
};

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
