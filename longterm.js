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
 * Long-term memory: per-character persistent facts stored in extension_settings.
 *
 * Memories survive across all sessions and are injected at the start of every
 * new chat with the same character. The read-only flag in chatMetadata suppresses
 * extraction for a specific chat while keeping injection active.
 *
 * loadCharacterMemories       - returns the stored memory array for a character
 * saveCharacterMemories       - persists the memory array for a character
 * deleteCharacterMemory       - deletes one memory with everything that refers to it, and re-injects
 * clearCharacterMemories      - deletes all memories for a character
 * formatMemoriesForPrompt     - formats the memory array as [type] content lines
 * extractAndStoreMemories     - runs extraction against recent messages and merges results;
 *                               also populates activation triggers and relationship deltas
 * consolidateMemories         - evaluates unprocessed entries against the stable consolidated base per type
 * injectMemories              - pushes memories into the prompt via setExtensionPrompt;
 *                               memories whose triggers match the current turn are injected a second
 *                               time into PROMPT_KEY_TRIGGERED closer to the prompt
 * loadRelationshipHistory     - returns the relationship history map for a character
 * saveRelationshipHistory     - persists the relationship history map for a character
 * clearRelationshipHistory    - deletes the relationship history for a character
 * injectRelationshipHistory   - pushes relevant relationship state into the prompt via PROMPT_KEY_RELATIONSHIPS
 * isReadOnly                  - returns whether the current chat is in read-only mode
 * setReadOnly                 - sets the read-only flag and saves chatMetadata
 * getReadOnlyStartIndex       - returns the chat index at which read-only mode was last enabled
 * setReadOnlyStartIndex       - stores or clears the read-only window start index (also stores/clears readOnlyStartTime)
 * getReadOnlyStartTime        - returns the Unix ms timestamp at which read-only mode was last enabled
 *
 * Internal helpers (not exported):
 * shouldInjectMemory          - returns 'full' or 'secondhand' based on witnessed_by vs responding character
 */

import {
  setExtensionPrompt,
  extension_prompt_types,
  extension_prompt_roles,
  saveSettingsDebounced,
  getCurrentChatId,
} from '../../../../script.js';
import { generateMemoryExtract } from './generate.js';
import { getContext, extension_settings } from '../../../extensions.js';
import {
  estimateTokens,
  MODULE_NAME,
  PROMPT_KEY_LONG,
  PROMPT_KEY_TRIGGERED,
  PROMPT_KEY_RELATIONSHIPS,
  MEMORY_TYPES,
  META_KEY,
  MAX_RETIRED_POOL,
  EXTRACTION_MAX_CHARS,
} from './constants.js';
import {
  applyGraphDefaults,
  loadCharacterEntityRegistry,
  saveCharacterEntityRegistry,
  resolveEntityNames,
  reconcileEntityRegistry,
} from './graph-migration.js';
import {
  buildExtractionPrompt,
  buildLongtermConsolidationPrompt,
  buildSupersessionConfirmPrompt,
  buildRelationshipDeltaPrompt,
} from './prompts.js';
import {
  parseExtractionOutput,
  parseRelationshipDeltaResponse,
  formatChatExcerpt,
  fillTemplate,
} from './parsers.js';
import {
  prioritizeMemories,
  hybridPrioritize,
  extractTurnEntityMentions,
  reconcileTypeEntries,
  selectProtectedMemories,
  sortByTimeline,
  trimByPriority,
  keywordSet,
  snapshotForUserEdits,
  carryOverUserEdits,
  getInjectBudget,
  sourceRange,
  removeMemoryAt,
} from './memory-utils.js';
import { generateTriggersForMemories } from './triggers.js';
import { batchVerify, countAsRepeat, getEmbeddingBatch, getHardwareProfile } from './embeddings.js';
import { splitWords } from './similarity.js';
import { smLog } from './logging.js';
import { invalidateUnifiedCache } from './unified-inject.js';
import { MACRO_NAMES, setMacroContent, isMacroActive } from './macros.js';
import { getSceneParticipants } from './scenes.js';
import { reportTierTrimStats } from './trim-stats.js';

// Maximum new entries accepted per type per extraction pass.
// Profile B (hosted) uses a higher cap because hosted models extract more
// reliably and rarely over-fire on a single type the way small local models can.
function maxNewPerType() {
  return getHardwareProfile() === 'b' ? 4 : 2;
}

function incomingPriorityScore(mem) {
  const typeBonus =
    mem.type === 'relationship'
      ? 30
      : mem.type === 'fact'
        ? 20
        : mem.type === 'preference'
          ? 10
          : 0;
  return (mem.importance ?? 2) * 100 + typeBonus + (mem.ts ?? 0) / 1e13;
}

/**
 * Filters a list of candidate memories against existing ones, removing
 * near-duplicates and entries that fail basic quality checks. Identifies
 * supersessions (state-change updates that should retire an existing memory).
 *
 * All texts are embedded in a single batch API call so nomic-embed-text only
 * needs to load once per verification pass rather than once per candidate.
 * Falls back to Jaccard word-overlap when embeddings are unavailable.
 *
 * @param {Array} candidates - Newly extracted memory objects to evaluate.
 * @param {Array} existing   - Active (non-retired) memories to compare against.
 * @returns {Promise<{verified: Array, superseded: Map<string, string>, confirmed: Set<string>}>}
 *   verified  - Candidates that passed dedup and should be added.
 *   superseded - Map from candidate content (lowercase) to the id of the
 *                existing memory it replaces.
 *   confirmed  - Set of existing memory ids re-extracted this pass (still true).
 */
