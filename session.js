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
 * Session memory: detailed within-chat facts stored in chatMetadata.
 *
 * Sits between short-term (broad narrative summary) and long-term (distilled
 * cross-session facts). Session memories are more granular than long-term -
 * capturing scene details, named objects, specific revelations - but do not
 * survive past the current chat.
 *
 * The steps this tier shares with the long-term tier (verifying new entries,
 * supersession links, confidence decay, the retired pool, entity links and
 * the consolidation pass) are in memory-tier.js.
 *
 * loadSessionMemories        - returns the current session memory array
 * saveSessionMemories        - persists the session memory array to chatMetadata
 * clearSessionMemories       - empties session memories for the current chat
 * purgeSessionMemoriesSince  - deletes all session memories with ts >= a given timestamp and repairs the entity registry
 * deleteSessionMemory        - deletes one session memory with everything that refers to it, and re-injects
 * extractSessionMemories     - runs extraction against recent messages and merges results;
 *                              populates LLM-suggested triggers on Profile B or when opted in
 * consolidateSessionMemories - evaluates unprocessed entries against the consolidated base per type
 * injectSessionMemories      - pushes session memories into the prompt via setExtensionPrompt
 */

import {
  setExtensionPrompt,
  extension_prompt_types,
  extension_prompt_roles,
} from '../../../../script.js';
import { generateMemoryExtract } from './generate.js';
import { getContext, extension_settings } from '../../../extensions.js';
import {
  estimateTokens,
  MODULE_NAME,
  META_KEY,
  PROMPT_KEY_SESSION,
  SESSION_TYPES,
  EXTRACTION_MAX_CHARS,
} from './constants.js';
import {
  applyGraphDefaults,
  loadSessionEntityRegistry,
  saveSessionEntityRegistry,
  reconcileEntityRegistry,
} from './graph-migration.js';
import { buildSessionExtractionPrompt, buildSessionConsolidationPrompt } from './prompts.js';
import { parseSessionOutput, formatChatExcerpt, fillTemplate } from './parsers.js';
import { getEmbeddingBatch, cosineSimilarity, getHardwareProfile } from './embeddings.js';
import { loadCharacterMemories, formatMemoriesForPrompt } from './longterm.js';
import {
  buildCurrentSceneStateBlock,
  prioritizeMemories,
  hybridPrioritize,
  extractTurnEntityMentions,
  selectProtectedMemories,
  sortByTimeline,
  snapshotForUserEdits,
  carryOverUserEdits,
  getInjectBudget,
  sourceRange,
  removeMemoryAt,
} from './memory-utils.js';
import { generateTriggersForMemories } from './triggers.js';
import {
  verifyCandidates,
  linkSupersessions,
  applyConfirmations,
  retiredPoolAfter,
  linkEntities,
  consolidationThresholds,
  consolidateTier,
} from './memory-tier.js';
import { smLog } from './logging.js';
import { chatSwitchGuard } from './pipeline-state.js';
import { invalidateUnifiedCache } from './unified-inject.js';
import { MACRO_NAMES, setMacroContent, isMacroActive } from './macros.js';
import { reportTierTrimStats } from './trim-stats.js';

// What a newly extracted session memory must pass before it is stored
// (verifyCandidates). Session details are short, so the lower limit is below
// the long-term one. The session tier does not spend a model call on a new
// entry that resembles a stored one: it is stored unless it scored as a
// duplicate, and replaces the stored entry when it carries a change marker.
const CANDIDATE_RULES = { minLength: 5, maxLength: 240 };

// ---- Storage (chatMetadata) ---------------------------------------------

/**
 * Returns the session memory array for the current chat.
 * Migrates legacy entries (no consolidated flag) to consolidated: true on load
 * so existing memories are treated as the stable base.
 * @returns {Array<{type: string, content: string, ts: number, consolidated: boolean}>}
 */
export function loadSessionMemories() {
  const context = getContext();
  const memories = context.chatMetadata?.[META_KEY]?.sessionMemories ?? [];
  // Migrate: entries without the consolidated flag are pre-existing stable memories.
  // Entries without an importance score default to 2 (medium).
  // applyGraphDefaults is a safety net for entries that predate the one-shot
  // migration pass. It is non-destructive and only generates a new id when one
  // is truly absent.
  return memories.map((m) =>
    applyGraphDefaults({
      ...m,
      consolidated: m.consolidated ?? true,
      importance: m.importance ?? 2,
      expiration: m.expiration ?? 'session',
      confidence: m.confidence ?? 0.7,
      persona_relevance: m.persona_relevance ?? (m.type === 'development' ? 2 : 1),
      intimacy_relevance: m.intimacy_relevance ?? (m.type === 'development' ? 2 : 1),
      retrieval_count: m.retrieval_count ?? 0,
      // Fall back to 0 (not Date.now()) when both fields are absent so legacy
      // entries don't receive an artificial recency boost in memoryUtilityScore.
      last_confirmed_ts: m.last_confirmed_ts ?? m.ts ?? 0,
    }),
  );
}

