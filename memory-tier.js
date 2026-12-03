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
 * What the long-term and the session tier do the same way. Each tier keeps
 * its own storage, prompts, merge rules and limits, and hands them to the
 * functions here. A step that lives here is fixed once for both tiers.
 *
 * verifyCandidates        - quality filter and duplicate check for newly extracted memories, and the
 *                           decision about each one that resembles a stored memory
 * linkSupersessions       - retires the memories that new ones replace and links each pair
 * applyConfirmations      - confidence boost for memories read again, slow decay for the others
 * retiredPoolAfter        - the retired list after a pass, with its cap
 * linkEntities            - resolves the entity names of new memories and reconciles the registry
 * consolidationThresholds - per-type consolidation thresholds from the settings
 * consolidateTier         - the consolidation pass
 */

import { generateMemoryExtract } from './generate.js';
import { MAX_RETIRED_POOL } from './constants.js';
import { resolveEntityNames, reconcileEntityRegistry } from './graph-migration.js';
import { buildSupersessionConfirmPrompt } from './prompts.js';
import { batchVerify, countAsRepeat, dropNearDuplicates, getEmbeddingBatch } from './embeddings.js';
import {
  reconcileTypeEntries,
  sortByTimeline,
  trimByPriority,
  snapshotForUserEdits,
  carryOverUserEdits,
} from './memory-utils.js';
import { smLog } from './logging.js';

const normalized = (content) =>
  String(content || '')
    .toLowerCase()
    .trim();

// ---- Verification -------------------------------------------------------

/**
 * Asks the model about every pair batchVerify could not settle: a new memory
 * that resembles a stored one of its type and has no state-change marker
 * (method B). SAME drops the new memory and confirms the stored one, UPDATE
 * makes it a supersession, INDEPENDENT stores it.
 *
 * Runs sequentially - Ollama serializes requests anyway and parallel calls
 * risk OOM on 8GB VRAM.
 *
 * @param {{passed: Set<string>, superseded: Map<string, string>, confirmed: Set<string>, uncertain: Array}} result -
 *   A batchVerify result; changed in place.
 */
async function askAboutSimilarPairs(result) {
  const { superseded, uncertain } = result;
  for (const pair of uncertain) {
    // Skip if a pattern already resolved this candidate as a supersession.
    if (superseded.has(pair.candText)) continue;
    let answer = '';
    try {
      const prompt = buildSupersessionConfirmPrompt(pair.candObj.content, pair.existingContent);
      const raw = await generateMemoryExtract(prompt, {
        responseLength: 20,
        task: 'supersession',
        quick: true,
      });
      answer = raw
        .trim()
        .toUpperCase()
        .split(/\s/)[0]
        .replace(/[^A-Z]/g, '');
    } catch (err) {
      // Non-fatal: the pair is settled without the model's answer, below.
      smLog(
        `[SmartMemory] Method B confirmation failed for "${pair.candText.slice(0, 60)}": ${err.message}`,
      );
    }

    if (answer === 'UPDATE') {
      superseded.set(pair.candText, pair.existingId);
      smLog(
        `[SmartMemory] Method B supersession: "${pair.candObj.content.slice(0, 60)}" replaces id ${pair.existingId}`,
      );
    } else if (answer === 'SAME' || (answer !== 'INDEPENDENT' && pair.nearDuplicate)) {
      // The stored memory again in other words. Without a usable answer that
      // is assumed only for a pair that scored as a duplicate; a same-topic
      // pair is then stored as a new memory, as INDEPENDENT is.
      countAsRepeat(result, pair);
      smLog(
        `[SmartMemory] Method B repeat: "${pair.candObj.content.slice(0, 60)}" restates id ${pair.existingId}`,
      );
    }
  }
}

/**
 * Filters newly extracted memories against the stored ones: drops entries
 * that fail the tier's quality rules, exact repeats within the answer and
 * near-duplicates of stored memories, and identifies supersessions
 * (state-change updates that should retire a stored memory).
 *
 * All texts are embedded in a single batch API call so the embedding model
 * only needs to load once per verification pass rather than once per
 * candidate. Falls back to word overlap when embeddings are unavailable.
 *
 * @param {Array} candidates - Newly extracted memory objects.
 * @param {Array} existing - Active (non-retired) memories of the tier.
 * @param {object} rules - The tier's rules.
 * @param {number} rules.minLength - Shortest content that is kept.
 * @param {number} rules.maxLength - Longest content that is kept.
 * @param {string[]} [rules.bannedPhrases] - Lowercase phrases that mark a guess, not a fact.
 * @param {boolean} [rules.askModel=false] - Ask the model about a new memory that resembles a stored
 *   one (one short call per pair). Without it such a memory is stored, unless it scored as a duplicate.
 * @returns {Promise<{verified: Array, superseded: Map<string, string>, confirmed: Set<string>}>}
 *   verified   - Candidates that passed and should be added.
 *   superseded - Map from candidate content (lowercase) to the id of the stored memory it replaces.
 *   confirmed  - Ids of stored memories that were extracted again this pass (still true).
 */
