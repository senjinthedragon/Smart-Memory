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
 * splitBudget              - splits a total by weights into steps of 50 that add up exactly
 * applyTotalBudget         - splits a total across the tiers in the proportions of their defaults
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

// Minimum budget any tier will be reduced to during auto-tune in advanced
// mode, and the headroom multiplier applied above actual demand so the next
// message doesn't immediately hit the limit again.
const AUTO_TUNE_FLOOR = 50;
const AUTO_TUNE_HEADROOM = 1.15;

// Maps each tunable tier to its settings key and DOM element IDs. `min` is the
// lowest value the tier's own slider allows.
// Short-term is excluded - it self-corrects via regeneration rather than budget tuning.
export const TUNABLE_TIERS = [
  {
    promptKey: PROMPT_KEY_LONG,
    setting: 'longterm_inject_budget',
    defaultBudget: 500,
    min: 100,
    slider: 'sm_longterm_inject_budget',
    display: 'sm_longterm_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_SESSION,
    setting: 'session_inject_budget',
    defaultBudget: 400,
    min: 100,
    slider: 'sm_session_inject_budget',
    display: 'sm_session_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_CANON,
    setting: 'canon_inject_budget',
    defaultBudget: 800,
    min: 100,
    slider: 'sm_canon_inject_budget',
    display: 'sm_canon_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_SCENES,
    setting: 'scene_inject_budget',
    defaultBudget: 300,
    min: 100,
    slider: 'sm_scene_inject_budget',
    display: 'sm_scene_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_ARCS,
    setting: 'arcs_inject_budget',
    defaultBudget: 700,
    min: 100,
    slider: 'sm_arcs_inject_budget',
    display: 'sm_arcs_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_PROFILES,
    setting: 'profiles_inject_budget',
    defaultBudget: 400,
    min: 100,
    slider: 'sm_profiles_inject_budget',
    display: 'sm_profiles_inject_budget_value',
    fmt: (v) => `${v} tokens`,
  },
  {
    promptKey: PROMPT_KEY_RELATIONSHIPS,
    setting: 'relationships_inject_budget',
    defaultBudget: 250,
    min: 50,
    slider: 'sm_relationships_inject_budget',
    display: 'sm_relationships_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_EPISTEMIC,
    setting: 'epistemic_inject_budget',
    defaultBudget: 200,
    min: 50,
    slider: 'sm_epistemic_inject_budget',
    display: 'sm_epistemic_inject_budget_value',
    fmt: (v) => String(v),
  },
  {
    promptKey: PROMPT_KEY_STATE_LEDGER,
    setting: 'state_ledger_inject_budget',
    defaultBudget: 200,
    min: 50,
    slider: 'sm_state_ledger_inject_budget',
    display: 'sm_state_ledger_inject_budget_value',
    fmt: (v) => String(v),
  },
];

// Budgets move in steps of this size, like the per-tier sliders.
const BUDGET_STEP = 50;

/**
 * Returns the sum of all per-tier inject budgets from current settings. In
 * simple mode this sum is the total the user chose: there is no separate
 * stored total, so everything that changes tier budgets there has to keep the
 * sum where it was.
 * @param {Object} s - Settings object.
 * @returns {number}
 */
export function totalBudgetFromSettings(s) {
  return TUNABLE_TIERS.reduce((sum, tier) => sum + (s[tier.setting] ?? tier.defaultBudget), 0);
}

/**
 * Splits a total in proportion to the given weights, in steps of 50, so that
 * the parts add up to the total exactly (largest remainder method). Rounding
 * each part on its own does not: nine parts rounded to 50 can be off by
 * several hundred.
 *
 * @param {number} total - Rounded to a step of 50, and raised to the sum of the minimums if lower.
 * @param {number[]} weights - One per part; only their proportions matter.
 * @param {number[]} mins - Lowest allowed value per part, multiples of 50.
 * @returns {number[]} One budget per part.
 */
export function splitBudget(total, weights, mins) {
  const minUnits = mins.map((m) => Math.round(m / BUDGET_STEP));
  const floorUnits = minUnits.reduce((a, b) => a + b, 0);
  const units = Math.max(Math.round(total / BUDGET_STEP), floorUnits);
  const weightSum = weights.reduce((a, b) => a + Math.max(0, b), 0);
  const ideal = weights.map((w) =>
    weightSum > 0 ? (units * Math.max(0, w)) / weightSum : units / weights.length,
  );

  const parts = ideal.map((x, i) => Math.max(minUnits[i], Math.floor(x)));
  let spare = units - parts.reduce((a, b) => a + b, 0);
  // Hand out what rounding down left over, largest remainder first.
  const byRemainder = ideal
    .map((x, i) => ({ i, rest: x - Math.floor(x) }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (let k = 0; spare > 0; k++, spare--) parts[byRemainder[k % parts.length].i]++;
  // The minimums can push the sum over: take it back from whoever is furthest
  // above their ideal share and can still give.
  while (spare < 0) {
    let pick = -1;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] <= minUnits[i]) continue;
      if (pick < 0 || parts[i] - ideal[i] > parts[pick] - ideal[pick]) pick = i;
    }
    if (pick < 0) break;
    parts[pick]--;
    spare++;
  }
  return parts.map((u) => u * BUDGET_STEP);
}