/**
 * Persists the session memory array to chatMetadata.
 * @param {Array<{type: string, content: string, ts: number}>} memories
 */
export async function saveSessionMemories(memories) {
  const context = getContext();
  if (!context.chatMetadata) context.chatMetadata = {};
  if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
  context.chatMetadata[META_KEY].sessionMemories = memories;
  await context.saveMetadata();
}

/**
 * Empties session memories for the current chat.
 */
export async function clearSessionMemories() {
  const context = getContext();
  if (context.chatMetadata?.[META_KEY]) {
    context.chatMetadata[META_KEY].sessionMemories = [];
    await context.saveMetadata();
  }
}

/**
 * Removes all session memories whose ts field is >= the given timestamp,
 * then repairs the session entity registry to remove stale memory_ids.
 *
 * Used when read-only mode is disabled to purge memories that were extracted
 * during a read-only window before they can contaminate profiles or the entity
 * registry. Memories without a ts field are treated as pre-existing and kept.
 *
 * @param {number} since - Unix ms timestamp. Memories at or after this time are deleted.
 * @returns {Promise<number>} Number of memories removed.
 */
export async function purgeSessionMemoriesSince(since) {
  const all = loadSessionMemories();
  const kept = all.filter((m) => typeof m.ts !== 'number' || m.ts < since);
  const removed = all.length - kept.length;
  if (removed === 0) return 0;

  // Repair entity registry - reconcileEntityRegistry prunes stale memory_ids
  // left behind by the deleted memories and re-links by name match.
  const entityRegistry = loadSessionEntityRegistry();
  if (entityRegistry.length > 0) {
    reconcileEntityRegistry(entityRegistry, kept);
    await saveSessionEntityRegistry(entityRegistry);
  }

  await saveSessionMemories(kept);
  smLog(`[SmartMemory] Purged ${removed} session memories from read-only window.`);
  return removed;
}

/**
 * Deletes one of the chat's session memories, cleans up what referred to it,
 * saves, and takes it out of the prompt.
 * @param {number} index - Position of the memory in the stored list.
 * @returns {Promise<boolean>} False if there is no memory at that position.
 */
export async function deleteSessionMemory(index) {
  const memories = loadSessionMemories();
  const registry = loadSessionEntityRegistry();
  if (!removeMemoryAt(memories, index, registry)) return false;
  await saveSessionEntityRegistry(registry);
  await saveSessionMemories(memories);
  await injectSessionMemories();
  return true;
}

// ---- Parsing ------------------------------------------------------------

/**
 * Merges new session memories into the existing set, skipping near-duplicates
 * and trimming to the configured maximum.
 *
 * Primary: cosine similarity on embeddings (threshold 0.82), matching the
 * scene dedup strategy. Falls back to a word-overlap ratio when embeddings
 * are unavailable: intersection / max(|A|, |B|) > 0.65. The asymmetric
 * denominator avoids short strings over-matching against long ones.
 *
 * @param {Array} existing - Currently stored session memories.
 * @param {Array} incoming - Newly extracted items to merge in.
 * @param {number} max - Hard cap on total session memories.
 * @param {Map<string, string>} [supersessionMap] - Candidate content (lowercase) to the id of the
 *   entry it replaces, from verification. A candidate is not compared against that entry.
 * @returns {Promise<Array>} The merged array.
 */
