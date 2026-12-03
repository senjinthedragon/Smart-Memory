// Tests for loading stored settings: migrations and defaults.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME } from '../constants.js';
import { defaultSettings, loadSettings } from '../settings-defaults.js';

/** Stored settings as they would come out of SillyTavern's settings file. */
function stored(settings) {
  resetHost();
  if (settings) host.extension_settings[MODULE_NAME] = settings;
  return () => host.extension_settings[MODULE_NAME];
}

test('a first run gets every default and the current settings version', () => {
  const settings = stored(null);

  loadSettings();

  for (const key of Object.keys(defaultSettings)) {
    assert.deepEqual(settings()[key], defaultSettings[key], key);
  }
  assert.ok(Number.isInteger(settings().settings_version));
  assert.ok(settings().settings_version >= 1);
  assert.ok(host.saves.settings > 0, 'the version is saved');
});

test('stored settings and the defaults never share an object', () => {
  const settings = stored(null);
  loadSettings();

  settings().characters.Elara = { memories: [{ content: 'A stored memory.' }] };

  assert.deepEqual(defaultSettings.characters, {});
});

test('settings from before versioning have their old defaults replaced', () => {
  const settings = stored({
    compaction_template: '[Story so far:\n{{summary}}]',
    compaction_response_length: 1500,
    arcs_inject_budget: 400,
    longterm_consolidate: false,
  });

  loadSettings();

  assert.equal(settings().compaction_template, 'Story so far:\n{{summary}}');
  assert.equal(settings().compaction_response_length, 2000);
  assert.equal(settings().arcs_inject_budget, 700);
  // The old switch for long-term consolidation carries over to the one that
  // replaced it.
  assert.equal(settings().consolidation_enabled, false);
});

test('a migration runs once: the same value chosen afterwards is kept', () => {
  const settings = stored({ arcs_inject_budget: 400, compaction_response_length: 1500 });
  loadSettings();
  assert.equal(settings().arcs_inject_budget, 700);

  // The user picks the old default on purpose, and SillyTavern reloads.
  settings().arcs_inject_budget = 400;
  settings().compaction_response_length = 1500;
  settings().compaction_template = '[Story so far:\n{{summary}}]';
  loadSettings();

  assert.equal(settings().arcs_inject_budget, 400);
  assert.equal(settings().compaction_response_length, 1500);
  assert.equal(settings().compaction_template, '[Story so far:\n{{summary}}]');
});

test('values the user set are left alone, and missing keys are filled in', () => {
  const settings = stored({ settings_version: 1, session_max_memories: 12 });

  loadSettings();

  assert.equal(settings().session_max_memories, 12);
  assert.equal(settings().longterm_enabled, defaultSettings.longterm_enabled);
});

test('an embedding setting that holds a chat model is marked, once, and left as it is', () => {
  resetHost();
  // What earlier versions left behind: the first model in Ollama's list.
  host.extension_settings[MODULE_NAME] = {
    settings_version: 1,
    embedding_enabled: true,
    embedding_model: 'gemma4:e4b-it-q4_K_M',
  };

  loadSettings();

  const s = host.extension_settings[MODULE_NAME];
  assert.equal(s.embedding_model, 'gemma4:e4b-it-q4_K_M', 'the model is not changed');
  assert.equal(s.embedding_model_suspect, true);

  // The panel shows its notice and removes the mark. It does not come back.
  delete s.embedding_model_suspect;
  loadSettings();
  assert.equal(s.embedding_model_suspect, undefined);
});

test('an embedding model, another source, or a fresh install is not marked', () => {
  for (const stored of [
    { settings_version: 1, embedding_model: 'nomic-embed-text:latest' },
    { settings_version: 1, embedding_model: 'mxbai-embed-large' },
    { settings_version: 1, embedding_source: 'openai_compatible', embedding_model: 'my-model' },
    { settings_version: 1, embedding_enabled: false, embedding_model: 'gemma4:e4b' },
    {},
  ]) {
    resetHost();
    host.extension_settings[MODULE_NAME] = structuredClone(stored);

    loadSettings();

    assert.equal(
      host.extension_settings[MODULE_NAME].embedding_model_suspect,
      undefined,
      JSON.stringify(stored),
    );
  }
});
