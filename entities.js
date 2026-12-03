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
 * What the entity panel does to an entity: change its type, merge it into
 * another, delete it. No UI code.
 *
 * An entity the user sees is a name with a type. Behind it there can be two
 * stored entities, one in the character's long-term registry and one in the
 * chat's session registry, each with an id of its own. Every operation here
 * finds the entity in each registry by name and type, applies the change in
 * both, moves the entity's state card along, saves, and refreshes the state
 * ledger in the prompt.
 *
 * listEntities - the entities of both registries as the panel shows them, one row per name and type
 * retypeEntity - changes an entity's type in both registries
 * deleteEntity - removes an entity from both registries and from the memories that mention it
 * mergeEntities - folds one entity into another in both registries
 */

import { saveSettingsDebounced } from '../../../../script.js';
import {
  loadCharacterEntityRegistry,
  saveCharacterEntityRegistry,
  loadSessionEntityRegistry,
  saveSessionEntityRegistry,
  deleteEntityById,
  mergeInRegistry,
  isMessageIndex,
} from './graph-migration.js';
import { loadCharacterMemories, saveCharacterMemories } from './longterm.js';
import { chatSwitchGuard } from './pipeline-state.js';
import { loadSessionMemories, saveSessionMemories } from './session.js';
import {
  STATE_CARD_TYPES,
  getStateCard,
  replaceStateCard,
  deleteStateCard,
  migrateStateLedgerKey,
  injectStateLedger,
} from './state-ledger.js';

const typeOf = (entity) => entity.type ?? 'unknown';
const nameKey = (name) =>
  String(name ?? '')
    .toLowerCase()
    .trim();

/** The entity with this name and type in one registry, or undefined. */
function findIn(registry, name, type) {
  const key = nameKey(name);
  return registry.find((e) => nameKey(e.name) === key && typeOf(e) === type);
}

/**
 * Loads both registries with the memories that refer to them, lets `change`
 * work on each pair, and saves everything.
 * @param {string|null} characterName - Owner of the long-term registry. Null: only the session registry exists.
 * @param {function(Array<Object>, Array<Object>): void} change - Receives (registry, memories), both mutable.
 * @returns {Promise<boolean>} False when the chat was left while saving: the
 *   caller must not go on to write to the chat that is open now.
 */
async function inBothRegistries(characterName, change) {
  const left = chatSwitchGuard();
  if (characterName) {
    const registry = loadCharacterEntityRegistry(characterName);
    const memories = loadCharacterMemories(characterName);
    change(registry, memories);
    saveCharacterEntityRegistry(characterName, registry);
    saveCharacterMemories(characterName, memories);
    saveSettingsDebounced();
  }
  const registry = loadSessionEntityRegistry();
  const memories = loadSessionMemories();
  change(registry, memories);
  // Both go into the chat's metadata before a save is awaited. Awaiting the
  // first save before writing the second would, when the chat is switched in
  // between, put this chat's session memories into the chat opened since.
  await Promise.all([saveSessionEntityRegistry(registry), saveSessionMemories(memories)]);
  return !left();
}

/** Adds a name and its aliases to an entity's aliases, skipping what it already answers to. */
function absorbNames(target, names) {
  if (!Array.isArray(target.aliases)) target.aliases = [];
  for (const name of names) {
    const key = nameKey(name);
    if (!key) continue;
    const known = nameKey(target.name) === key || target.aliases.some((a) => nameKey(a) === key);
    if (!known) target.aliases.push(name);
  }
}

/**
 * Returns the entities of the long-term and the session registry as the panel
 * shows them: one row per name and type, most recently mentioned first. The
 * same entity in both registries becomes one row with the memories of both.
 *
 * Two values say when a row was last seen, and they are different things:
 * `last_seen` is a message number in the open chat, present only when the
 * entity came up in this chat. `last_seen_ts` is the clock time of the newest
 * memory that mentions the entity, in any chat.
 *
 * @param {string|null} characterName - Character whose long-term registry is read.
 * @returns {Array<Object>} Copies: changing a row changes nothing that is stored.
 */