async function deduplicateSession(existing, incoming, max, supersessionMap = new Map()) {
  const merged = [...existing];

  // Batch all texts up front so comparisons are O(1) per pair.
  const allTexts = [
    ...existing.map((m) => m.content.toLowerCase().trim()),
    ...incoming.map((m) => m.content.toLowerCase().trim()),
  ];
  let vectorMap = null;
  try {
    vectorMap = await getEmbeddingBatch(allTexts);
  } catch {
    // embedding service unavailable - fall through to word-overlap
  }

  for (const mem of incoming) {
    const memKey = mem.content.toLowerCase().trim();
    const memVec = vectorMap?.get(memKey);

    // An update reads much like the entry it replaces. That entry is about to
    // be retired, so it must not be the reason the update is thrown away.
    const replacesId = supersessionMap.get(memKey);

    const isDuplicate = merged.some((ex) => {
      if (ex.type !== mem.type) return false;
      if (replacesId && ex.id === replacesId) return false;

      if (memVec) {
        const exVec = vectorMap.get(ex.content.toLowerCase().trim());
        if (exVec) return cosineSimilarity(memVec, exVec) > 0.82;
      }

      // Word-overlap fallback.
      const words = new Set(mem.content.toLowerCase().split(/\s+/));
      const exWords = new Set(ex.content.toLowerCase().split(/\s+/));
      const intersection = [...words].filter((w) => exWords.has(w)).length;
      return intersection / Math.max(words.size, exWords.size) > 0.65;
    });
    if (!isDuplicate) merged.push(mem);
  }

  // When over the cap, drop the least valuable entries first.
  if (merged.length > max) {
    const prioritized = prioritizeMemories(merged);
    merged.splice(0, merged.length, ...prioritized);
    merged.splice(max);
  }
  return merged;
}

// ---- Extraction ---------------------------------------------------------

/**
 * Extracts session-level details from recent messages via the model and merges
 * them into chatMetadata. Returns the count of new items saved.
 * @param {Array} recentMessages - Last N message objects from context.chat.
 * @returns {Promise<number>} Count of new items added (0 on failure or nothing found).
 */
/**
 * @param {Function|null} [abortCheck] - Optional zero-arg function; if it returns true the function
 *   bails out before writing to chatMetadata. Used by the automatic extraction path to abort when
 *   the user switches chats mid-extraction.
 */
export async function extractSessionMemories(recentMessages, abortCheck = null) {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.session_enabled) return 0;

  try {
    const chatHistory = formatChatExcerpt(recentMessages, EXTRACTION_MAX_CHARS);

    if (!chatHistory.trim()) return 0;

    // Where these messages sit in the chat. Read before the model call, while
    // the chat they came from is certainly the one that is open.
    const sourceMessages = sourceRange(getContext().chat, recentMessages);

    const existingAll = loadSessionMemories();
    // What the list looked like when this pass loaded it, so that edits made
    // in the panel while the model is working are not overwritten at save.
    const loadedState = snapshotForUserEdits(existingAll);

    // Separate active from retired memories. Verification and merge operate only
    // on active entries; retired ones are preserved in storage for history but
    // should not be compared against (or count toward caps during merge).
    const existing = existingAll.filter((m) => !m.superseded_by);
    const retiredMemories = existingAll.filter((m) => m.superseded_by);

    const existingText = existing.map((m) => `[${m.type}] ${m.content}`).join('\n');

    // Pass long-term memories so the model skips facts already stored there.
    // Cap to 15 entries to avoid inflating the prompt on local hardware.
    // In group chats there is no single authoritative character, so skip this
    // hint rather than arbitrarily biasing toward one member's long-term store.
    const isGroup = !!getContext().groupId;
    const characterName = isGroup ? null : getContext().name2 || getContext().characterName || null;
    const longtermMemories = characterName ? loadCharacterMemories(characterName) : [];
    const longtermText =
      longtermMemories.length > 0 ? formatMemoriesForPrompt(longtermMemories.slice(0, 15)) : '';

    const response = await generateMemoryExtract(
      buildSessionExtractionPrompt(chatHistory, existingText, longtermText),
      { responseLength: settings.session_response_length ?? 500, task: 'session' },
    );

    smLog('[SmartMemory] Session extraction response:', response);

    // No answer at all means the call failed or was aborted: leave the store
    // exactly as it is.
    if (!response) return 0;

    // With nothing new in these messages the pass still counts confirmations
    // and moves the other memories toward confidence decay (see the same step
    // in longterm.js). An answer that cannot be read does neither.
    const saidNone = response.trim().toUpperCase() === 'NONE';
    const parsed = saidNone ? [] : parseSessionOutput(response);
    const answered = saidNone || parsed.length > 0;

    const {
      verified: incoming,
      superseded: supersessionMap,
      confirmed: confirmedIds,
    } = await verifyCandidates(parsed, existing, CANDIDATE_RULES);

    // Tag each new memory with the source message range so users can jump back
    // to the passage that prompted the extraction.
    if (sourceMessages) {
      for (const mem of incoming) mem.source_messages = [sourceMessages];
    }

    const max = settings.session_max_memories ?? 30;
    const merged =
      incoming.length > 0
        ? await deduplicateSession(existing, incoming, max, supersessionMap)
        : [...existing];

    // Apply supersession links. For each candidate that supersedes an existing
    // memory: mark the old memory as retired (superseded_by + valid_to) and
    // link the new memory back to it (supersedes + valid_from).
    // The point in the chat where the change was read: the last message of
    // this pass's window, or the end of the chat when the window is unknown.
    const messageIndex = sourceMessages
      ? sourceMessages[1]
      : Math.max(0, (getContext().chat?.length ?? 1) - 1);

    const newlyRetiredIds = linkSupersessions(
      merged,
      existing,
      supersessionMap,
      messageIndex,
      'Session supersession',
    );

    // Remove newly retired entries from the active merged set.
    const finalActive = merged.filter((m) => !newlyRetiredIds.has(m.id));

    // Confirmations and confidence decay. An answer that could not be read
    // says nothing about the stored entries.
    applyConfirmations(answered ? finalActive : [], confirmedIds);

    // Profile B and opted-in Profile A: generate LLM-suggested triggers for
    // newly added session memories. Same path as long-term, runs sequentially.
    const existingKeys = new Set(existing.map((m) => `${m.type}|${m.content}`));
    if (getHardwareProfile() === 'b' || settings.longterm_triggers_enabled) {
      // Only memories stored this pass - session memories are short-lived, so
      // older ones are not back-filled. One model call per batch.
      await generateTriggersForMemories(
        finalActive.filter((m) => !existingKeys.has(`${m.type}|${m.content}`)),
        [],
        finalActive,
        'Session triggers',
      );
    }

    // Resolve entity names to ids for any new memories that carried
    // _raw_entity_names through the pipeline. The session entity registry is
    // loaded from chatMetadata, updated in place, then persisted.
    const entityRegistry = loadSessionEntityRegistry();
    if (linkEntities(finalActive, messageIndex, entityRegistry) && !abortCheck?.()) {
      await saveSessionEntityRegistry(entityRegistry);
    }

    // Newly retired active memories move to the retired pool.
    const updatedRetired = retiredPoolAfter(retiredMemories, existing, newlyRetiredIds);

    const added = finalActive.filter((m) => !existingKeys.has(`${m.type}|${m.content}`)).length;
    if (abortCheck?.()) return 0;
    await saveSessionMemories(
      carryOverUserEdits(loadedState, loadSessionMemories(), [...finalActive, ...updatedRetired]),
    );

    return added;
  } catch (err) {
    console.error('[SmartMemory] Session extraction failed:', err);
    throw err;
  }
}

