// Fake of SillyTavern's /script.js: only what the extension imports from it.
import { host } from './host.mjs';

/** Event names. Any name is valid and maps to itself. */
export const event_types = new Proxy({}, { get: (_target, name) => String(name) });

class Emitter {
  constructor() {
    this.handlers = new Map();
  }
  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(fn);
  }
  makeLast(event, fn) {
    this.on(event, fn);
  }
  makeFirst(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).unshift(fn);
  }
  once(event, fn) {
    const wrapped = (...args) => {
      this.removeListener(event, wrapped);
      return fn(...args);
    };
    this.on(event, wrapped);
  }
  removeListener(event, fn) {
    const list = this.handlers.get(event) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  async emit(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) await fn(...args);
  }
}

export const eventSource = new Emitter();

export const extension_prompt_types = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
export const extension_prompt_roles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
export const extension_prompts = host.prompts;

export function setExtensionPrompt(key, value, position, depth, scan = false, role = 0) {
  host.prompts[key] = { value, position, depth, scan, role };
}

async function ask(kind, prompt, options) {
  host.modelCalls.push({ kind, ...options });
  host.inFlight++;
  try {
    return await host.model(String(prompt ?? ''), options);
  } finally {
    host.inFlight--;
  }
}

export async function generateRaw(options = {}) {
  return await ask('raw', options.prompt, options);
}

export async function generateQuietPrompt(options = {}) {
  return await ask('quiet', options.quietPrompt, options);
}

export function getCurrentChatId() {
  return host.chatId;
}

export function getMaxContextSize() {
  return host.maxContext;
}

export function getRequestHeaders() {
  return { 'Content-Type': 'application/json' };
}

export function saveSettingsDebounced() {
  host.saves.settings++;
}

export function stopGeneration() {}