export async function verifyCandidates(
  candidates,
  existing,
  { minLength, maxLength, bannedPhrases = [], askModel = false },
) {
  const nothing = () => ({ verified: [], superseded: new Map(), confirmed: new Set() });
  if (!Array.isArray(candidates) || candidates.length === 0) return nothing();

  // Apply quality filters before embedding - no point embedding entries we'll discard.
  const seen = new Set();
  const filtered = candidates.filter((mem) => {
    const text = String(mem.content || '').trim();
    if (text.length < minLength || text.length > maxLength) return false;
    const lower = text.toLowerCase();
    if (bannedPhrases.some((p) => lower.includes(p))) return false;
    const key = `${mem.type}|${lower}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (filtered.length === 0) return nothing();

  // Batch-embed all candidates and existing memories in one API call.
  const result = await batchVerify(filtered, existing);
  if (askModel) await askAboutSimilarPairs(result);
  else dropNearDuplicates(result);

  const verified = filtered.filter((m) => result.passed.has(normalized(m.content)));
  return { verified, superseded: result.superseded, confirmed: result.confirmed };
}

// ---- After the merge ------------------------------------------------------

/**
 * Applies the supersessions verification found. For each new memory that
 * replaces a stored one: the stored memory is retired (superseded_by,
 * valid_to) and the new one is linked back to it (supersedes, valid_from).
 *
 * @param {Array} merged - The active set after the merge: stored memories and accepted new ones.
 * @param {Array} active - The active memories as loaded.
 * @param {Map<string, string>} supersessionMap - From verifyCandidates.
 * @param {number} messageIndex - The point in the chat where the change was read.
 * @param {string} label - Start of the log line.
 * @returns {Set<string>} Ids of the memories retired by this call. They are still in `merged`.
 */
export function linkSupersessions(merged, active, supersessionMap, messageIndex, label) {
  const newlyRetiredIds = new Set();
  for (const [candText, oldId] of supersessionMap) {
    // The new memory in the merged set. It is missing when the merge did not take it.
    const newMem = merged.find((m) => normalized(m.content) === candText);
    // The stored memory in the active set (it may not be in merged if evicted).
    const oldMem = active.find((m) => m.id === oldId);

    // Guard: newMem must be a different object with different content.
    // merged includes both stored memories and new candidates, so find()
    // could return the stored memory when content strings match - which
    // would make a memory retire itself.
    if (
      newMem &&
      oldMem &&
      !oldMem.superseded_by &&
      newMem.id !== oldMem.id &&
      normalized(newMem.content) !== normalized(oldMem.content)
    ) {
      // Link new -> old.
      if (!newMem.supersedes) newMem.supersedes = [];
      if (!newMem.supersedes.includes(oldId)) newMem.supersedes.push(oldId);
      newMem.valid_from = newMem.valid_from ?? messageIndex;

      // Retire old memory.
      oldMem.superseded_by = newMem.id;
      oldMem.valid_to = messageIndex;
      newlyRetiredIds.add(oldId);

      smLog(
        `[SmartMemory] ${label}: "${oldMem.content.slice(0, 60)}" retired by "${newMem.content.slice(0, 60)}"`,
      );
    }
  }
  return newlyRetiredIds;
}

// A memory that has gone this many passes without being read again starts
// to lose confidence.
const DECAY_THRESHOLD = 10;

/**
 * The confidence pass. A memory the model extracted again this pass gets a
 * small confidence boost and its unconfirmed counter reset. Every other
 * memory counts one more unconfirmed pass, and once that count reaches the
 * threshold its confidence drops a little each pass. Importance does not
 * decay - only confidence (recall freshness) does, so impactful memories
 * stay prioritised even as they fade.
 *
 * Pass an empty list for a pass whose answer could not be read: such an
 * answer says nothing about the stored memories.
 *
 * @param {Array} active - Active memories; changed in place.
 * @param {Set<string>} confirmedIds - From verifyCandidates.
 */
export function applyConfirmations(active, confirmedIds) {
  const now = Date.now();
  for (const mem of active) {
    if (confirmedIds.has(mem.id)) {
      mem.last_confirmed_ts = now;
      mem.confidence = Math.min(1.0, (mem.confidence ?? 1.0) + 0.05);
      mem.unconfirmed_since = 0;
    } else {
      mem.unconfirmed_since = (mem.unconfirmed_since ?? 0) + 1;
      if (mem.unconfirmed_since >= DECAY_THRESHOLD) {
        mem.confidence = Math.max(0.3, (mem.confidence ?? 1.0) - 0.02);
      }
    }
  }
}

/**
 * The retired list after a pass: what was retired before plus the memories
 * this pass retired. Capped so it does not grow without bound when
 * consolidation is off; the oldest entries go first.
 *
 * @param {Array} retired - Retired memories as loaded.
 * @param {Array} active - Active memories as loaded.
 * @param {Set<string>} newlyRetiredIds - From linkSupersessions.
 * @returns {Array}
 */
export function retiredPoolAfter(retired, active, newlyRetiredIds) {
  const pool = [...retired, ...active.filter((m) => newlyRetiredIds.has(m.id))];
  return pool.length > MAX_RETIRED_POOL ? pool.slice(pool.length - MAX_RETIRED_POOL) : pool;
}

/**
 * Resolves the entity names new memories carried through the pipeline
 * (_raw_entity_names) to registry ids, then reconciles the registry with the
 * list. The reconcile runs after every extraction pass, not only after
 * consolidation: local models often leave the :entity= tag out even when the
 * entity is named in the memory, and the substring pass links those at once.
 *
 * @param {Array} memories - The active memories after the pass; changed in place.
 * @param {number} messageIndex - The point in the chat the pass read up to.
 * @param {Array} registry - The tier's entity registry; changed in place.
 * @returns {boolean} True when the registry has entries and must be saved.
 */
export function linkEntities(memories, messageIndex, registry) {
  for (const mem of memories) {
    if (Array.isArray(mem._raw_entity_names)) {
      resolveEntityNames(mem, mem._raw_entity_names, messageIndex, registry);
    }
  }
  if (registry.length === 0) return false;
  reconcileEntityRegistry(registry, memories);
  return true;
}

// ---- Consolidation ------------------------------------------------------

/**
 * Per-type consolidation thresholds: how many unprocessed entries of a type
 * must accumulate before consolidation fires for that type. Read from the
 * settings, never below 2.
 *
 * @param {object} settings - Extension settings object.
 * @param {string} prefix - Settings key without the type, e.g. 'session_consolidation_threshold_'.
 * @param {Object<string, number>} defaults - Threshold per type when the setting is absent.
 * @returns {Object<string, number>}
 */
export function consolidationThresholds(settings, prefix, defaults) {
  return Object.fromEntries(
    Object.entries(defaults).map(([type, fallback]) => [
      type,
      Math.max(2, settings[`${prefix}${type}`] ?? fallback),
    ]),
  );
}

/**
 * The newest source range among a list of memories, with the chat it is in.
 * @param {Array} memories
 * @returns {{range: number[], chatId: string|null}|null}
 */
function newestSource(memories) {
  let newest = null;
  for (const mem of memories) {
    const ranges = mem.source_messages;
    if (!Array.isArray(ranges) || ranges.length === 0) continue;
    const last = ranges[ranges.length - 1];
    if (!newest || last[1] > newest.range[1]) {
      newest = { range: last, chatId: mem.source_chat_id ?? null };
    }
  }
  return newest;
}

/**
 * Runs a consolidation pass on one tier.
 *
 * Maintains a stable consolidated base per memory type. When enough
 * unprocessed entries accumulate for a given type, the model evaluates only
 * that batch against the base for that type - it may drop duplicates, fold
 * new details into existing base entries, or add genuinely new entries. The
 * base itself is never rewritten, only extended.
 *
 * Fires per type independently - a burst of new entries of one type does not
 * trigger consolidation of another.
 *
 * @param {object} tier - The tier's storage, prompt and limits.
 * @param {string} tier.name - For log lines.
 * @param {string[]} tier.types - The tier's memory types.
 * @param {Object<string, number>} tier.thresholds - From consolidationThresholds.
 * @param {function(): Array} tier.load - Returns the stored memories.
 * @param {function(Array): (void|Promise<void>)} tier.save - Stores the memories.
 * @param {function(): Array} tier.loadRegistry - Returns the tier's entity registry.
 * @param {function(Array): (void|Promise<void>)} tier.saveRegistry - Stores the registry.
 * @param {function(Array): string} tier.format - Memories as lines for the prompt.
 * @param {function(string, string, string): string} tier.buildPrompt - (type, baseText, batchText) to prompt.
 * @param {string} tier.task - Label of the model call.
 * @param {function(string): Array} tier.parse - The model's answer as memory objects.
 * @param {number} tier.matchThreshold - Similarity above which an answer line is a stored memory, reworded.
 * @param {number} tier.max - Cap on active memories.
 * @param {boolean} [tier.sourceChat=false] - Memories record the chat they were read in (source_chat_id).
 * @param {boolean} [force=false] - Consolidate all types regardless of threshold. Used by the
 *   catch-up final pass to flush entries that never reached the threshold.
 * @param {Function|null} [abortCheck] - Zero-arg function; when it returns true the write is skipped
 *   (the chat was left).
 * @returns {Promise<number>} Number of memories removed by consolidation (0 on no change or failure).
 */
export async function consolidateTier(tier, force = false, abortCheck = null) {
  const memories = tier.load();
  // Keeps panel edits made during the model calls (see carryOverUserEdits).
  const loadedState = snapshotForUserEdits(memories);
  let totalRemoved = 0;
  let dirty = false;

  for (const type of tier.types) {
    // Exclude retired memories from consolidation - they've already been
    // replaced and should not be re-evaluated or re-injected.
    const base = memories.filter((m) => m.type === type && m.consolidated && !m.superseded_by);
    const unprocessed = memories.filter(
      (m) => m.type === type && !m.consolidated && !m.superseded_by,
    );

    if (!force && unprocessed.length < tier.thresholds[type]) continue;
    if (unprocessed.length === 0) continue;

    try {
      const response = await generateMemoryExtract(
        tier.buildPrompt(type, tier.format(base), tier.format(unprocessed)),
        {
          responseLength: Math.max(400, (base.length + unprocessed.length) * 60),
          task: tier.task,
        },
      );

      smLog(`[SmartMemory] ${tier.name} consolidation response for [${type}]:`, response);

      if (!response || response.trim().toUpperCase() === 'NONE') {
        // Model found nothing to add - mark unprocessed as consolidated as-is.
        unprocessed.forEach((m) => (m.consolidated = true));
        dirty = true;
        continue;
      }

      // Parse the model's output - these are the entries to add/update in the
      // base. All of them count as consolidated: they have been through the process.
      const promoted = tier.parse(response).map((m) => ({ ...m, consolidated: true }));

      // Reconcile promoted entries with the base and the batch, so that a
      // line which is a stored memory (as it was, or reworded) stays that
      // memory instead of being appended as a new one.
      const reconciledType = await reconcileTypeEntries(
        base,
        promoted,
        tier.matchThreshold,
        [...base, ...unprocessed],
        getEmbeddingBatch,
      );

      // A line written from several entries that resembles none of them
      // closely still came from this batch: it gets the batch's newest
      // source range, so that the memory can be traced at all.
      const newest = newestSource(unprocessed);
      if (newest) {
        for (const entry of reconciledType) {
          if (entry.source_messages?.length) continue;
          entry.source_messages = [newest.range];
          if (tier.sourceChat) entry.source_chat_id = newest.chatId;
        }
      }

      // Replace this type's active entries. Other types are untouched, and so
      // are this type's retired entries: they are not part of base or
      // unprocessed, so leaving them out here would delete the history of what
      // each memory replaced.
      const untouched = memories.filter((m) => m.type !== type || m.superseded_by);
      memories.splice(0, memories.length, ...untouched, ...reconciledType);

      const removed = Math.max(0, base.length + unprocessed.length - reconciledType.length);
      totalRemoved += removed;
      dirty = true;

      smLog(
        `[SmartMemory] ${tier.name} [${type}] consolidation: ${unprocessed.length} unprocessed -> ${promoted.length} promoted. Base: ${base.length}. Removed: ${removed}.`,
      );
    } catch (err) {
      console.error(`[SmartMemory] ${tier.name} consolidation failed for type [${type}]:`, err);
      // On failure, mark unprocessed as consolidated so they don't block future passes.
      // Set dirty before the forEach so a mid-loop error still triggers the save.
      dirty = true;
      unprocessed.forEach((m) => (m.consolidated = true));
    }
  }

  // The cap applies to active memories only. Retired entries are history and
  // have their own cap: counting them here would push live memories out to
  // make room for entries that are never injected.
  const finalMemories = [
    ...sortByTimeline(
      trimByPriority(
        memories.filter((m) => !m.superseded_by),
        tier.max,
      ),
    ),
    ...memories.filter((m) => m.superseded_by).slice(-MAX_RETIRED_POOL),
  ];
  if (!dirty && finalMemories.length === memories.length) return totalRemoved;
  if (abortCheck?.()) return totalRemoved;

  // The registry links memories by id. Entries that were merged away or
  // trimmed leave stale ids behind; reconcileEntityRegistry prunes those and
  // links new entries by name.
  const registry = tier.loadRegistry();
  const hasRegistry = registry.length > 0;
  if (hasRegistry) reconcileEntityRegistry(registry, finalMemories);
  const toSave = carryOverUserEdits(loadedState, tier.load(), finalMemories);

  // Both saves are started before either is awaited. Each writes into the
  // open chat's metadata when it is called; awaiting the first one before
  // calling the second would let a chat switch in between send the second
  // write to the chat opened since.
  await Promise.all([hasRegistry ? tier.saveRegistry(registry) : null, tier.save(toSave)]);

  return totalRemoved;
}