// ---- Consolidation ------------------------------------------------------

// How many unprocessed entries of a single type must accumulate before
// consolidation fires for that type. Used when per-type settings are absent.
const DEFAULT_SESSION_CONSOLIDATION_THRESHOLDS = {
  scene: 3,
  revelation: 3,
  development: 3,
  detail: 3,
};

/**
 * Runs a consolidation pass on session memories for the current chat: per
 * type, once enough unprocessed entries have accumulated (consolidateTier in
 * memory-tier.js).
 *
 * @param {boolean} [force=false] - If true, consolidate all types regardless of threshold.
 *   Used by the catch-up final pass to flush any entries that never accumulated enough
 *   to hit the threshold during per-chunk consolidation.
 * @param {Function|null} [abortCheck] - Optional zero-arg function; if it returns true the write is skipped (chat switched).
 * @returns {Promise<number>} Number of memories removed by consolidation (0 on no change or failure).
 */
export async function consolidateSessionMemories(force = false, abortCheck = null) {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.session_enabled) return 0;
  if (!settings.consolidation_enabled) return 0;

  return consolidateTier(
    {
      name: 'Session',
      types: SESSION_TYPES,
      thresholds: consolidationThresholds(
        settings,
        'session_consolidation_threshold_',
        DEFAULT_SESSION_CONSOLIDATION_THRESHOLDS,
      ),
      load: loadSessionMemories,
      save: saveSessionMemories,
      loadRegistry: loadSessionEntityRegistry,
      saveRegistry: saveSessionEntityRegistry,
      format: (list) => list.map((m) => `[${m.type}] ${m.content}`).join('\n'),
      buildPrompt: buildSessionConsolidationPrompt,
      task: 'session-consolidation',
      parse: parseSessionOutput,
      matchThreshold: 0.65,
      max: settings.session_max_memories ?? 30,
    },
    force,
    abortCheck,
  );
}

