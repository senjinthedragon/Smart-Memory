// The fake SillyTavern that the stub modules in this folder read and write.
//
// Tests import `host` to set up a chat, settings and a model, run real
// extension code, and then look at what was stored, injected and asked of the
// model. Nothing here talks to a browser, a server or a real model.

/** Everything the extension can see of "SillyTavern". */
export const host = {
  chat: [],
  chatMetadata: {},
  // Exported by the extensions.js stub as a live binding: mutate, never replace.
  extension_settings: {},
  // setExtensionPrompt() writes here: { [key]: { value, position, depth, scan, role } }.
  prompts: {},
  characters: [],
  groups: [],
  groupId: null,
  characterId: 0,
  chatId: 'chat-1',
  name1: 'User',
  name2: 'Elara',
  maxContext: 8192,
  // Every generateRaw / generateQuietPrompt call, in order.
  modelCalls: [],
  // The fake model: (prompt, options) => string. Replace with setModel().
  model: async () => '',
  // Model calls that have been started and not answered yet.
  inFlight: 0,
  saves: { metadata: 0, settings: 0 },
  // Answers popups: (content, type, options) => 1 | 0 | null. Null here means
  // every popup is confirmed.
  popup: null,
  // Every popup that was shown, in order: { content, type, options }.
  popups: [],
  // Every hideChatMessageRange call, in order: { start, end, unhide }.
  hidden: [],
};

function clear(obj) {
  for (const key of Object.keys(obj)) delete obj[key];
}

/**
 * Puts the fake host back to an empty chat with no settings and a model that
 * answers with an empty string. Call at the start of every test.
 * @param {object} [overrides] - Fields to set on the host after the reset.
 */
export function resetHost(overrides = {}) {
  host.chat = [];
  host.chatMetadata = {};
  clear(host.extension_settings);
  clear(host.prompts);
  host.characters = [{ name: 'Elara', avatar: 'elara.png', description: '' }];
  host.groups = [];
  host.groupId = null;
  host.characterId = 0;
  host.chatId = 'chat-1';
  host.name1 = 'User';
  host.name2 = 'Elara';
  host.maxContext = 8192;
  host.modelCalls = [];
  host.model = async () => '';
  host.inFlight = 0;
  host.saves = { metadata: 0, settings: 0 };
  host.onSaveMetadata = null;
  host.popup = null;
  host.popups = [];
  host.hidden = [];
  globalThis.__stHtml.length = 0;
  Object.assign(host, overrides);
}

/**
 * Sets the fake model. The function receives the prompt text and the options
 * the extension passed, and returns the model's answer.
 * @param {(prompt: string, options: object) => string|Promise<string>} fn
 */
export function setModel(fn) {
  host.model = fn;
}

/**
 * Builds a chat. A plain string alternates between the user and the
 * character, starting with the user. A [name, text] pair is a reply by that
 * character, as in a group chat; the string after it is the user again.
 * @param {Array<string|[string, string]>} lines - Message texts.
 * @param {{user?: string, char?: string}} [names]
 * @returns {Array<{name: string, mes: string, is_user: boolean, is_system: boolean}>}
 */
export function makeChat(lines, { user = 'User', char = 'Elara' } = {}) {
  let userNext = true;
  return lines.map((line) => {
    if (Array.isArray(line)) {
      userNext = true;
      return { name: line[0], mes: line[1], is_user: false, is_system: false };
    }
    const isUser = userNext;
    userNext = !userNext;
    return { name: isUser ? user : char, mes: line, is_user: isUser, is_system: false };
  });
}

/**
 * Like resetHost, but keeps the settings object. Use between tests once the
 * extension has been started: its settings panel code holds on to the
 * settings it loaded, so they are changed in place instead of replaced.
 * @param {object} [overrides] - Fields to set on the host after the reset.
 */
export function resetChat(overrides = {}) {
  const settings = { ...host.extension_settings };
  resetHost(overrides);
  Object.assign(host.extension_settings, settings);
}

/**
 * Runs the ready handlers the extension registered with jQuery(fn), which is
 * what loads its settings and subscribes it to SillyTavern's events. Safe to
 * call more than once: each handler runs a single time.
 */
export async function startExtension() {
  const handlers = globalThis.__stReadyHandlers.splice(0);
  for (const fn of handlers) await fn();
}

/**
 * Every piece of markup the extension has built with $('<...>') since the
 * last reset, in order.
 * @returns {string[]}
 */
export function builtHtml() {
  return [...globalThis.__stHtml];
}

/**
 * Runs the handler the extension bound with $(selector).on(event, fn), the
 * way a click on a button or a change of a control would. Resolves when the
 * handler has finished.
 * @param {string} selector - The id selector the handler was bound to, for example '#sm_recap_now'.
 * @param {string} [event='click']
 */
export async function trigger(selector, event = 'click') {
  const handler = globalThis.__stHandlers.get(`${selector} ${event}`);
  if (!handler) throw new Error(`No ${event} handler is bound to ${selector}`);
  await handler.call(globalThis.$(selector), { preventDefault() {}, stopPropagation() {} });
}

/**
 * Waits until the fake model has been idle for a moment. The extension defers
 * its per-turn work with setTimeout and then awaits model calls one after
 * another, so "no new call and nothing in flight for a while" means the
 * pipeline has finished.
 * @param {number} [quietMs=40] - How long things must stay quiet.
 */
export async function settle(quietMs = 40) {
  let seen = -1;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, quietMs));
    if (host.inFlight === 0 && host.modelCalls.length === seen) return;
    seen = host.modelCalls.length;
  }
}
