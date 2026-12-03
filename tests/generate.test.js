// Tests for the helpers that match configured model names against what
// Ollama lists.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { findInstalledModel, looksLikeEmbeddingModel } from '../generate.js';

const INSTALLED = [
  'gemma4:e4b-it-q4_K_M',
  'grok-rp:latest',
  'hf.co/TrevorJS/gemma-4-26B-A4B-it-uncensored-GGUF:Q4_K_M',
  'nomic-embed-text:latest',
];

test('a model name without a tag is the same model as name:latest', () => {
  // The default embedding model is stored without a tag. Ollama lists it with one.
  assert.equal(findInstalledModel('nomic-embed-text', INSTALLED), 'nomic-embed-text:latest');
  assert.equal(findInstalledModel('nomic-embed-text:latest', INSTALLED), 'nomic-embed-text:latest');
  assert.equal(findInstalledModel('grok-rp', INSTALLED), 'grok-rp:latest');
  assert.equal(findInstalledModel('grok-rp:latest', ['grok-rp']), 'grok-rp');
});

test('a model with another tag, or one that is not installed, is not matched', () => {
  assert.equal(findInstalledModel('gemma4', INSTALLED), null);
  assert.equal(findInstalledModel('gemma4:e4b-it-q4_K_M', INSTALLED), 'gemma4:e4b-it-q4_K_M');
  assert.equal(findInstalledModel('mxbai-embed-large', INSTALLED), null);
  assert.equal(findInstalledModel('', INSTALLED), null);
  assert.equal(findInstalledModel(undefined, INSTALLED), null);
});

test('a registry path with a tag is matched whole', () => {
  const name = 'hf.co/TrevorJS/gemma-4-26B-A4B-it-uncensored-GGUF:Q4_K_M';
  assert.equal(findInstalledModel(name, INSTALLED), name);
  assert.equal(
    findInstalledModel('hf.co/TrevorJS/gemma-4-26B-A4B-it-uncensored-GGUF', INSTALLED),
    null,
  );
});

test('embedding models are told from chat models by name', () => {
  for (const name of [
    'nomic-embed-text:latest',
    'mxbai-embed-large',
    'all-minilm:l6-v2',
    'bge-m3',
    'snowflake-arctic-embed:335m',
    'embeddinggemma:300m',
    'qwen3-embedding:0.6b',
    'paraphrase-multilingual',
  ]) {
    assert.equal(looksLikeEmbeddingModel(name), true, name);
  }
  for (const name of INSTALLED.filter((n) => !n.includes('embed'))) {
    assert.equal(looksLikeEmbeddingModel(name), false, name);
  }
});
