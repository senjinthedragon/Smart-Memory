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
 * Where a character's lasting data lives.
 *
 * Long-term memories, the entity registry, relationship history, Perspectives
 * & Secrets, canon and pinned arcs belong to a character. Normally every chat
 * with that character shares them, and they sit in extension_settings under
 * characters[name]. A character can instead keep them separate in every chat
 * (for a narrator card that runs unrelated stories). Then they sit in the
 * chat's own metadata, travel with the chat file and are deleted with it. The
 * shared store is not touched while the switch is on, and is in use again
 * when it is switched off.
 *
 * Every tier module reads and writes a character's data through this module.
 * None of them addresses either place itself.
 *
 * The first time a chat needs its own store, it is filled with what the
 * character learned in that chat: memories record the chat they come from
 * (source_chat_id, since 1.7.0). What was learned in other chats stays
 * behind.
 *
 * A write that follows a model call can arrive after the user has opened
 * another chat or flipped the switch. For the shared store that is harmless.
 * For a chat's own store it would put one story's memories into another, so
 * a writer that waits between loading and saving takes characterStoreGuard()
 * before it loads and checks it before it saves.
 *
 * keepsMemoriesPerChat  - true if the character's data is kept separate in every chat
 * setMemoriesPerChat    - switches a character between "per chat" and "shared"
 * readCharacterStore    - the character's data object in use, or undefined if there is none
 * writeCharacterStore   - merges fields into the store in use and saves it
 * replaceCharacterStore - swaps the whole data object (schema migration)
 * emptyCharacterStore   - removes everything in the store in use
 * characterStoreGuard   - returns a check for "this character's store is no longer the one it was"
 */

import { saveSettingsDebounced, getCurrentChatId } from '../../../../script.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { MODULE_NAME, META_KEY } from './constants.js';
import { chatSwitchGuard } from './pipeline-state.js';

// ---- The switch -----------------------------------------------------------

/**
 * Returns true if this character's data is kept separate in every chat.
 * @param {string|null} characterName
 * @returns {boolean}
 */
export function keepsMemoriesPerChat(characterName) {
  if (!characterName) return false;
  const names = extension_settings[MODULE_NAME]?.per_chat_characters;
  return Array.isArray(names) && names.includes(characterName);
}

/**
 * Switches a character between keeping their data per chat and sharing it
 * between chats. Neither store is changed: the other one is simply in use
 * from now on.
 * @param {string} characterName
 * @param {boolean} perChat
 */
export function setMemoriesPerChat(characterName, perChat) {
  if (!characterName) return;
  const settings = extension_settings[MODULE_NAME];
  const names = new Set(
    Array.isArray(settings.per_chat_characters) ? settings.per_chat_characters : [],
  );
  if (perChat) names.add(characterName);
  else names.delete(characterName);
  settings.per_chat_characters = [...names];
  saveSettingsDebounced();
}

// ---- The chat's own store ---------------------------------------------------

let chatSaveQueued = false;

/**
 * Saves the chat once the code that is running now has finished. A pass
 * writes memories, entities and relationships one after the other, and each
 * save sends the whole chat file, so they are gathered into one.
 */
function saveChatSoon() {
  if (chatSaveQueued) return;
  chatSaveQueued = true;
  Promise.resolve()
    .then(() => {
      chatSaveQueued = false;
      return getContext().saveMetadata();
    })
    .catch((err) => console.error('[SmartMemory] Saving the chat failed:', err));
}

/**
 * Builds the first content of a chat's own store: the memories the character
 * learned in this chat, with the entities those memories mention. A memory
 * that was replaced by one from another chat counts as current again, since
 * its replacement is not part of this story.
 * @param {Object|undefined} shared - The character's shared data object.
 * @param {string} chatId
 * @returns {Object}
 */
function learnedInChat(shared, chatId) {
  const memories = (shared?.memories ?? [])
    .filter((m) => m.source_chat_id === chatId)
    .map((m) => structuredClone(m));
  if (memories.length === 0) return {};

  const kept = new Set(memories.map((m) => m.id).filter(Boolean));
  const stillHere = (ids) => ids.filter((id) => kept.has(id));
  const entities = (shared.entities ?? [])
    .map((e) => ({ ...structuredClone(e), memory_ids: stillHere(e.memory_ids ?? []) }))
    .filter((e) => e.memory_ids.length > 0);
  const entityIds = new Set(entities.map((e) => e.id));

  for (const m of memories) {
    if (m.superseded_by && !kept.has(m.superseded_by)) m.superseded_by = null;
    // Only fields the memory has: one from before the graph fields existed
    // gets them from the migration, which refuses to overwrite anything.
    if (Array.isArray(m.supersedes)) m.supersedes = stillHere(m.supersedes);
    if (Array.isArray(m.contradicts)) m.contradicts = stillHere(m.contradicts);
    if (Array.isArray(m.entities)) m.entities = m.entities.filter((id) => entityIds.has(id));
  }

  const store = { memories, entities, lastUpdated: Date.now() };
  // The copies are in the format the shared store is in, so they carry its
  // version and are migrated from there.
  if (shared.schema_version !== undefined) store.schema_version = shared.schema_version;
  return store;
}

