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
 * Injection token budgets: the single total-budget slider of simple mode,
 * auto-tune, and re-injecting every tier after a budget changed.
 *
 * TUNABLE_TIERS            - the tiers auto-tune adjusts, with their setting keys and slider ids
 * totalBudgetFromSettings  - sum of all per-tier budgets
 * applyTotalBudget         - splits a total across the tiers in fixed proportions
 * reinjectAfterBudgetChange - re-injects every tier and refreshes the token bar
 * autoTuneBudgets          - moves budget from tiers with headroom to tiers that trim
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import {
  MODULE_NAME,
  PROMPT_KEY_LONG,
  PROMPT_KEY_SESSION,
  PROMPT_KEY_SCENES,
  PROMPT_KEY_ARCS,
  PROMPT_KEY_PROFILES,
  PROMPT_KEY_CANON,
  PROMPT_KEY_RELATIONSHIPS,
  PROMPT_KEY_EPISTEMIC,
  PROMPT_KEY_STATE_LEDGER,
} from './constants.js';
import { loadAndInjectSummary } from './compaction.js';
import { injectMemories, injectRelationshipHistory } from './longterm.js';
import { injectSessionMemories } from './session.js';
import { injectSceneHistory } from './scenes.js';
import { injectArcs } from './arcs.js';
import { injectCanon } from './canon.js';
import { injectProfiles } from './profiles.js';
import { injectEpistemicKnowledge } from './epistemic.js';
import { injectStateLedger } from './state-ledger.js';
import { maybeInjectUnified } from './unified-inject.js';
import { getTierHWStats, clearTierStats } from './trim-stats.js';
import { updateTokenDisplay } from './ui.js';

// Fixed proportions for the simplified total-budget slider. Each value is a
// fraction of the total that gets allocated to that tier. Must sum to 1.0.
const BUDGET_RATIOS = {
  longterm: 0.16,
  session: 0.13,
  scenes: 0.1,
  arcs: 0.13,
  canon: 0.18,
  profiles: 0.13,
  relationships: 0.08,
  epistemic: 0.06,
  state_ledger: 0.06,
};

/**
 * Returns the sum of all per-tier inject budgets from current settings.
 * Used to initialise the simplified slider from existing advanced values.
 * @param {Object} s - Settings object.
 * @returns {number}
 */
export function totalBudgetFromSettings(s) {
  return (
    (s.longterm_inject_budget ?? 500) +
    (s.session_inject_budget ?? 400) +
    (s.scene_inject_budget ?? 300) +
    (s.arcs_inject_budget ?? 700) +
    (s.canon_inject_budget ?? 800) +
    (s.profiles_inject_budget ?? 400) +
    (s.relationships_inject_budget ?? 250) +
    (s.epistemic_inject_budget ?? 200) +
    (s.state_ledger_inject_budget ?? 200)
  );
}

/**
 * Distributes a total token budget across tiers using BUDGET_RATIOS and
 * writes the results directly into the settings object. Rounds to nearest 50
 * to match the step granularity of the individual sliders.
 * @param {number} total
 * @param {Object} s - Settings object (mutated in place).
 */
export function applyTotalBudget(total, s) {
  const snap = (v) => Math.max(50, Math.round(v / 50) * 50);
  s.longterm_inject_budget = snap(total * BUDGET_RATIOS.longterm);
  s.session_inject_budget = snap(total * BUDGET_RATIOS.session);
  s.scene_inject_budget = snap(total * BUDGET_RATIOS.scenes);
  s.arcs_inject_budget = snap(total * BUDGET_RATIOS.arcs);
  s.canon_inject_budget = snap(total * BUDGET_RATIOS.canon);
  s.profiles_inject_budget = snap(total * BUDGET_RATIOS.profiles);
  s.relationships_inject_budget = snap(total * BUDGET_RATIOS.relationships);
  s.epistemic_inject_budget = snap(total * BUDGET_RATIOS.epistemic);
  s.state_ledger_inject_budget = snap(total * BUDGET_RATIOS.state_ledger);
}

/**
 * Re-injects all memory tiers using the current budget settings and refreshes
 * the token bar. Called after any budget slider change so the trim indicators
 * clear immediately without waiting for the next message.
 *
 * Awaits the two async inject calls (injectMemories, injectSessionMemories) so
 * that updateTokenDisplay sees fully populated trim stats rather than the stale
 * values from the previous injection cycle.
 *
 * @param {string|null} characterName - Active character (or group selection).
 */
export async function reinjectAfterBudgetChange(characterName) {
  loadAndInjectSummary();
  await injectMemories(characterName);
  injectRelationshipHistory(characterName);
  await injectSessionMemories();
  injectSceneHistory();
  injectArcs();
  injectCanon(characterName);
  injectProfiles(characterName);
  injectEpistemicKnowledge(characterName, characterName);
  injectStateLedger();
  maybeInjectUnified();
  updateTokenDisplay();
}

// Minimum budget any tier will be reduced to during auto-tune, and the headroom
// multiplier applied above actual demand so the next message doesn't immediately
// hit the limit again.
const AUTO_TUNE_FLOOR = 50;
const AUTO_TUNE_HEADROOM = 1.15;