export function listEntities(characterName) {
  const rows = new Map();
  const longTerm = characterName ? loadCharacterEntityRegistry(characterName) : [];
  const session = loadSessionEntityRegistry();
  const inChat = new Set(session);
  for (const entity of [...longTerm, ...session]) {
    // Two entities can share a name and differ by type: a place "Hollow" and
    // a character "Hollow" are two rows.
    const key = `${nameKey(entity.name)}|${typeOf(entity)}`;
    // A message number from the long-term registry belongs to whichever chat
    // produced it, so only the session registry's is kept.
    const chatIndex =
      inChat.has(entity) && isMessageIndex(entity.last_seen) ? entity.last_seen : null;
    const row = rows.get(key);
    if (!row) {
      rows.set(key, {
        ...entity,
        memory_ids: [...(entity.memory_ids ?? [])],
        last_seen: chatIndex,
      });
      continue;
    }
    for (const id of entity.memory_ids ?? []) {
      if (!row.memory_ids.includes(id)) row.memory_ids.push(id);
    }
    if (chatIndex != null) row.last_seen = Math.max(row.last_seen ?? 0, chatIndex);
  }

  const written = new Map();
  const memories = [
    ...(characterName ? loadCharacterMemories(characterName) : []),
    ...loadSessionMemories(),
  ];
  for (const mem of memories) {
    if (mem.id && Number.isFinite(mem.ts)) written.set(mem.id, mem.ts);
  }
  for (const row of rows.values()) {
    row.last_seen_ts = Math.max(0, ...row.memory_ids.map((id) => written.get(id) ?? 0));
  }
  return [...rows.values()].sort(
    (a, b) => b.last_seen_ts - a.last_seen_ts || (b.last_seen ?? -1) - (a.last_seen ?? -1),
  );
}

/**
 * Changes the type of an entity. If an entity with the same name already has
 * the new type, the two become one.
 *
 * The state card follows the entity to its new type. A type that cannot have
 * a card (concept, unknown) drops it.
 *
 * @param {string|null} characterName
 * @param {{name: string, type: string}} entity - A row from listEntities.
 * @param {string} newType
 * @returns {Promise<void>}
 */
export async function retypeEntity(characterName, entity, newType) {
  const oldType = typeOf(entity);
  if (newType === oldType) return;

  const stillHere = await inBothRegistries(characterName, (registry, memories) => {
    const stored = findIn(registry, entity.name, oldType);
    if (!stored) return;
    const twin = findIn(registry, entity.name, newType);
    if (twin) mergeInRegistry(stored.id, twin.id, registry, memories);
    else stored.type = newType;
  });
  // The state ledger is read from the open chat. After a switch that is
  // another chat's ledger.
  if (!stillHere) return;

  // A card that already exists under the new type is the twin's and stays.
  if (getStateCard(entity.name, newType)) await deleteStateCard(entity.name, oldType);
  else await migrateStateLedgerKey(entity.name, oldType, newType);
  injectStateLedger();
}

/**
 * Deletes an entity: from both registries, from every memory that refers to
 * it, and its state card. The memories themselves stay.
 *
 * @param {string|null} characterName
 * @param {{name: string, type: string}} entity - A row from listEntities.
 * @returns {Promise<void>}
 */
export async function deleteEntity(characterName, entity) {
  const type = typeOf(entity);
  const stillHere = await inBothRegistries(characterName, (registry, memories) => {
    const stored = findIn(registry, entity.name, type);
    if (stored) deleteEntityById(stored.id, registry, memories);
  });
  if (!stillHere) return;
  await deleteStateCard(entity.name, type);
  injectStateLedger();
}

/**
 * Folds one entity into another. The source's name and aliases become
 * aliases of the target, so later mentions of the old name resolve to the
 * target. The source's memories now refer to the target.
 *
 * In a registry that holds the source and not the target, the source is
 * renamed and retyped into the target, so the two registries agree on what
 * the entity is called.
 *
 * One state card survives, under the target. With two cards `keepCard` says
 * which. A target type that cannot have a card drops both.
 *
 * @param {string|null} characterName
 * @param {{name: string, type: string, aliases?: string[]}} source - The row that disappears.
 * @param {{name: string, type: string}} target - The row that stays.
 * @param {'source'|'target'} [keepCard='target'] - Whose state card to keep when both have one.
 * @returns {Promise<void>}
 */
export async function mergeEntities(characterName, source, target, keepCard = 'target') {
  const sourceType = typeOf(source);
  const targetType = typeOf(target);
  if (nameKey(source.name) === nameKey(target.name) && sourceType === targetType) return;

  const stillHere = await inBothRegistries(characterName, (registry, memories) => {
    const from = findIn(registry, source.name, sourceType);
    const into = findIn(registry, target.name, targetType);
    if (from && into) {
      mergeInRegistry(from.id, into.id, registry, memories);
    } else if (from) {
      const oldName = from.name;
      from.name = target.name;
      from.type = targetType;
      absorbNames(from, [oldName]);
    } else if (into) {
      // The old name is unknown to this registry. Teach it, so the next
      // mention does not create the source again here.
      absorbNames(into, [source.name, ...(source.aliases ?? [])]);
    }
  });
  if (!stillHere) return;

  const sourceCard = getStateCard(source.name, sourceType);
  const targetCard = getStateCard(target.name, targetType);
  const survivor = keepCard === 'source' ? (sourceCard ?? targetCard) : (targetCard ?? sourceCard);
  if (sourceCard) await deleteStateCard(source.name, sourceType);
  if (!STATE_CARD_TYPES.has(targetType)) {
    if (targetCard) await deleteStateCard(target.name, targetType);
  } else if (survivor && survivor !== targetCard) {
    await replaceStateCard(target.name, targetType, survivor);
  }
  injectStateLedger();
}