/**
 * Distributes a total token budget across the tiers and writes the results
 * into the settings object. Each tier gets the share its default has of the
 * default total, so the default total reproduces the default budgets, and
 * the tiers always add up to the total.
 * @param {number} total
 * @param {Object} s - Settings object (mutated in place).
 */
export function applyTotalBudget(total, s) {
  const budgets = splitBudget(
    total,
    TUNABLE_TIERS.map((tier) => tier.defaultBudget),
    TUNABLE_TIERS.map((tier) => tier.min),
  );
  TUNABLE_TIERS.forEach((tier, i) => {
    s[tier.setting] = budgets[i];
  });
}

/**
 * Redistributes the per-tier token budget based on observed demand.
 *
 * In simple mode the user has chosen a total, and the tiers always add up to
 * exactly that total: when everything fits, each tier gets what it needs and
 * the rest is shared out; when it does not fit, every tier is cut in
 * proportion to what it needs. In advanced mode there is no total: each tier
 * is set to what it needs and never below its default, and a tier with
 * nothing to inject keeps the budget it has.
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

  const snap = (v, floor) =>
    Math.max(floor ?? AUTO_TUNE_FLOOR, Math.round(v / BUDGET_STEP) * BUDGET_STEP);

  // What each tier needs, from its actual demand plus some headroom so the
  // next message does not hit the limit at once. Uses the high water mark so
  // group chat budgets are sized for the greediest character seen this
  // session, not just whichever character injected last. A tier with no
  // recorded stats (disabled or never injected) has no known demand.
  const demands = TUNABLE_TIERS.map((tier) => {
    const stats = getTierHWStats(tier.promptKey);
    return stats && stats.full > 0 ? stats.full * AUTO_TUNE_HEADROOM : null;
  });
  if (demands.every((d) => d == null)) return;

  let budgets;
  if ((s.settings_mode ?? 'simple') === 'simple') {
    // A tier with nothing to inject needs nothing: what it held is exactly the
    // unused budget this function exists to move. It keeps its minimum and
    // its share of whatever is left over, and is sized up on the first pass
    // after it has content.
    const needs = TUNABLE_TIERS.map((tier, i) => demands[i] ?? tier.min);
    const totalCap = totalBudgetFromSettings(s);
    const spare = totalCap - needs.reduce((a, b) => a + b, 0);
    const defaultTotal = TUNABLE_TIERS.reduce((sum, tier) => sum + tier.defaultBudget, 0);
    // With room to spare, the rest is shared out in the tiers' usual
    // proportions. Without, the needs themselves are the weights, which cuts
    // every tier by the same factor.
    const weights =
      spare > 0
        ? needs.map((n, i) => n + (spare * TUNABLE_TIERS[i].defaultBudget) / defaultTotal)
        : needs;
    budgets = splitBudget(
      totalCap,
      weights,
      TUNABLE_TIERS.map((tier) => tier.min),
    );
  } else {
    // No total to keep: grow a tier above its default when demand is high,
    // but never shrink it below, so characters with light content do not end
    // up with sub-default budgets.
    budgets = TUNABLE_TIERS.map((tier, i) =>
      demands[i] == null ? s[tier.setting] : snap(demands[i], tier.defaultBudget),
    );
  }
  const targets = TUNABLE_TIERS.map((tier, i) => ({ tier, budget: budgets[i] }));

  // Apply any changes and update DOM sliders.
  let changed = false;
  for (const { tier, budget } of targets) {
    if (s[tier.setting] !== budget) {
      s[tier.setting] = budget;
      $(`#${tier.slider}`).val(budget);
      $(`#${tier.display}`).text(tier.fmt(budget));
      // The trim figures of this tier belong to the old budget. They are
      // dropped here so the token bar shows no trim until the re-injection
      // below has reported new ones.
      clearTierStats(tier.promptKey);
      changed = true;
    }
  }

  if (changed) {
    saveSettingsDebounced();
    reinjectAfterBudgetChange(characterName).catch(console.error);
  }
}
