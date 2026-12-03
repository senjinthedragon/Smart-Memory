// Tests for the helpers that match configured model names against what
// Ollama lists, and for when a memory call asks Ollama or an OpenAI-style
// server not to think.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { findInstalledModel, looksLikeEmbeddingModel, generateMemoryExtract } from '../generate.js';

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

// ---- Thinking ----------------------------------------------------------------

/**
 * A pretend Ollama. Records the body of every chat request and says of each
 * model whether it can think.
 */
function pretendOllama(model, { thinks }) {
  const chats = [];
  resetHost();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    source: 'ollama',
    ollama_url: 'http://localhost:11434',
    ollama_model: model,
  };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith('/api/show')) {
      const capabilities = thinks ? ['completion', 'thinking'] : ['completion'];
      return { ok: true, json: async () => ({ capabilities }) };
    }
    chats.push(body);
    return { ok: true, json: async () => ({ message: { content: 'NONE' } }) };
  };
  return chats;
}

test('by default no memory call lets a reasoning model think', async () => {
  const chats = pretendOllama('thinker-a', { thinks: true });

  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });

  assert.deepEqual(
    chats.map((body) => body.think),
    [false, false],
  );
});

test('"for extraction only" lets extraction think and keeps quick calls direct', async () => {
  const chats = pretendOllama('thinker-b', { thinks: true });
  host.extension_settings[MODULE_NAME].memory_thinking = 'auto';

  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });

  // Leaving the field out leaves thinking to the model.
  assert.deepEqual(
    chats.map((body) => 'think' in body),
    [false, true],
  );
  assert.equal(chats[1].think, false);
});

test('"always" never touches thinking, and a model that cannot think is never sent the field', async () => {
  let chats = pretendOllama('thinker-c', { thinks: true });
  host.extension_settings[MODULE_NAME].memory_thinking = 'on';
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });
  assert.equal('think' in chats[0], false);

  chats = pretendOllama('plain-model', { thinks: false });
  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  assert.equal('think' in chats[0], false);
});

// ---- Thinking on the OpenAI Compatible source ------------------------------------

/**
 * A pretend OpenAI-style server. `accepts(body)` decides whether a request is
 * taken or answered with 400. Records every request body it was sent. The
 * extension remembers per server and model what was accepted, so every test
 * uses a model name of its own.
 */
function pretendOpenAI(
  model,
  { url = 'http://localhost:8080', accepts = () => true, on = true } = {},
) {
  const requests = [];
  resetHost();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    source: 'openai_compatible',
    openai_compat_url: url,
    openai_compat_model: model,
    openai_compat_no_thinking: on,
  };
  globalThis.fetch = async (address, options) => {
    const sent = JSON.parse(options.body);
    // Through SillyTavern's proxy the extra fields arrive as a JSON string
    // and a rejection comes back as 200 with the status text.
    const viaProxy = String(address).startsWith('/api/backends/');
    const body = viaProxy ? { ...sent, ...JSON.parse(sent.custom_include_body ?? '{}') } : sent;
    requests.push({ address: String(address), sent, body });
    const answer = { choices: [{ message: { content: 'NONE' } }] };
    if (accepts(body)) return { ok: true, status: 200, json: async () => answer };
    if (viaProxy) {
      return { ok: true, status: 200, json: async () => ({ error: { message: 'Bad Request' } }) };
    }
    return { ok: false, status: 400, json: async () => ({}) };
  };
  return requests;
}

const thinkingFields = (body) =>
  ['reasoning_effort', 'reasoning', 'chat_template_kwargs'].filter((field) => field in body);

test('OpenAI Compatible: nothing about thinking is sent unless the option is on', async () => {
  const requests = pretendOpenAI('plain-default', { on: false });
  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  assert.equal(requests.length, 1);
  assert.deepEqual(thinkingFields(requests[0].body), []);
});

test('OpenAI Compatible: with the option on, a memory request asks the server not to think', async () => {
  const requests = pretendOpenAI('lenient-server');
  const answer = await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });

  assert.equal(answer, 'NONE');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.reasoning_effort, 'none');
  assert.deepEqual(requests[0].body.reasoning, { effort: 'none' });
  assert.deepEqual(requests[0].body.chat_template_kwargs, { enable_thinking: false });
});

test('OpenAI Compatible: a server that rejects fields it does not know is asked again with fewer', async () => {
  const requests = pretendOpenAI('strict-server', {
    accepts: (body) => !('chat_template_kwargs' in body) && !('reasoning' in body),
  });

  const answer = await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });

  assert.equal(answer, 'NONE');
  assert.deepEqual(
    requests.map((r) => thinkingFields(r.body)),
    [['reasoning_effort', 'reasoning', 'chat_template_kwargs'], ['reasoning_effort']],
  );

  // It is remembered: the next call goes straight to what was accepted.
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });
  assert.equal(requests.length, 3);
  assert.deepEqual(thinkingFields(requests[2].body), ['reasoning_effort']);
});

test('OpenAI Compatible: a server that takes none of the fields still answers, and the user is told once', async () => {
  const told = [];
  const info = globalThis.toastr.info;
  globalThis.toastr.info = (message) => told.push(message);
  try {
    const requests = pretendOpenAI('bare-server', {
      accepts: (body) => thinkingFields(body).length === 0,
    });

    assert.equal(
      await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' }),
      'NONE',
    );
    assert.equal(requests.length, 3);

    await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
    assert.equal(requests.length, 4, 'no further attempts with the fields');
    assert.equal(told.length, 1);
    assert.match(told[0], /does not accept/);
  } finally {
    globalThis.toastr.info = info;
  }
});

test('OpenAI Compatible: a request that is wrong for another reason fails, and nothing is concluded from it', async () => {
  const told = [];
  const info = globalThis.toastr.info;
  globalThis.toastr.info = (message) => told.push(message);
  try {
    // A model name the server does not know: every set of fields gets a 400.
    let known = false;
    const requests = pretendOpenAI('mistyped-model', { accepts: () => known });
    await assert.rejects(
      generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' }),
      /responded with 400/,
    );
    assert.equal(requests.length, 3);
    assert.equal(told.length, 0, 'the server is not said to refuse the fields');

    // Once the request is right, the full set is sent again.
    known = true;
    await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
    assert.deepEqual(thinkingFields(requests[3].body), [
      'reasoning_effort',
      'reasoning',
      'chat_template_kwargs',
    ]);
  } finally {
    globalThis.toastr.info = info;
  }
});

test('OpenAI Compatible: a remote server gets the fields through the proxy, and a rejection there steps down too', async () => {
  const requests = pretendOpenAI('remote-strict', {
    url: 'https://api.example.com',
    accepts: (body) => !('chat_template_kwargs' in body),
  });

  assert.equal(
    await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' }),
    'NONE',
  );

  assert.ok(requests.every((r) => r.address === '/api/backends/chat-completions/generate'));
  assert.equal(typeof requests[0].sent.custom_include_body, 'string');
  assert.deepEqual(
    requests.map((r) => thinkingFields(r.body)),
    [['reasoning_effort', 'reasoning', 'chat_template_kwargs'], ['reasoning_effort']],
  );
});