async function verifyLongtermCandidates(candidates, existing) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { verified: [], superseded: new Map(), confirmed: new Set() };
  }

  const bannedPhrases = ['maybe', 'might be', 'possibly', 'i think', 'perhaps', 'seems like'];
  const seen = new Set();

  // Apply quality filters before embedding - no point embedding entries we'll discard.
  const filtered = candidates.filter((mem) => {
    const text = String(mem.content || '').trim();
    if (text.length < 8 || text.length > 280) return false;
    const lower = text.toLowerCase();
    if (bannedPhrases.some((p) => lower.includes(p))) return false;
    const key = `${mem.type}|${lower}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (filtered.length === 0) return { verified: [], superseded: new Map(), confirmed: new Set() };

  // Batch-embed all candidates and existing memories in one API call.
  const result = await batchVerify(filtered, existing);
  const { passed, superseded, confirmed, uncertain } = result;

  // Method B: for pairs that scored above the same-topic threshold but had no
  // state-change pattern, ask the model directly. Runs sequentially - Ollama
  // serializes requests anyway and parallel calls risk OOM on 8GB VRAM.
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

  const verified = filtered.filter((m) =>
    passed.has(
      String(m.content || '')
        .toLowerCase()
        .trim(),
    ),
  );
  return { verified, superseded, confirmed };
}

// ---- Storage helpers ----------------------------------------------------

/**
 * Returns the memory array for a character, or an empty array if none exist.
 * Migrates legacy entries (no consolidated flag) to consolidated: true on load
 * so existing memories are treated as the stable base.
 * @param {string} characterName
 * @returns {Array<{type: string, content: string, ts: number, consolidated: boolean}>}
 */
export function loadCharacterMemories(characterName) {
  if (!characterName) return [];
  const chars = extension_settings[MODULE_NAME].characters;
  const memories = chars?.[characterName]?.memories ?? [];
  // Migrate: entries without the consolidated flag are pre-existing stable memories.
  // Entries without an importance score default to 2 (medium).
  // applyGraphDefaults is a safety net for entries that predate the one-shot
  // migration pass. It is non-destructive and only generates a new id when one
  // is truly absent (e.g. a rollback/downgrade scenario).
  return memories.map((m) =>
    applyGraphDefaults({
      ...m,
      consolidated: m.consolidated ?? true,
      importance: m.importance ?? 2,
      expiration: m.expiration ?? 'permanent',
      confidence: m.confidence ?? 0.7,
      persona_relevance: m.persona_relevance ?? (m.type === 'relationship' ? 3 : 1),
      intimacy_relevance: m.intimacy_relevance ?? (m.type === 'preference' ? 3 : 1),
      retrieval_count: m.retrieval_count ?? 0,
      // Fall back to 0 (not Date.now()) when both fields are absent so legacy
      // entries don't receive an artificial recency boost in memoryUtilityScore.
      last_confirmed_ts: m.last_confirmed_ts ?? m.ts ?? 0,
    }),
  );
}

/**
 * Persists the memory array for a character into extension_settings.
 * Caller must call saveSettingsDebounced() afterwards.
 * @param {string} characterName
 * @param {Array<{type: string, content: string, ts: number}>} memories
 */
export function saveCharacterMemories(characterName, memories) {
  if (!characterName || !Array.isArray(memories)) return;
  if (!extension_settings[MODULE_NAME].characters) {
    extension_settings[MODULE_NAME].characters = {};
  }
  // Spread the existing character object so the entity registry and any other
  // fields stored alongside memories (e.g. entities, canon) are preserved.
  const existing = extension_settings[MODULE_NAME].characters[characterName] ?? {};
  extension_settings[MODULE_NAME].characters[characterName] = {
    ...existing,
    memories,
    lastUpdated: Date.now(),
  };
}

/**
 * Deletes one of a character's long-term memories, cleans up what referred
 * to it, saves, and takes it out of the prompt.
 * @param {string} characterName
 * @param {string} memoryId
 * @returns {Promise<boolean>} False if the character has no memory with that id.
 */
export async function deleteCharacterMemory(characterName, memoryId) {
  if (!characterName || !memoryId) return false;
  const memories = loadCharacterMemories(characterName);
  const registry = loadCharacterEntityRegistry(characterName);
  const index = memories.findIndex((m) => m.id === memoryId);
  if (!removeMemoryAt(memories, index, registry)) return false;
  saveCharacterMemories(characterName, memories);
  saveCharacterEntityRegistry(characterName, registry);
  saveSettingsDebounced();
  await injectMemories(characterName);
  return true;
}

/**
 * Removes all stored memories for a character.
 * Caller must call saveSettingsDebounced() afterwards.
 * @param {string} characterName
 */
export function clearCharacterMemories(characterName) {
  if (!characterName) return;
  if (extension_settings[MODULE_NAME].characters?.[characterName]) {
    delete extension_settings[MODULE_NAME].characters[characterName];
  }
}

// ---- Relationship history storage ---------------------------------------

/**
 * Returns the relationship history map for a character, or an empty object
 * if none exists yet. Keys are "subject→target" strings; values are
 * { descriptors: string[], magnitude: string, updatedAt: number }.
 * @param {string} characterName
 * @returns {Object}
 */
export function loadRelationshipHistory(characterName) {
  if (!characterName) return {};
  const raw =
    extension_settings[MODULE_NAME].characters?.[characterName]?.relationship_history ?? {};
  // Normalize entries still in the old flat format { descriptors: string[], magnitude: string }
  // to the current per-descriptor format { descriptors: Array<{word, magnitude}> }.
  // This is a read-time safety net in case the schema migration did not run yet.
  const normalized = {};
  for (const [key, state] of Object.entries(raw)) {
    const descs = state.descriptors ?? [];
    if (descs.length > 0 && typeof descs[0] === 'string') {
      const fallbackMag = state.magnitude ?? 'medium';
      normalized[key] = {
        descriptors: descs.map((w) => ({ word: w, magnitude: fallbackMag })),
        updatedAt: state.updatedAt ?? Date.now(),
      };
    } else {
      normalized[key] = state;
    }
  }
  return normalized;
}

/**
 * Persists a relationship history map for a character into extension_settings.
 * Caller must call saveSettingsDebounced() afterwards.
 * @param {string} characterName
 * @param {Object} history - Map of "subject→target" keys to state objects.
 */
export function saveRelationshipHistory(characterName, history) {
  if (!characterName || typeof history !== 'object') return;
  if (!extension_settings[MODULE_NAME].characters) {
    extension_settings[MODULE_NAME].characters = {};
  }
  const existing = extension_settings[MODULE_NAME].characters[characterName] ?? {};
  extension_settings[MODULE_NAME].characters[characterName] = {
    ...existing,
    relationship_history: history,
  };
}

/**
 * Removes the relationship history for a character from extension_settings.
 * Caller must call saveSettingsDebounced() afterwards.
 * @param {string} characterName
 */
export function clearRelationshipHistory(characterName) {
  if (!characterName) return;
  const char = extension_settings[MODULE_NAME].characters?.[characterName];
  if (char) delete char.relationship_history;
}

// ---- Formatting ---------------------------------------------------------

/**
 * Formats the memory array into [type] content lines for prompt injection
 * or for passing to the extraction prompt as existing context.
 * @param {Array<{type: string, content: string}>} memories
 * @returns {string}
 */
export function formatMemoriesForPrompt(memories) {
  if (!memories || memories.length === 0) return '';
  return sortByTimeline(memories)
    .map((m) => `[${m.type}] ${m.content}`)
    .join('\n');
}

// ---- Extraction ---------------------------------------------------------

/**
 * Merges new memories into the existing set, skipping near-duplicates and
 * trimming to the configured maximum.
 *
 * Duplicate detection uses word-overlap (Jaccard-like): if more than 70% of
 * the words in the new memory also appear in an existing memory, it is
 * considered a duplicate and dropped. This is intentionally conservative -
 * false negatives (keeping a near-duplicate) are less harmful than false
 * positives (discarding genuinely new information).
 *
 * When the merged total exceeds maxTotal, the oldest entries are dropped
 * (splice from the front) to keep the most recent memories.
 *
 * @param {Array} existing - Currently stored memories.
 * @param {Array} incoming - Newly extracted memories to merge in.
 * @param {number} maxTotal - Hard cap on the total number of memories to keep.
 * @returns {Array} The merged memory array.
 */
/**
 * Merges new memories into the existing set with two layers of churn control:
 *
 * 1. Per-type extraction cap: at most maxNewPerType() entries per type are
 *    accepted per pass (2 on Profile A, 4 on Profile B). Prevents a burst of
 *    similar events from flooding one type while the rest accumulate normally.
 *
 * 2. Per-type storage cap: derived from maxTotal / number of types (rounded up).
 *    When a new entry would push a type over its cap, the lowest-priority entry
 *    of that type is evicted first so the total stays balanced. Cloud users who
 *    raise maxTotal get proportionally larger per-type budgets automatically.
 *
 * @param {Array} existing - Currently stored memories.
 * @param {Array} incoming - Newly extracted memories (already deduped by verifyLongtermCandidates).
 * @param {number} maxTotal - Hard cap on total stored memories (from settings).
 * @returns {Array} The merged memory array.
 */
function mergeMemories(existing, incoming, maxTotal) {
  const merged = [...existing];

  // Per-type cap derived from the overall max - equal split across all types.
  // At 25 total -> 7 per type (ceil(25/4)), at 50 -> 13, at 100 -> 25.
  const perTypeCap = Math.ceil(maxTotal / MEMORY_TYPES.length);

  // Track how many new entries we've accepted per type this pass.
  const addedPerType = new Map();

  // Sort incoming by priority so when we hit the per-type cap we keep the best.
  const sorted = [...incoming].sort((a, b) => incomingPriorityScore(b) - incomingPriorityScore(a));

  for (const mem of sorted) {
    const typeAdded = addedPerType.get(mem.type) ?? 0;
    if (typeAdded >= maxNewPerType()) continue;

    // If this type is already at the per-type storage cap, evict the
    // lowest-priority existing entry of this type before adding the new one -
    // but only if the new entry actually outscores the one we'd displace.
    // Without this guard a burst of low-priority new entries could displace
    // high-priority existing ones that are far more valuable to keep.
    const typeEntries = merged.filter((m) => m.type === mem.type);
    if (typeEntries.length >= perTypeCap) {
      const prioritized = prioritizeMemories(typeEntries);
      // Last entry in prioritized is lowest priority.
      const toEvict = prioritized[prioritized.length - 1];
      if (incomingPriorityScore(mem) <= incomingPriorityScore(toEvict)) continue;
      const evictIdx = merged.findIndex(
        (m) => m.type === toEvict.type && m.content === toEvict.content,
      );
      if (evictIdx >= 0) merged.splice(evictIdx, 1);
    }

    merged.push(mem);
    addedPerType.set(mem.type, typeAdded + 1);
  }

  // Final safety trim to maxTotal in case types were already over cap before
  // this pass (e.g. migrating from an older version without the cap).
  if (merged.length > maxTotal) {
    const prioritized = prioritizeMemories(merged);
    merged.splice(0, merged.length, ...prioritized);
    merged.splice(maxTotal);
  }

  return merged;
}

/**
 * Extracts memorable facts from recent chat messages via the model and merges
 * them into the character's stored memories. Safe to fire-and-forget.
 * @param {string} characterName
 * @param {Array} recentMessages - Last N message objects from context.chat.
 * @returns {Promise<number>} Count of new memories added (0 on failure or nothing found).
 */
export async function extractAndStoreMemories(characterName, recentMessages, statusFn = null) {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.longterm_enabled || !characterName) return 0;

  try {
    const chatHistory = formatChatExcerpt(recentMessages, EXTRACTION_MAX_CHARS);

    if (!chatHistory.trim()) return 0;

    // Where these messages sit in the chat, and which chat that is. Read now:
    // by the time the model answers, the user may have opened another chat.
    const sourceMessages = sourceRange(getContext().chat, recentMessages);
    const sourceChatId = getCurrentChatId() ?? null;

    const existingMemories = loadCharacterMemories(characterName);
    // What the list looked like when this pass loaded it, so that edits made
    // in the panel while the model is working are not overwritten at save.
    const loadedState = snapshotForUserEdits(existingMemories);

    // Separate active from retired memories. Verification and merge operate only
    // on active entries; retired ones are preserved in storage for history but
    // should not be compared against (or count toward type caps during merge).
    const activeMemories = existingMemories.filter((m) => !m.superseded_by);
    const retiredMemories = existingMemories.filter((m) => m.superseded_by);

    // Only show active memories as context in the extraction prompt.
    const existingText = formatMemoriesForPrompt(activeMemories);

    const response = await generateMemoryExtract(
      buildExtractionPrompt(chatHistory, existingText, characterName),
      {
        responseLength: settings.longterm_response_length || 600,
        task: 'longterm',
      },
    );

    smLog(`[SmartMemory] Raw extraction response for "${characterName}":`, response);

    // No answer at all means the call failed or was aborted: leave the store
    // exactly as it is.
    if (!response) return 0;

    // The model may find nothing new in these messages, or only facts that
    // are already stored. The pass still has work to do then: re-extracted
    // facts count as confirmations, the others move toward confidence decay,
    // older memories get their trigger keywords, and the relationship history
    // is updated. Only the steps that need new memories are skipped.
    const saidNone = response.trim().toUpperCase() === 'NONE';
    const parsed = saidNone ? [] : parseExtractionOutput(response);
    // An answer that cannot be read says nothing about the stored memories,
    // so it neither confirms them nor counts against them.
    const answered = saidNone || parsed.length > 0;
    if (!answered) {
      smLog('[SmartMemory] Extraction response produced no parseable lines. Check format above.');
    }

    const {
      verified: newMemories,
      superseded: supersessionMap,
      confirmed: confirmedIds,
    } = await verifyLongtermCandidates(parsed, activeMemories);
    if (parsed.length > 0 && newMemories.length === 0) {
      smLog(
        `[SmartMemory] All ${parsed.length} extracted candidates were duplicates of existing memories.`,
      );
    }

    // Tag each new memory with the source message range and chat ID so users
    // can jump back to the passage that prompted the extraction.
    // Derive the characters present in this extraction window so the injection
    // path can downgrade memories the responding character did not witness.
    const witnessedBy = getSceneParticipants(recentMessages);
    for (const mem of newMemories) {
      if (sourceMessages) mem.source_messages = [sourceMessages];
      mem.source_chat_id = sourceChatId;
      mem.witnessed_by = witnessedBy;
    }

    const maxMemories = settings.longterm_max_memories || 25;
    // Merge new memories into the active set. Result includes both existing
    // active entries and the newly accepted candidates.
    const merged =
      newMemories.length > 0
        ? mergeMemories(activeMemories, newMemories, maxMemories)
        : [...activeMemories];

    // Apply supersession links. For each candidate that supersedes an existing
    // memory: mark the old memory as retired (superseded_by + valid_to) and
    // link the new memory back to it (supersedes + valid_from).
    // The point in the chat where the change was read: the last message of
    // this pass's window, or the end of the chat when the window is unknown.
    const messageIndex = sourceMessages
      ? sourceMessages[1]
      : Math.max(0, (getContext().chat?.length ?? 1) - 1);

    const newlyRetiredIds = new Set();
    for (const [candText, oldId] of supersessionMap) {
      // Find the new memory in the merged active set.
      const newMem = merged.find(
        (m) =>
          String(m.content || '')
            .toLowerCase()
            .trim() === candText,
      );
      // Find the old memory in the active set (it may not be in merged if evicted).
      const oldMem = activeMemories.find((m) => m.id === oldId);

      // Guard: newMem must be a different object with different content.
      // merged includes both active existing memories and new candidates, so
      // find() could return the existing memory when content strings match -
      // which would create a self-supersession chain of identical nodes.
      const newText = String(newMem?.content || '')
        .toLowerCase()
        .trim();
      const oldText = String(oldMem?.content || '')
        .toLowerCase()
        .trim();
      if (
        newMem &&
        oldMem &&
        !oldMem.superseded_by &&
        newMem.id !== oldMem.id &&
        newText !== oldText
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
          `[SmartMemory] Supersession: "${oldMem.content.slice(0, 60)}" retired by "${newMem.content.slice(0, 60)}"`,
        );
      }
    }

    // Remove newly retired entries from the active merged set - they move to
    // the retired pool so they stay in storage but are excluded from injection.
    const finalActive = merged.filter((m) => !newlyRetiredIds.has(m.id));

    // Confidence decay pass.
    // Confirmed memories (re-extracted this pass) get a small confidence boost
    // and reset their unconfirmed counter. All other active memories increment
    // their unconfirmed counter; once it reaches the threshold, confidence
    // decays slightly. Importance does not decay - only confidence (recall
    // freshness) does, so impactful memories remain prioritised even as they fade.
    const DECAY_THRESHOLD = 10;
    const now = Date.now();
    for (const mem of answered ? finalActive : []) {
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

    // Profile B only: populate LLM-suggested triggers for newly added memories.
    // Noun-derived triggers (Profile A) are redundant with direct content matching
    // and add no signal - the scoring path handles Profile A via content overlap.
    // LLM-suggested triggers add genuine value by capturing synonyms and contextual
    // cues not present in the memory text itself, scored at a higher bonus per hit.
    // Runs sequentially to avoid OOM on limited VRAM (Ollama serialises anyway).
    const existingKeys = new Set(activeMemories.map((m) => `${m.type}|${m.content}`));
    if (getHardwareProfile() === 'b' || settings.longterm_triggers_enabled) {
      // Memories stored this pass get their keywords now. Older ones that have
      // none (stored before the feature existed, or rebuilt by consolidation)
      // are back-filled a batch at a time. One model call per batch.
      const isNew = (m) => !existingKeys.has(`${m.type}|${m.content}`);
      await generateTriggersForMemories(
        finalActive.filter(isNew),
        finalActive.filter((m) => !isNew(m)),
        finalActive,
        'Triggers',
      );
    }

    // Relationship delta extraction: runs after memory extraction so newly
    // added memories are already in finalActive and entity names are known.
    // Sequential like trigger generation to avoid OOM on limited VRAM.
    // Skipped entirely when Relationship History is switched off - the toggle
    // covers the model call, not only the injection.
    if (settings.relationships_enabled ?? true) {
      const relHistory = loadRelationshipHistory(characterName);

      // Build the current-state string from stored history for the prompt baseline.
      // Format: "pair: word(magnitude), word(magnitude)" so the model sees existing magnitudes.
      const stateLines = Object.entries(relHistory)
        .map(([pair, state]) => {
          const descStr = (state.descriptors ?? [])
            .map((d) => `${d.word}(${d.magnitude})`)
            .join(', ');
          return `${pair}: ${descStr}`;
        })
        .join('\n');

      // Extract the character card description for seeding new pairs.
      const relContext = getContext();
      const cardChar = relContext.characters?.find((c) => c.name === characterName);
      const cardExcerpt = cardChar?.description ?? '';

      try {
        if (statusFn) statusFn(`Extracting relationship history for ${characterName}...`);
        const relPrompt = buildRelationshipDeltaPrompt(chatHistory, stateLines, cardExcerpt);
        const relResponse = await generateMemoryExtract(relPrompt, {
          responseLength: 300,
          task: 'relationships',
        });
        const deltas = parseRelationshipDeltaResponse(relResponse);

        // Only store pairs where the character is one of the parties.
        if (deltas.length > 0) {
          for (const { subject, target, updates, removals } of deltas) {
            const key = `${subject}→${target}`;
            const existing = relHistory[key] ?? { descriptors: [], updatedAt: Date.now() };

            // Build a word->magnitude map from the current stored state.
            const descMap = new Map((existing.descriptors ?? []).map((d) => [d.word, d.magnitude]));

            // Apply removals first, then add/update.
            for (const word of removals) descMap.delete(word);
            for (const { word, magnitude } of updates) descMap.set(word, magnitude);

            // Enforce a hard cap of 6 descriptors per pair. When over the cap,
            // drop the lowest-magnitude entries first to preserve the most significant ones.
            const MAG_RANK = { high: 2, medium: 1, low: 0 };
            const REL_DESCRIPTOR_CAP = 6;
            if (descMap.size > REL_DESCRIPTOR_CAP) {
              const sorted = Array.from(descMap.entries()).sort(
                (a, b) => (MAG_RANK[b[1]] ?? 0) - (MAG_RANK[a[1]] ?? 0),
              );
              descMap.clear();
              for (const [w, m] of sorted.slice(0, REL_DESCRIPTOR_CAP)) descMap.set(w, m);
            }

            relHistory[key] = {
              descriptors: Array.from(descMap.entries()).map(([word, magnitude]) => ({
                word,
                magnitude,
              })),
              updatedAt: Date.now(),
            };
          }
          saveRelationshipHistory(characterName, relHistory);
          smLog(`[SmartMemory] Relationship deltas applied: ${deltas.length} pair(s)`);
        }
      } catch (err) {
        smLog(`[SmartMemory] Relationship extraction failed: ${err.message}`);
      }
    }

    // Resolve entity names to ids for any new memories that carried
    // _raw_entity_names through the pipeline. The entity registry is loaded,
    // updated in place, then persisted alongside the memories.
    const entityRegistry = loadCharacterEntityRegistry(characterName);
    for (const mem of finalActive) {
      if (Array.isArray(mem._raw_entity_names)) {
        resolveEntityNames(mem, mem._raw_entity_names, messageIndex, entityRegistry);
      }
    }
    // Reconcile after every extraction pass, not just after consolidation.
    // Local models often omit the :entity= tag even when the entity is clearly
    // named in the memory content. The substring pass here catches those misses
    // immediately so memories don't float as isolated nodes until the next
    // consolidation cycle (which may never come for small memory sets).
    if (entityRegistry.length > 0) {
      reconcileEntityRegistry(entityRegistry, finalActive);
      saveCharacterEntityRegistry(characterName, entityRegistry);
    }

    // Newly retired active memories are moved to the retired pool.
    let updatedRetired = [
      ...retiredMemories,
      ...activeMemories.filter((m) => newlyRetiredIds.has(m.id)),
    ];

    // Cap the retired pool so it does not grow unbounded when consolidation is
    // disabled. Drop the oldest entries (from the front) to stay within the limit.
    if (updatedRetired.length > MAX_RETIRED_POOL) {
      updatedRetired = updatedRetired.slice(updatedRetired.length - MAX_RETIRED_POOL);
    }

    // Count new entries that made it into the final active set.
    const added = finalActive.filter((m) => !existingKeys.has(`${m.type}|${m.content}`)).length;

    // Save: final active set + all retired memories (history is preserved).
    saveCharacterMemories(
      characterName,
      carryOverUserEdits(loadedState, loadCharacterMemories(characterName), [
        ...finalActive,
        ...updatedRetired,
      ]),
    );

    smLog(
      `[SmartMemory] Saved ${added} new memories for "${characterName}". Active: ${finalActive.length}, Retired: ${updatedRetired.length}`,
    );
    return added;
  } catch (err) {
    console.error('[SmartMemory] Memory extraction failed:', err);
    throw err;
  }
}

// How many unprocessed entries of a single type must accumulate before
// consolidation fires for that type.
//
// User-configurable via settings panel; defaults preserve earlier tuned values.
const DEFAULT_CONSOLIDATION_THRESHOLDS = {
  fact: 4,
  relationship: 3,
  preference: 3,
  event: 4,
};

function getConsolidationThresholds(settings) {
  return {
    fact: Math.max(
      2,
      settings.longterm_consolidation_threshold_fact ?? DEFAULT_CONSOLIDATION_THRESHOLDS.fact,
    ),
    relationship: Math.max(
      2,
      settings.longterm_consolidation_threshold_relationship ??
        DEFAULT_CONSOLIDATION_THRESHOLDS.relationship,
    ),
    preference: Math.max(
      2,
      settings.longterm_consolidation_threshold_preference ??
        DEFAULT_CONSOLIDATION_THRESHOLDS.preference,
    ),
    event: Math.max(
      2,
      settings.longterm_consolidation_threshold_event ?? DEFAULT_CONSOLIDATION_THRESHOLDS.event,
    ),
  };
}

/**
 * Runs a consolidation pass on the stored memories for a character.
 *
 * New approach: maintains a stable consolidated base per memory type. When
 * enough unprocessed entries accumulate for a given type, the model evaluates
 * only that batch against the base for that type - it may drop duplicates, fold
 * new details into existing base entries, or add genuinely new entries. The
 * base itself is never rewritten, only extended.
 *
 * Consolidation fires per-type independently - a burst of new [fact] entries
 * does not trigger [relationship] consolidation.
 *
 * @param {string} characterName
 * @param {boolean} [force=false] - If true, consolidate all types regardless of threshold.
 *   Used by the catch-up final pass to flush any entries that never accumulated enough
 *   to hit the threshold during per-chunk consolidation.
 * @returns {Promise<number>} Number of memories removed by consolidation (0 on no change or failure).
 */
export async function consolidateMemories(characterName, force = false) {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.consolidation_enabled || !characterName) return 0;
  const thresholds = getConsolidationThresholds(settings);

  const memories = loadCharacterMemories(characterName);
  // See extractAndStoreMemories: keeps panel edits made during the model calls.
  const loadedState = snapshotForUserEdits(memories);
  let totalRemoved = 0;
  let dirty = false;

  for (const type of MEMORY_TYPES) {
    // Exclude retired memories from consolidation - they've already been
    // replaced and should not be re-evaluated or re-injected.
    const base = memories.filter((m) => m.type === type && m.consolidated && !m.superseded_by);
    const unprocessed = memories.filter(
      (m) => m.type === type && !m.consolidated && !m.superseded_by,
    );

    const threshold = thresholds[type] ?? DEFAULT_CONSOLIDATION_THRESHOLDS.fact;
    if (!force && unprocessed.length < threshold) continue;
    if (unprocessed.length === 0) continue;

    try {
      const baseText = formatMemoriesForPrompt(base);
      const batchText = formatMemoriesForPrompt(unprocessed);

      const response = await generateMemoryExtract(
        buildLongtermConsolidationPrompt(type, baseText, batchText),
        {
          responseLength: Math.max(400, (base.length + unprocessed.length) * 60),
          task: 'longterm-consolidation',
        },
      );

      smLog(`[SmartMemory] Consolidation response for [${type}]:`, response);

      if (!response || response.trim().toUpperCase() === 'NONE') {
        // Model found nothing to add - mark unprocessed as consolidated as-is.
        unprocessed.forEach((m) => (m.consolidated = true));
        dirty = true;
        continue;
      }

      // Parse the model's output - these are the entries to add/update in the base.
      const incoming = parseExtractionOutput(response);

      // Mark all incoming as consolidated since they've been through the process.
      const promoted = incoming.map((m) => ({ ...m, consolidated: true }));

      // Reconcile promoted entries with the base so "updated" base entries
      // replace older variants instead of being appended as duplicates.
      const reconciledType = await reconcileTypeEntries(
        base,
        promoted,
        0.7,
        [...base, ...unprocessed],
        getEmbeddingBatch,
      );

      // Carry source provenance forward: for each reconciled entry that matches
      // a pre-consolidation memory by ID, inherit its source_messages and
      // source_chat_id. Synthesized composite entries get the most recent range
      // from the unprocessed batch they were derived from.
      const allInputs = [...base, ...unprocessed];
      const mostRecentSource = unprocessed.reduce((best, m) => {
        const ranges = m.source_messages;
        if (!Array.isArray(ranges) || ranges.length === 0) return best;
        const last = ranges[ranges.length - 1];
        return !best || last[1] > best[1] ? last : best;
      }, null);
      const mostRecentChatId =
        unprocessed.find((m) => Array.isArray(m.source_messages) && m.source_messages.length > 0)
          ?.source_chat_id ?? null;
      for (const entry of reconciledType) {
        const match = allInputs.find((m) => m.id === entry.id);
        if (match && Array.isArray(match.source_messages) && match.source_messages.length > 0) {
          entry.source_messages = match.source_messages;
          entry.source_chat_id = match.source_chat_id ?? null;
        } else if (!entry.source_messages?.length && mostRecentSource) {
          entry.source_messages = [mostRecentSource];
          entry.source_chat_id = mostRecentChatId;
        }
      }

      // Replace this type's active entries. Other types are untouched, and so
      // are this type's retired entries: they are not part of base or
      // unprocessed, so leaving them out here would delete the history of what
      // each memory replaced.
      const untouched = memories.filter((m) => m.type !== type || m.superseded_by);
      memories.splice(0, memories.length, ...untouched, ...reconciledType);

      const before = base.length + unprocessed.length;
      const after = reconciledType.length;
      const removed = before - after;
      totalRemoved += Math.max(0, removed);
      dirty = true;

      smLog(
        `[SmartMemory] [${type}] consolidation: ${unprocessed.length} unprocessed -> ${promoted.length} promoted. Base: ${base.length}. Removed: ${Math.max(0, removed)}.`,
      );
    } catch (err) {
      console.error(`[SmartMemory] Consolidation failed for type [${type}]:`, err);
      // On failure, mark unprocessed as consolidated so they don't block future passes.
      // Set dirty before the forEach so a mid-loop error still triggers the save.
      dirty = true;
      unprocessed.forEach((m) => (m.consolidated = true));
    }
  }

  // The cap applies to active memories only. Retired entries are history and
  // have their own cap: counting them here would push live memories out to
  // make room for entries that are never injected.
  const maxMemories = settings.longterm_max_memories || 25;
  const finalMemories = [
    ...sortByTimeline(
      trimByPriority(
        memories.filter((m) => !m.superseded_by),
        maxMemories,
      ),
    ),
    ...memories.filter((m) => m.superseded_by).slice(-MAX_RETIRED_POOL),
  ];
  if (dirty || finalMemories.length !== memories.length) {
    // Repair entity registry links after consolidation - consolidation replaces
    // memories with new IDs, leaving the registry with stale memory_id refs.
    // reconcileEntityRegistry prunes those stale IDs and re-links by name match.
    const entityRegistry = loadCharacterEntityRegistry(characterName);
    if (entityRegistry.length > 0) {
      reconcileEntityRegistry(entityRegistry, finalMemories);
      saveCharacterEntityRegistry(characterName, entityRegistry);
    }

    saveCharacterMemories(
      characterName,
      carryOverUserEdits(loadedState, loadCharacterMemories(characterName), finalMemories),
    );
  }

  return totalRemoved;
}

// ---- Injection ----------------------------------------------------------

/**
 * Injects the character's stored memories into the prompt.
 * Clears the injection slot if no character is set or the character has no
 * memories yet.
 * @param {string} characterName
 * @param {boolean} [updateTelemetry=false] - If true, increment retrieval_count for injected memories.
 *   Only pass true from the post-extraction path (one real AI response turn). All other callers
 *   (chat load, settings change, etc.) leave telemetry unchanged to avoid inflating the signal.
 */
/**
 * Determines how a memory should be handled during injection based on its
 * witnessed_by field relative to the responding character.
 *
 * - 'full'      : inject normally (character was present, or legacy entry with no witness data)
 * - 'secondhand': character was not present; caller applies secondhand framing or omits
 *
 * Legacy entries (witnessed_by empty or absent) are always treated as 'full' so
 * memories written before this system existed are unaffected.
 *
 * @param {Object} memory - Long-term memory entry.
 * @param {string} respondingChar - Name of the character being injected for.
 * @returns {'full'|'secondhand'}
 */
function shouldInjectMemory(memory, respondingChar) {
  if (!memory.witnessed_by || memory.witnessed_by.length === 0) return 'full';
  if (memory.witnessed_by.includes(respondingChar)) return 'full';
  return 'secondhand';
}

export async function injectMemories(characterName, updateTelemetry = false) {
  const settings = extension_settings[MODULE_NAME];

  if (!settings.longterm_enabled || !characterName) {
    setMacroContent(MACRO_NAMES.longterm, '');
    setMacroContent(MACRO_NAMES.triggered, '');
    setExtensionPrompt(PROMPT_KEY_LONG, '', extension_prompt_types.NONE, 0);
    setExtensionPrompt(PROMPT_KEY_TRIGGERED, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_LONG);
    return;
  }

  // Only inject active memories - retired ones (superseded_by set) are kept in
  // storage for history but must not appear in the prompt.
  const memories = loadCharacterMemories(characterName).filter((m) => !m.superseded_by);
  if (memories.length === 0) {
    setMacroContent(MACRO_NAMES.longterm, '');
    setMacroContent(MACRO_NAMES.triggered, '');
    setExtensionPrompt(PROMPT_KEY_LONG, '', extension_prompt_types.NONE, 0);
    setExtensionPrompt(PROMPT_KEY_TRIGGERED, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_LONG);
    return;
  }

  // Trim to token budget using hybrid scoring when current-turn context is
  // available. On chat load (updateTelemetry=false) there is no "current turn"
  // to read entity mentions from, so plain utility scoring is used instead.
  const budget = getInjectBudget('longterm', settings);
  const fullTokens = estimateTokens(memories.map((m) => `- ${m.content}`).join('\n'));
  const protectedSet = new Set(
    selectProtectedMemories(memories, ['relationship', 'preference', 'fact']),
  );

  let trimmed;
  if (updateTelemetry) {
    // Post-extraction path: we have a fresh AI response to extract entity
    // mentions from. Build turn context for the hybrid scorer.
    const context = getContext();
    const lastMessages = (context.chat ?? []).slice(-2);
    const turnMentions = extractTurnEntityMentions(lastMessages);
    const entityRegistry = loadCharacterEntityRegistry(characterName);
    const recentTextForScorer = lastMessages
      .map((m) => m.mes || '')
      .join(' ')
      .toLowerCase();
    trimmed = await hybridPrioritize(memories, {
      turnMentions,
      entityRegistry,
      floorTypes: ['relationship', 'fact'],
      embedFn: getEmbeddingBatch,
      lastTurnText: lastMessages[lastMessages.length - 1]?.mes ?? '',
      w5: getHardwareProfile() === 'b' ? 0.6 : 0.2,
      recentText: recentTextForScorer,
    });
  } else {
    trimmed = prioritizeMemories(memories);
  }
  // Use the injection format for budget estimation so the check matches what is actually injected.
  while (
    trimmed.length > 1 &&
    estimateTokens(trimmed.map((m) => `- ${m.content}`).join('\n')) > budget
  ) {
    let idx = -1;
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (!protectedSet.has(trimmed[i])) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      trimmed.splice(idx, 1);
    } else {
      break;
    }
  }

  // Diversity floor: cap entries per type so a flood of near-duplicate
  // variants of one type (e.g. many preference entries about the same topic)
  // cannot crowd out other types entirely. Cap is proportional to budget so
  // larger budgets allow more entries per type without being too restrictive.
  // Formula: max(2, floor(budget / 150)) gives 2 at 200 tokens, 3 at 500, 6 at 900.
  const perTypeCap = Math.max(2, Math.floor(budget / 150));
  const typeCount = new Map();
  const diversified = trimmed.filter((m) => {
    const count = typeCount.get(m.type) ?? 0;
    if (count >= perTypeCap) return false;
    typeCount.set(m.type, count + 1);
    return true;
  });
  trimmed.splice(0, trimmed.length, ...diversified);

  // Only update retrieval telemetry when called from a real AI response turn.
  // Skipping on chat load, settings changes etc. prevents the signal from
  // saturating too quickly and becoming meaningless.
  // Load the full (unfiltered) array so retired memories are preserved - the
  // filtered 'memories' variable only contains active entries and saving it
  // would permanently delete the retired pool.
  if (updateTelemetry) {
    const recalled = new Set(trimmed.map((m) => `${m.type}|${m.content}`));
    const allMemories = loadCharacterMemories(characterName);
    const updated = allMemories.map((m) => {
      if (m.superseded_by) return m;
      const key = `${m.type}|${m.content}`;
      if (!recalled.has(key)) return m;
      return {
        ...m,
        retrieval_count: (m.retrieval_count ?? 0) + 1,
        last_confirmed_ts: Date.now(),
      };
    });
    saveCharacterMemories(characterName, updated);
    saveSettingsDebounced();
  }

  // Build recentText for contextual matching: last few messages lowercased.
  // Used both here for the injection split and passed to hybridPrioritize above.
  const recentContext = getContext();
  const recentMsgs = (recentContext.chat ?? []).slice(-4);
  const recentText = recentMsgs
    .map((m) => m.mes || '')
    .join(' ')
    .toLowerCase();
  // Significant words only (4+ chars) to avoid spurious matches on short words.
  const recentWords = new Set(splitWords(recentText).filter((w) => w.length >= 4));

  // Split trimmed into contextually relevant and regular memories.
  // A memory is considered contextually relevant when at least one significant
  // content word (3+ chars, non-stopword) appears in the recent turn text, OR
  // when any LLM-suggested trigger (Profile B) matches. Relevant memories are
  // placed at the end of the main block and also injected into the secondary
  // PROMPT_KEY_TRIGGERED slot closer to the prompt.
  const triggeredSet = new Set(
    trimmed.filter((m) => {
      // LLM-suggested triggers (Profile B): check first.
      if (Array.isArray(m.triggers) && m.triggers.some((t) => recentWords.has(t))) return true;
      // Content-word overlap (all profiles): any significant content word in recent turn.
      return [...keywordSet(m.content)].some((w) => recentWords.has(w));
    }),
  );
  const regular = trimmed.filter((m) => !triggeredSet.has(m));
  const triggered = trimmed.filter((m) => triggeredSet.has(m));
  const ordered = [...regular, ...triggered];

  // Format for injection: plain bullet list without [type] tags.
  // The [type] format is kept in formatMemoriesForPrompt for the extraction/consolidation
  // pipeline - those prompts need it. The RP model does not, and bracket notation
  // bleeds into story output when the model sees it repeatedly in context.
  //
  // Witnessed-by filter: memories the responding character did not witness are
  // downgraded to secondhand framing (opt-in, default on) or omitted entirely.
  // Legacy entries with no witnessed_by data are always injected normally.
  const template =
    settings.longterm_template || 'Memories from previous conversations:\n{{memories}}';
  const memoryLines = [];
  for (const m of ordered) {
    const witness = shouldInjectMemory(m, characterName);
    if (witness === 'full') {
      memoryLines.push(`- ${m.content}`);
    } else if (settings.epistemic_secondhand_framing !== false) {
      memoryLines.push(`- [secondhand] ${m.content}`);
    }
    // When epistemic_secondhand_framing is false, non-witnessed memories are omitted.
  }
  const memoryText = memoryLines.join('\n');
  const content = fillTemplate(template, 'memories', memoryText);

  reportTierTrimStats(PROMPT_KEY_LONG, estimateTokens(content), fullTokens);
  setMacroContent(MACRO_NAMES.longterm, content);
  if (isMacroActive(MACRO_NAMES.longterm)) {
    setExtensionPrompt(PROMPT_KEY_LONG, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_LONG);
    // PROMPT_KEY_TRIGGERED always uses setExtensionPrompt - macros do not cover it.
    // Fall through to the triggered injection block below.
  } else {
    setExtensionPrompt(
      PROMPT_KEY_LONG,
      content,
      settings.longterm_position ?? extension_prompt_types.IN_PROMPT,
      settings.longterm_depth ?? 2,
      false,
      settings.longterm_role ?? extension_prompt_roles.SYSTEM,
    );
  }

  // Secondary injection for contextually triggered memories, placed closer to
  // the prompt. Supports both setExtensionPrompt (depth-based) and macro mode
  // via {{smartmemory-triggered}}. Cleared when no triggers fire.
  // Apply the same witnessed-by filter as the main block.
  if (triggered.length > 0) {
    const triggeredLines = [];
    for (const m of triggered) {
      const witness = shouldInjectMemory(m, characterName);
      if (witness === 'full') {
        triggeredLines.push(`- ${m.content}`);
      } else if (settings.epistemic_secondhand_framing !== false) {
        triggeredLines.push(`- [secondhand] ${m.content}`);
      }
    }
    if (triggeredLines.length === 0) {
      setMacroContent(MACRO_NAMES.triggered, '');
      setExtensionPrompt(PROMPT_KEY_TRIGGERED, '', extension_prompt_types.NONE, 0);
      return;
    }
    const triggeredText = triggeredLines.join('\n');
    const triggeredContent = fillTemplate(template, 'memories', triggeredText);
    setMacroContent(MACRO_NAMES.triggered, triggeredContent);
    if (isMacroActive(MACRO_NAMES.triggered)) {
      setExtensionPrompt(PROMPT_KEY_TRIGGERED, '', extension_prompt_types.NONE, 0);
    } else {
      setExtensionPrompt(
        PROMPT_KEY_TRIGGERED,
        triggeredContent,
        extension_prompt_types.IN_CHAT,
        settings.longterm_triggered_depth ?? 4,
        false,
        settings.longterm_role ?? extension_prompt_roles.SYSTEM,
      );
    }
  } else {
    setMacroContent(MACRO_NAMES.triggered, '');
    setExtensionPrompt(PROMPT_KEY_TRIGGERED, '', extension_prompt_types.NONE, 0);
  }
}

// ---- Relationship history injection ------------------------------------

/**
 * Injects the current relationship history for a character into the prompt.
 * Only pairs whose names appear in the recent chat messages or are currently
 * in the active group are included - dormant relationships are not injected.
 *
 * Clears the slot when relationships are disabled, the character is unknown,
 * or no relevant pairs exist.
 *
 * @param {string|null} characterName - Current character name.
 * @param {boolean} [updateTelemetry=false] - Whether to update the token usage bar.
 */
export function injectRelationshipHistory(characterName, updateTelemetry = false) {
  const settings = extension_settings[MODULE_NAME];

  const clear = () => {
    setMacroContent(MACRO_NAMES.relationships, '');
    setExtensionPrompt(PROMPT_KEY_RELATIONSHIPS, '', extension_prompt_types.NONE, 0);
    if (updateTelemetry) updateRelationshipTelemetry(0);
  };

  if (!settings.relationships_enabled || !characterName) return clear();

  const history = loadRelationshipHistory(characterName);
  const pairs = Object.entries(history);
  if (pairs.length === 0) return clear();

  // Build a set of names mentioned in recent messages to filter relevant pairs.
  const context = getContext();
  const recentMsgs = (context.chat ?? []).slice(-10);
  const recentText = recentMsgs
    .map((m) => m.mes || '')
    .join(' ')
    .toLowerCase();

  // Also include names of characters currently in a group chat.
  const groupNames = new Set();
  if (context.groupId) {
    const group = context.groups?.find((g) => g.id === context.groupId);
    if (group) {
      for (const avatarId of group.members ?? []) {
        const c = context.characters?.find((ch) => ch.avatar === avatarId);
        if (c?.name) groupNames.add(c.name.toLowerCase());
      }
    }
  }

  // A pair is relevant if either name appears in recent text or current group.
  const relevant = pairs.filter(([key]) => {
    const [subject, target] = key.split('→').map((s) => s.trim().toLowerCase());
    return (
      recentText.includes(subject) ||
      recentText.includes(target) ||
      groupNames.has(subject) ||
      groupNames.has(target)
    );
  });

  if (relevant.length === 0) return clear();

  const budget = settings.relationships_inject_budget ?? 250;
  const fullRelLines = relevant.map(
    ([key, state]) =>
      `${key}: ${(state.descriptors ?? []).map((d) => `${d.word}(${d.magnitude})`).join(', ')}`,
  );
  const fullTokens = estimateTokens(fullRelLines.join('\n'));
  const lines = [];
  let tokens = 0;
  for (const [key, state] of relevant) {
    const line = `${key}: ${(state.descriptors ?? []).map((d) => `${d.word}(${d.magnitude})`).join(', ')}`;
    const lineTokens = estimateTokens(line);
    if (tokens + lineTokens > budget) break;
    lines.push(line);
    tokens += lineTokens;
  }

  if (lines.length === 0) return clear();

  const template = settings.relationships_template || 'Relationship history:\n{{relationships}}';
  const content = fillTemplate(template, 'relationships', lines.join('\n'));
  reportTierTrimStats(PROMPT_KEY_RELATIONSHIPS, estimateTokens(content), fullTokens);

  setMacroContent(MACRO_NAMES.relationships, content);
  if (isMacroActive(MACRO_NAMES.relationships)) {
    setExtensionPrompt(PROMPT_KEY_RELATIONSHIPS, '', extension_prompt_types.NONE, 0);
    if (updateTelemetry) updateRelationshipTelemetry(estimateTokens(content));
    return;
  }

  setExtensionPrompt(
    PROMPT_KEY_RELATIONSHIPS,
    content,
    settings.relationships_position ?? extension_prompt_types.IN_CHAT,
    settings.relationships_depth ?? 5,
    false,
    settings.relationships_role ?? extension_prompt_roles.SYSTEM,
  );

  if (updateTelemetry) updateRelationshipTelemetry(estimateTokens(content));
}

/**
 * Stub called when relationship telemetry needs updating.
 * The actual token bar update is wired in ui.js via the updateTelemetry callback.
 * This is a no-op here - the token bar is updated by the caller passing updateTelemetry=true
 * which triggers the ui.js side via the existing telemetry refresh path.
 * @param {number} _tokens
 */
function updateRelationshipTelemetry(_tokens) {
  // Telemetry is handled by the existing refreshTokenBar call in index.js
  // after each injection cycle. No separate wiring needed here.
}

// ---- Read-only mode -----------------------------------------------------

// The flag is stored as `freshStart`, the name the feature had before it was
// called read-only. The key stays for chats saved with it. It has nothing to
// do with the Fresh Start button, which deletes a character's memories.

/**
 * Returns whether the current chat is in read-only mode: memories are
 * injected as usual, and nothing from this chat is written to memory.
 * @returns {boolean}
 */
export function isReadOnly() {
  const context = getContext();
  return context.chatMetadata?.[META_KEY]?.freshStart === true;
}

/**
 * Sets the read-only flag for the current chat and saves chatMetadata.
 * @param {boolean} value
 */
export async function setReadOnly(value) {
  const context = getContext();
  if (!context.chatMetadata) context.chatMetadata = {};
  if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
  context.chatMetadata[META_KEY].freshStart = value;
  await context.saveMetadata();
}

/**
 * Returns the chat message index at which read-only mode was last enabled,
 * or null if not set. Used to determine which messages to ghost on disable.
 * @returns {number|null}
 */
export function getReadOnlyStartIndex() {
  const context = getContext();
  const val = context.chatMetadata?.[META_KEY]?.readOnlyStartIndex;
  return typeof val === 'number' ? val : null;
}

/**
 * Stores or clears the read-only window start index.
 * When enabling (index is a number), also records the current Unix ms timestamp
 * so session memories accumulated during the window can be purged by time on disable.
 * When disabling (index is null), clears both the index and the timestamp.
 * @param {number|null} index
 */
export async function setReadOnlyStartIndex(index) {
  const context = getContext();
  if (!context.chatMetadata) context.chatMetadata = {};
  if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
  if (index === null) {
    delete context.chatMetadata[META_KEY].readOnlyStartIndex;
    delete context.chatMetadata[META_KEY].readOnlyStartTime;
  } else {
    context.chatMetadata[META_KEY].readOnlyStartIndex = index;
    context.chatMetadata[META_KEY].readOnlyStartTime = Date.now();
  }
  await context.saveMetadata();
}

/**
 * Returns the Unix ms timestamp at which read-only mode was last enabled,
 * or null if not set. Used to purge session memories that leaked in during
 * a read-only window when the mode is disabled.
 * @returns {number|null}
 */
export function getReadOnlyStartTime() {
  const context = getContext();
  const val = context.chatMetadata?.[META_KEY]?.readOnlyStartTime;
  return typeof val === 'number' ? val : null;
}
