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
  saves: { metadata: 0, settings: 0 },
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
  host.saves = { metadata: 0, settings: 0 };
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
 * Builds a chat that alternates user and character messages.
 * @param {string[]} lines - Message texts, starting with the user.
 * @param {{user?: string, char?: string}} [names]
 * @returns {Array<{name: string, mes: string, is_user: boolean, is_system: boolean}>}
 */
export function makeChat(lines, { user = 'User', char = 'Elara' } = {}) {
  return lines.map((mes, i) => ({
    name: i % 2 === 0 ? user : char,
    mes,
    is_user: i % 2 === 0,
    is_system: false,
  }));
}
