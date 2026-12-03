// Tests for the embedding cache.
//
// Needs the stub loader (see tests/st-stub/register.mjs). The embedding
// server is a fake fetch that counts how often it is asked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import {
  getEmbeddingBatch,
  clearEmbeddingCache,
  embeddingEndpoint,
  hasEmbeddingFailed,
  getEmbeddingFailure,
  clearEmbeddingFailed,
} from '../embeddings.js';

let requests = [];
let warnings = [];

/** A server answer as fetch would hand it over. */
function answer(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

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
  clearEmbeddingFailed();
  requests = [];
  warnings = [];
  globalThis.toastr.warning = (message) => warnings.push(message);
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
    return answer(503, '');
  };
  const result = await getEmbeddingBatch(['smart memory test'], { fresh: true });

  assert.equal(requests.length, 2);
  assert.equal(result.size, 0);
});

test('the embedding address is built from the URL in whatever form it was pasted', () => {
  const openai = (embedding_url) =>
    embeddingEndpoint({ embedding_source: 'openai_compatible', embedding_url });
  const ollama = (embedding_url) =>
    embeddingEndpoint({ embedding_source: 'ollama', embedding_url });

  // The bare server, the base ending in /v1 and the whole endpoint all work.
  assert.equal(openai('https://api.example.com'), 'https://api.example.com/v1/embeddings');
  assert.equal(openai('https://api.example.com/'), 'https://api.example.com/v1/embeddings');
  assert.equal(openai('https://example.com/api/v1'), 'https://example.com/api/v1/embeddings');
  assert.equal(openai('https://example.com/api/v1/'), 'https://example.com/api/v1/embeddings');
  assert.equal(
    openai('https://example.com/api/v1/embeddings'),
    'https://example.com/api/v1/embeddings',
  );
  // A server whose embeddings path is not under /v1.
  assert.equal(
    openai(' https://example.com/v1beta/openai/embeddings '),
    'https://example.com/v1beta/openai/embeddings',
  );

  assert.equal(ollama(''), 'http://localhost:11434/api/embed');
  assert.equal(ollama('http://192.168.1.20:11434/'), 'http://192.168.1.20:11434/api/embed');
  assert.equal(
    ollama('http://192.168.1.20:11434/api/embed'),
    'http://192.168.1.20:11434/api/embed',
  );
});

test('a rejected key is reported with what the server said, and once', async () => {
  setup({
    embedding_source: 'openai_compatible',
    embedding_url: 'https://example.com/api/v1',
    embedding_model: 'some-embedding-model',
    embedding_api_key: '',
  });
  globalThis.fetch = async (url) => {
    requests.push({ url });
    return answer(401, { error: { message: 'Invalid Authentication', code: 'missing_api_key' } });
  };

  const result = await getEmbeddingBatch(['Elara grew up in Port Varen.']);

  assert.equal(result.size, 0);
  assert.equal(requests[0].url, 'https://example.com/api/v1/embeddings');
  assert.equal(hasEmbeddingFailed(), true);
  const reason = getEmbeddingFailure();
  assert.match(reason, /https:\/\/example\.com\/api\/v1\/embeddings answered with error 401/);
  assert.match(reason, /Invalid Authentication/);
  // No key was entered: the message says where it goes.
  assert.match(reason, /key field of their own/);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(reason));

  // The next pass fails the same way and stays quiet about it.
  await getEmbeddingBatch(['Mara owes the harbour master a favour.']);
  assert.equal(warnings.length, 1);

  // With a key entered the same answer means the key is wrong.
  host.extension_settings[MODULE_NAME].embedding_api_key = 'sk-test';
  await getEmbeddingBatch(['Mara owes the harbour master a favour.']);
  assert.match(getEmbeddingFailure(), /did not accept the API key/);
});

test('an unknown model, an unreachable server and a wrong address each say what happened', async () => {
  setup();

  // Ollama answers an unknown model with 404 and a sentence.
  globalThis.fetch = async () =>
    answer(404, { error: 'model "nomic" not found, try pulling it first' });
  await getEmbeddingBatch(['one']);
  assert.match(
    getEmbeddingFailure(),
    /error 404 \("model "nomic" not found, try pulling it first"\)/,
  );

  // The browser gives no reason when a request does not get through.
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await getEmbeddingBatch(['two']);
  assert.match(getEmbeddingFailure(), /Could not reach http:\/\/localhost:11434\/api\/embed/);
  assert.match(getEmbeddingFailure(), /OLLAMA_ORIGINS/);

  // The address of something that is not an embeddings API.
  globalThis.fetch = async () => answer(200, { models: [] });
  await getEmbeddingBatch(['three']);
  assert.match(getEmbeddingFailure(), /answered, but not with embeddings/);

  // An HTML error page is not quoted.
  globalThis.fetch = async () => answer(502, '<html><body>Bad Gateway</body></html>');
  await getEmbeddingBatch(['four']);
  assert.match(getEmbeddingFailure(), /error 502\. The server itself failed/);
});

test('an address without http:// is refused before anything is requested', async () => {
  setup({ embedding_source: 'openai_compatible', embedding_url: 'example.com/api/v1' });

  await getEmbeddingBatch(['Elara grew up in Port Varen.']);

  assert.equal(requests.length, 0);
  assert.match(getEmbeddingFailure(), /has to start with http/);
});

test('the failure is forgotten when the server answers again', async () => {
  setup();
  globalThis.fetch = async () => answer(500, { error: 'out of memory' });
  await getEmbeddingBatch(['one']);
  assert.equal(hasEmbeddingFailed(), true);

  globalThis.fetch = async (url, options) =>
    answer(200, { embeddings: JSON.parse(options.body).input.map(() => [0.1, 0.2, 0.3]) });
  const result = await getEmbeddingBatch(['one']);

  assert.equal(result.size, 1);
  assert.equal(hasEmbeddingFailed(), false);
  assert.equal(getEmbeddingFailure(), null);
});

test('the connection test does not raise a toast: it prints the reason itself', async () => {
  setup();
  globalThis.fetch = async () => answer(404, { error: 'model not found' });

  await getEmbeddingBatch(['smart memory test'], { fresh: true, quiet: true });

  assert.equal(warnings.length, 0);
  assert.match(getEmbeddingFailure(), /model not found/);
});