// Maps each tunable tier to its settings key and DOM element IDs.
// Short-term is excluded - it self-corrects via regeneration rather than budget tuning.
export const TUNABLE_TIERS = [
  {
    promptKey: PROMPT_KEY_LONG,
    setting: 'longterm_inject_budget',
    defaultBudget: 500,
    slider: 'sm_longterm_inject_budget',
    display: 'sm_longterm_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_SESSION,
    setting: 'session_inject_budget',
    defaultBudget: 400,
    slider: 'sm_session_inject_budget',
    display: 'sm_session_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_CANON,
    setting: 'canon_inject_budget',
    defaultBudget: 800,
    slider: 'sm_canon_inject_budget',
    display: 'sm_canon_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_SCENES,
    setting: 'scene_inject_budget',
    defaultBudget: 300,
    slider: 'sm_scene_inject_budget',
    display: 'sm_scene_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_ARCS,
    setting: 'arcs_inject_budget',
    defaultBudget: 700,
    slider: 'sm_arcs_inject_budget',
    display: 'sm_arcs_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_PROFILES,
    setting: 'profiles_inject_budget',
    defaultBudget: 400,
    slider: 'sm_profiles_inject_budget',
    display: 'sm_profiles_inject_budget_value',
    fmt: (v) => `${v} tokens`,
  },
  {
    promptKey: PROMPT_KEY_RELATIONSHIPS,
    setting: 'relationships_inject_budget',
    defaultBudget: 250,
    slider: 'sm_relationships_inject_budget',
    display: 'sm_relationships_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_EPISTEMIC,
    setting: 'epistemic_inject_budget',
    defaultBudget: 200,
    slider: 'sm_epistemic_inject_budget',
    display: 'sm_epistemic_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_STATE_LEDGER,
    setting: 'state_ledger_inject_budget',
    defaultBudget: 200,
    slider: 'sm_state_ledger_inject_budget',
    display: 'sm_state_ledger_inject_budget_value',
    fmt: (v) => String(v),
  },
];

/**
 * Redistributes the per-tier token budget based on observed demand.
 * Tiers reporting unused headroom give it to tiers that are trimming.
 * The sum of all tier budgets never exceeds the current configured total.
 *
 * Only runs when `auto_tune_budgets` is enabled. Safe to call after every
 * extraction pass - does nothing if no trim stats have been recorded yet
 * or if no tier's demand has changed enough to warrant an update.
 *
 * @param {string|null} characterName - Active character (or group selection).
 */
export function autoTuneBudgets(characterName) {
  const s = extension_settings[MODULE_NAME];
  if (!s.auto_tune_budgets) return;

  const snap = (v, floor) => Math.max(floor ?? AUTO_TUNE_FLOOR, Math.round(v / 50) * 50);

  // Compute target budget for each tier from its actual demand.
  // Uses the high water mark so group chat budgets are sized for the greediest
  // character seen this session, not just whichever character injected last.
  // Tiers with no recorded stats (disabled or never injected) keep their
  // current budget so they are not silently shrunk.
  // The per-tier defaultBudget acts as a hard floor: auto-tune can grow a tier
  // above its default when demand is high, but never shrinks it below, so
  // characters with light content do not end up with sub-default budgets.
  const targets = TUNABLE_TIERS.map((tier) => {
    const stats = getTierHWStats(tier.promptKey);
    if (!stats || stats.full === 0) {
      return { tier, budget: s[tier.setting] };
    }
    return { tier, budget: snap(stats.full * AUTO_TUNE_HEADROOM, tier.defaultBudget) };
  });

  // In simple mode the user has set an explicit total budget cap; honour it by
  // scaling targets down if they exceed it. In advanced mode each tier slider
  // is independent and there is no user-set total, so auto-tune sets each tier
  // to exactly what it needs without a cap constraint.
  if ((s.settings_mode ?? 'simple') === 'simple') {
    const totalCap = totalBudgetFromSettings(s);
    const totalTarget = targets.reduce((sum, t) => sum + t.budget, 0);
    if (totalTarget > totalCap) {
      const scale = totalCap / totalTarget;
      for (const t of targets) {
        t.budget = Math.max(snap(t.tier.defaultBudget ?? AUTO_TUNE_FLOOR), snap(t.budget * scale));
      }
    }
  }

  // Apply any changes and update DOM sliders.
  let changed = false;
  for (const { tier, budget } of targets) {
    if (s[tier.setting] !== budget) {
      s[tier.setting] = budget;
      $(`#${tier.slider}`).val(budget);
      $(`#${tier.display}`).text(tier.fmt(budget));
      // Invalidate stale trim stats for this tier. reinjectAfterBudgetChange fires
      // async inject calls (injectMemories, injectSessionMemories) without awaiting
      // them, so updateTokenDisplay may run before those Promises resolve and see
      // the load-pass trim data rather than the fresh post-tune data. Clearing here
      // ensures the token bar shows no trim until the next real injection reports.
      clearTierStats(tier.promptKey);
      changed = true;
    }
  }

  if (changed) {
    saveSettingsDebounced();
    reinjectAfterBudgetChange(characterName);
  }
}
