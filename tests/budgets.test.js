// Tests for the injection budgets: the total-budget slider of simple mode and
// auto-tune.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME, META_KEY, PROMPT_KEY_LONG, PROMPT_KEY_SESSION } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import {
  TUNABLE_TIERS,
  totalBudgetFromSettings,
  splitBudget,
  applyTotalBudget,
  autoTuneBudgets,
} from '../budgets.js';
import { reportTierTrimStats, clearTierTrimStats } from '../trim-stats.js';

function setup(overrides = {}) {
  resetHost();
  clearTierTrimStats();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    enabled: true,
    ...overrides,
  };
  host.chatMetadata[META_KEY] = {};
  return host.extension_settings[MODULE_NAME];
}

const budgetsOf = (s) => TUNABLE_TIERS.map((tier) => s[tier.setting]);

test('splitBudget: the parts add up to the total', () => {
  assert.deepEqual(splitBudget(300, [1, 1, 1], [50, 50, 50]), [100, 100, 100]);
  // 1000 in thirds does not divide into steps of 50: one part takes the rest.
  const thirds = splitBudget(1000, [1, 1, 1], [50, 50, 50]);
  assert.equal(
    thirds.reduce((a, b) => a + b, 0),
    1000,
  );
  assert.deepEqual([...thirds].sort(), [300, 350, 350]);
  // A minimum is kept even when the weight says less.
  assert.deepEqual(splitBudget(500, [0, 1], [100, 50]), [100, 400]);
});

test('total budget slider: the tiers add up to what the slider says', () => {
  const s = setup();
  for (let total = 800; total <= 8000; total += 50) {
    applyTotalBudget(total, s);
    assert.equal(totalBudgetFromSettings(s), total, `total ${total}`);
    for (const tier of TUNABLE_TIERS) {
      assert.ok(s[tier.setting] >= tier.min, `${tier.setting} at ${total}`);
      assert.equal(s[tier.setting] % 50, 0, `${tier.setting} at ${total}`);
    }
  }
});

test('total budget slider: the default total gives the default budgets', () => {
  const s = setup();
  const defaults = budgetsOf(s);
  const total = totalBudgetFromSettings(s);
  applyTotalBudget(total + 1000, s);
  assert.notDeepEqual(budgetsOf(s), defaults);
  applyTotalBudget(total, s);
  assert.deepEqual(budgetsOf(s), defaults);
});

test('auto-tune, simple mode: budget moves to the tier that needs it, the total stays', () => {
  const s = setup({ auto_tune_budgets: true, settings_mode: 'simple' });
  const total = totalBudgetFromSettings(s);
  const before = s.longterm_inject_budget;

  // Long-term has three times its budget to inject, session almost nothing.
  reportTierTrimStats(PROMPT_KEY_LONG, before, before * 3);
  reportTierTrimStats(PROMPT_KEY_SESSION, 60, 60);
  autoTuneBudgets('Elara');

  assert.ok(s.longterm_inject_budget >= before * 3, 'long-term got what it needs');
  assert.ok(
    s.session_inject_budget < defaultSettings.session_inject_budget,
    'session gave some up',
  );
  assert.equal(totalBudgetFromSettings(s), total);

  // The same demand again changes nothing: the total does not creep.
  const settled = budgetsOf(s);
  autoTuneBudgets('Elara');
  assert.deepEqual(budgetsOf(s), settled);
  assert.equal(totalBudgetFromSettings(s), total);
});

test('auto-tune, simple mode: a total below the defaults is still a hard limit', () => {
  const s = setup({ auto_tune_budgets: true, settings_mode: 'simple' });
  applyTotalBudget(2000, s);

  // Every tier wants far more than there is.
  for (const tier of TUNABLE_TIERS) reportTierTrimStats(tier.promptKey, 100, 2000);
  for (let pass = 0; pass < 5; pass++) autoTuneBudgets('Elara');

  assert.equal(totalBudgetFromSettings(s), 2000);
  for (const tier of TUNABLE_TIERS) assert.ok(s[tier.setting] >= tier.min);
});

test('auto-tune, advanced mode: a tier grows with demand and never drops below its default', () => {
  const s = setup({ auto_tune_budgets: true, settings_mode: 'advanced' });
  reportTierTrimStats(PROMPT_KEY_LONG, 500, 2000);
  reportTierTrimStats(PROMPT_KEY_SESSION, 60, 60);
  autoTuneBudgets('Elara');

  assert.equal(s.longterm_inject_budget, 2300);
  assert.equal(s.session_inject_budget, defaultSettings.session_inject_budget);
});

test('auto-tune: nothing recorded yet changes nothing', () => {
  const s = setup({ auto_tune_budgets: true, settings_mode: 'simple' });
  const before = budgetsOf(s);
  autoTuneBudgets('Elara');
  assert.deepEqual(budgetsOf(s), before);
});
