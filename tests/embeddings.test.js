// Tests for the embedding cache.
//
// Needs the stub loader (see tests/st-stub/register.mjs). The embedding
// server is a fake fetch that counts how often it is asked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { getEmbeddingBatch, clearEmbeddingCache } from '../embeddings.js';

let requests = [];

function setup(overrides = {}) {
  resetHost();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    embedding_enabled: true,
    embedding_source: 'ollama',
    embedding_url: 'http://localhost:11434',
    embedding_model: 'nomic-embed-text',
    ...overrides,
  };
  clearEmbeddingCache();
  requests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, model: body.model, input: body.input });
    return { ok: true, json: async () => ({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }) };
  };
  return host.extension_settings[MODULE_NAME];
}

test('a text is embedded once and then served from the cache', async () => {
  setup();

  await getEmbeddingBatch(['Elara grew up in Port Varen.']);
  const again = await getEmbeddingBatch(['Elara grew up in Port Varen.']);

  assert.equal(requests.length, 1);
  assert.equal(again.size, 1);
});

test('changing the embedding model, server or source empties the cache', async () => {
  const settings = setup();
  await getEmbeddingBatch(['Elara grew up in Port Varen.']);

  // Vectors of another model must not be compared with the cached ones.
  settings.embedding_model = 'mxbai-embed-large';
  await getEmbeddingBatch(['Elara grew up in Port Varen.']);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].model, 'mxbai-embed-large');

  settings.embedding_url = 'http://192.168.1.20:11434';
  await getEmbeddingBatch(['Elara grew up in Port Varen.']);
  assert.equal(requests.length, 3);

  // Unchanged settings: the cache is used again.
  await getEmbeddingBatch(['Elara grew up in Port Varen.']);
  assert.equal(requests.length, 3);
});

test('the connection test asks the server even when the text is cached', async () => {
  setup();
  await getEmbeddingBatch(['smart memory test'], { fresh: true });
  assert.equal(requests.length, 1);

  // The server goes away. A cached vector would still say "connected".
  globalThis.fetch = async () => {
    requests.push({ failed: true });
    return { ok: false };
  };
  const result = await getEmbeddingBatch(['smart memory test'], { fresh: true });

  assert.equal(requests.length, 2);
  assert.equal(result.size, 0);
});