// ---- Injection ----------------------------------------------------------

/**
 * Formats the session memory array as plain bullet lines for RP prompt injection.
 * The [type] format is kept internally for the extraction/consolidation pipeline
 * (see the inline formatters in extractSessionMemories and consolidateSessionMemories).
 * Using plain bullets here prevents bracket notation from bleeding into story output.
 * @param {Array<{type: string, content: string}>} memories
 * @returns {string}
 */
function formatSessionMemories(memories) {
  if (!memories || memories.length === 0) return '';
  return sortByTimeline(memories)
    .map((m) => `- ${m.content}`)
    .join('\n');
}

/**
 * Injects session memories into the prompt via setExtensionPrompt.
 * Clears the slot if session memory is disabled or no memories exist.
 * @param {boolean} [updateTelemetry=false] - If true, increment retrieval_count for injected memories.
 *   Only pass true from the post-extraction path (one real AI response turn).
 * @returns {Promise<void>}
 */
export async function injectSessionMemories(updateTelemetry = false) {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.session_enabled) {
    setMacroContent(MACRO_NAMES.session, '');
    setExtensionPrompt(PROMPT_KEY_SESSION, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_SESSION);
    return;
  }

  // Only inject active memories - retired ones (superseded_by set) are kept in
  // storage for history but must not appear in the prompt.
  const memories = loadSessionMemories().filter((m) => !m.superseded_by);
  if (memories.length === 0) {
    setMacroContent(MACRO_NAMES.session, '');
    setExtensionPrompt(PROMPT_KEY_SESSION, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_SESSION);
    return;
  }

  // Trim to token budget using hybrid scoring on real AI turns, plain utility
  // scoring on chat load (no "current turn" to extract entity mentions from).
  const budget = getInjectBudget('session', settings);
  const fullTokens = estimateTokens(formatSessionMemories(memories));
  const protectedSet = new Set(selectProtectedMemories(memories, ['development', 'scene']));

  let trimmed;
  if (updateTelemetry) {
    const chatChanged = chatSwitchGuard();
    const context = getContext();
    const lastMessages = (context.chat ?? []).slice(-2);
    const turnMentions = extractTurnEntityMentions(lastMessages);
    trimmed = await hybridPrioritize(memories, {
      turnMentions,
      floorTypes: ['development', 'scene'],
      embedFn: getEmbeddingBatch,
      lastTurnText: lastMessages[lastMessages.length - 1]?.mes ?? '',
      w5: getHardwareProfile() === 'b' ? 0.6 : 0.2,
    });
    // See injectMemories: the prompt now belongs to the chat opened since.
    if (chatChanged()) return;
  } else {
    trimmed = prioritizeMemories(memories);
  }
  while (trimmed.length > 1 && estimateTokens(formatSessionMemories(trimmed)) > budget) {
    let idx = -1;
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (!protectedSet.has(trimmed[i])) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) trimmed.splice(idx, 1);
    else break;
  }

  // Only update retrieval telemetry when called from a real AI response turn.
  // Load the full (unfiltered) array so retired memories are preserved - the
  // filtered 'memories' variable only contains active entries and saving it
  // would permanently delete the retired pool.
  if (updateTelemetry) {
    const recalled = new Set(trimmed.map((m) => `${m.type}|${m.content}`));
    const allMemories = loadSessionMemories();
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
    await saveSessionMemories(updated);
  }

  const template = settings.session_template ?? 'Details from this session:\n{{session}}';
  const sessionBlock = fillTemplate(template, 'session', formatSessionMemories(trimmed));
  const sceneStateBlock = buildCurrentSceneStateBlock(trimmed);
  const content = sceneStateBlock ? `${sceneStateBlock}\n${sessionBlock}` : sessionBlock;
  reportTierTrimStats(PROMPT_KEY_SESSION, estimateTokens(content), fullTokens);

  setMacroContent(MACRO_NAMES.session, content);
  if (isMacroActive(MACRO_NAMES.session)) {
    setExtensionPrompt(PROMPT_KEY_SESSION, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_SESSION);
    return;
  }

  setExtensionPrompt(
    PROMPT_KEY_SESSION,
    content,
    settings.session_position ?? extension_prompt_types.IN_PROMPT,
    settings.session_depth ?? 3,
    false,
    settings.session_role ?? extension_prompt_roles.SYSTEM,
  );
}