/**
 * Returns the open chat's own data object for a character, creating it on
 * first use. Null when no chat is open: there is nowhere to keep it.
 * @param {string} characterName
 * @returns {Object|null}
 */
function chatStore(characterName) {
  const chatId = getCurrentChatId();
  const metadata = getContext().chatMetadata;
  if (!chatId || !metadata) return null;
  const meta = (metadata[META_KEY] ??= {});
  const stores = (meta.characters ??= {});
  if (!Object.hasOwn(stores, characterName)) {
    const shared = extension_settings[MODULE_NAME]?.characters?.[characterName];
    stores[characterName] = learnedInChat(shared, chatId);
    saveChatSoon();
  }
  return stores[characterName];
}

// ---- Reading and writing ------------------------------------------------------

/**
 * Returns the data object in use for a character: the chat's own if the
 * character keeps their data per chat, otherwise the shared one. Read from it,
 * never write to it - use writeCharacterStore.
 * @param {string|null} characterName
 * @returns {Object|undefined} Undefined if the character has no data yet.
 */
export function readCharacterStore(characterName) {
  if (!characterName) return undefined;
  if (keepsMemoriesPerChat(characterName)) return chatStore(characterName) ?? undefined;
  return extension_settings[MODULE_NAME]?.characters?.[characterName];
}

/**
 * Merges fields into the data object in use for a character and saves it.
 * Fields that are not named keep their value. A field set to undefined is
 * removed.
 * @param {string} characterName
 * @param {Object} fields - For example { memories } or { canon: undefined }.
 */
export function writeCharacterStore(characterName, fields) {
  if (!characterName || !fields) return;
  let store;
  if (keepsMemoriesPerChat(characterName)) {
    store = chatStore(characterName);
    if (!store) return;
    saveChatSoon();
  } else {
    const settings = extension_settings[MODULE_NAME];
    if (!settings.characters) settings.characters = {};
    store = settings.characters[characterName] ??= {};
    saveSettingsDebounced();
  }
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) delete store[field];
    else store[field] = value;
  }
}

/**
 * Replaces the whole data object in use for a character. For the schema
 * migration, which builds a new object from the old one.
 * @param {string} characterName
 * @param {Object} data
 */
export function replaceCharacterStore(characterName, data) {
  if (!characterName || !data) return;
  if (keepsMemoriesPerChat(characterName)) {
    if (!chatStore(characterName)) return;
    getContext().chatMetadata[META_KEY].characters[characterName] = data;
    saveChatSoon();
    return;
  }
  const settings = extension_settings[MODULE_NAME];
  if (!settings.characters) settings.characters = {};
  settings.characters[characterName] = data;
  saveSettingsDebounced();
}

/**
 * Removes everything in the store in use for a character: memories, entities,
 * relationship history, Perspectives & Secrets, canon and pinned arcs.
 *
 * A chat's own store is left behind empty instead of being deleted. A chat
 * without one is given the memories it produced for the shared store, and
 * that must not happen again after the user asked for them to be removed.
 * @param {string} characterName
 */
export function emptyCharacterStore(characterName) {
  if (!characterName) return;
  if (keepsMemoriesPerChat(characterName)) {
    if (!chatStore(characterName)) return;
    getContext().chatMetadata[META_KEY].characters[characterName] = {};
    saveChatSoon();
    return;
  }
  const characters = extension_settings[MODULE_NAME]?.characters;
  if (characters?.[characterName]) {
    delete characters[characterName];
    saveSettingsDebounced();
  }
}

/**
 * Remembers which store a character's data is in now and returns a check for
 * "it is in another one by now": the character was switched between per chat
 * and shared, or keeps their data per chat and the chat was left.
 *
 * Take it before loading, check it before saving, in any code that waits for
 * a model, the embedding server or the user in between. A character with a
 * shared store is never reported as moved by a chat switch, so what the model
 * found in the last exchange is still stored after the user has moved on.
 *
 * @param {string|null} characterName
 * @returns {function(): boolean}
 */
export function characterStoreGuard(characterName) {
  const perChat = keepsMemoriesPerChat(characterName);
  const left = chatSwitchGuard();
  return () => keepsMemoriesPerChat(characterName) !== perChat || (perChat && left());
}
