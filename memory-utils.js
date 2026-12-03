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
 * Shared utility helpers for memory retention, consolidation, and hybrid retrieval.
 *
 * prioritizeMemories        - sorts memories by durability/importance/keyword-recurrence/recency
 * trimByPriority            - trims a memory array to a cap, keeping durable/high-importance/newer entries
 * selectProtectedMemories   - the best memory of each named type, which a budget trim never drops
 * selectWithinBudget        - picks what fits a token budget from a ranked list: variety across types first, then the rest
 * reconcileTypeEntries      - merges promoted consolidation entries into a base, replacing overlapping originals
 * sortByTimeline            - sorts memories by timestamp (oldest to newest) for timeline-friendly injection
 * extractTurnEntityMentions - lightweight regex extraction of proper-noun candidates from last messages
 * keywordSet                - returns the set of significant (3+ char, non-stopword) lowercase tokens from a string
 * deriveTriggers            - extracts keyword trigger candidates from a memory's content string (Profile B write path)
 * filterTriggersByFrequency - drops triggers that appear in more than `threshold` fraction of all memories
 * planTriggerBatches        - groups the memories that still need trigger keywords into batches for one pass
 * hybridScore               - weighted blend of utility, entity overlap, arc relevance, temporal proximity,
 *                             w5 turn similarity, and contextual relevance bonus (content-word overlap + LLM triggers)
 * hybridPrioritize          - sorts a memory array by hybridScore then applies a diversity floor;
 *                             accepts embedFn, lastTurnText, w5, and recentText in context
 * classifyTurn              - heuristic turn-type classifier (dialogue/action/transition/intimate)
 * adaptiveBudgets           - adjusts injection budgets per tier based on turn type
 * setPassTurnType           - sets (or clears) the turn type whose budget shift applies to injections
 * getInjectBudget           - the token budget a tier injects with right now
 * snapshotForUserEdits      - records the user-visible state of a memory list before a slow operation
 * carryOverUserEdits        - re-applies deletions, edits and additions the user made while that operation ran
 * sourceRange               - where a set of messages sits in the chat, as [first, last] positions
 * removeMemoryAt            - deletes one memory and every reference other memories and entities hold to it
 *
 * Note: this module has no SillyTavern runtime dependencies. Embedding calls are injected via
 * the embedFn parameter so tests can run under plain Node without loading extensions.js.
 */

import { cosineSimilarity, jaccardSimilarity, splitWords } from './similarity.js';

function tokenSet(text) {
  return new Set((text || '').toLowerCase().split(/\s+/).filter(Boolean));
}

const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'but',
  'by',
  'for',
  'from',
  'had',
  'has',
  'have',
  'he',
  'her',
  'him',
  'his',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'she',
  'that',
  'the',
  'their',
  'them',
  'there',
  'they',
  'this',
  'to',
  'us',
  'was',
  'we',
  'were',
  'with',
  'you',
  'your',
]);

const EXPIRATION_WEIGHT = {
  permanent: 3,
  session: 2,
  scene: 1,
};

function numberOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function normalizeExpiration(value, fallback = 'session') {
  const normalized = String(value || '').toLowerCase();
  if (normalized === 'scene' || normalized === 'session' || normalized === 'permanent') {
    return normalized;
  }
  return fallback;
}

export function keywordSet(text) {
  return new Set(splitWords(text).filter((w) => w.length >= 3 && !STOPWORDS.has(w)));
}

function buildKeywordFrequency(memories) {
  const freq = new Map();
  for (const mem of memories) {
    const words = keywordSet(mem.content);
    for (const w of words) {
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }
  return freq;
}

function keywordFrequencyScore(mem, freq) {
  let score = 0;
  for (const w of keywordSet(mem.content)) {
    score += freq.get(w) ?? 0;
  }
  return score;
}

/**
 * Extracts keyword trigger candidates from a memory content string.
 *
 * Returns the set of lowercase word tokens (4+ chars, non-stopword) from the
 * content, minus any token that exactly matches a name in excludeNames. Names
 * are excluded unconditionally because they appear in almost every memory and
 * would become useless high-frequency triggers that match everything.
 *
 * @param {string} content - Memory content string.
 * @param {string[]} [excludeNames=[]] - Character/group-member names to exclude.
 * @returns {string[]} Deduplicated array of candidate trigger tokens.
 */
export function deriveTriggers(content, excludeNames = []) {
  const excluded = new Set(excludeNames.map((n) => n.toLowerCase().trim()));
  return [
    ...new Set(
      splitWords(content).filter((w) => w.length >= 4 && !STOPWORDS.has(w) && !excluded.has(w)),
    ),
  ];
}

/**
 * Filters a set of trigger candidates by corpus frequency.
 *
 * Triggers that appear (as a substring) in more than `threshold` fraction of
 * all supplied memories are dropped - these are setting-omnipresent terms that
 * would fire on nearly every turn and add no signal. At threshold=0.35 a term
 * must be present in fewer than 35% of memories to be kept.
 *
 * @param {string[]} triggers - Candidate trigger tokens from deriveTriggers.
 * @param {Object[]} allMemories - Full active memory array to compute frequency against.
 * @param {number} [threshold=0.35] - Maximum fraction of memories a term may appear in.
 * @returns {string[]} Filtered trigger array.
 */
export function filterTriggersByFrequency(triggers, allMemories, threshold = 0.35) {
  if (!triggers || triggers.length === 0 || allMemories.length === 0) return triggers ?? [];
  const maxCount = Math.ceil(allMemories.length * threshold);
  return triggers.filter((t) => {
    let count = 0;
    for (const m of allMemories) {
      if (
        String(m.content || '')
          .toLowerCase()
          .includes(t)
      ) {
        if (++count > maxCount) return false;
      }
    }
    return true;
  });
}

/**
 * Decides which memories get trigger keywords this pass and how they are
 * grouped into model calls.
 *
 * Memories stored this pass always get their keywords now, in as many batches
 * as that takes (normally one). Older memories that still have none - stored
 * before the feature existed, or rebuilt by consolidation - only fill the
 * spare room in those batches, or a single batch of their own when nothing
 * new was stored, so a backlog is worked off a little every pass instead of
 * all at once. A memory that already has keywords, or that has come back
 * empty maxAttempts times, is left out.
 *
 * @param {Array<{triggers?: string[], trigger_attempts?: number}>} fresh - Memories stored this pass.
 * @param {Array<{triggers?: string[], trigger_attempts?: number}>} backlog - Older active memories. Pass [] to never back-fill.
 * @param {number} batchSize - Most memories per model call.
 * @param {number} maxAttempts - Attempts after which an empty result is final.
 * @returns {Array<Array<Object>>} Batches of memory objects (the same references that were passed in).
 */
export function planTriggerBatches(fresh, backlog, batchSize, maxAttempts) {
  const needs = (m) =>
    !(Array.isArray(m.triggers) && m.triggers.length > 0) &&
    (m.trigger_attempts ?? 0) < maxAttempts;
  const queue = fresh.filter(needs);
  const spare =
    queue.length === 0 ? batchSize : (batchSize - (queue.length % batchSize)) % batchSize;
  queue.push(...backlog.filter(needs).slice(0, spare));
  const batches = [];
  for (let i = 0; i < queue.length; i += batchSize) batches.push(queue.slice(i, i + batchSize));
  return batches;
}

/**
 * Trims a memory array to at most `max` entries, preferring to keep
 * durable memories, then high-importance and newer entries when dropping.
 * Also uses keyword-frequency weighting so repeated themes are retained.
 *
 * Returns a new array; does not mutate the input.
 *
 * @param {Array<{importance?: number, ts: number}>} memories
 * @param {number} max
 * @returns {Array}
 */
export function prioritizeMemories(memories) {
  const keywordFreq = buildKeywordFrequency(memories);
  return [...memories].sort((a, b) => {
    const sa = memoryUtilityScore(a, keywordFreq);
    const sb = memoryUtilityScore(b, keywordFreq);
    if (sa !== sb) return sb - sa;
    return numberOr(b.ts, 0) - numberOr(a.ts, 0) || 0;
  });
}

/**
 * Utility-decay style score used for retention and trimming.
 * Higher score means "keep this memory longer".
 *
 * Signals:
 * - durability via expiration class
 * - explicit importance from extractor
 * - persona and intimacy relevance (character-card continuity)
 * - confidence (if present)
 * - retrieval count and confirmation freshness
 * - keyword recurrence in the current pool
 *
 * @param {Object} mem
 * @param {Map<string, number>} [keywordFreq]
 * @returns {number}
 */
export function memoryUtilityScore(mem, keywordFreq = null) {
  // Retired memories (superseded by a newer fact) should always sort below active
  // ones so they are the first candidates for eviction. A near-zero score ensures
  // they never crowd out active memories during priority-based trimming.
  if (mem.superseded_by) return 0.001;

  const expiration = EXPIRATION_WEIGHT[normalizeExpiration(mem.expiration)] ?? 2;
  const importance = numberOr(mem.importance, 2);
  const confidence = Math.max(0, Math.min(1, numberOr(mem.confidence, 0.7)));
  const personaRelevance = Math.max(0, Math.min(3, numberOr(mem.persona_relevance, 1)));
  const intimacyRelevance = Math.max(0, Math.min(3, numberOr(mem.intimacy_relevance, 1)));
  const retrievalCount = Math.max(0, numberOr(mem.retrieval_count, 0));
  const confirmedTs = numberOr(mem.last_confirmed_ts, mem.ts ?? 0);
  const recencyBoost = confirmedTs > 0 ? confirmedTs / 1e13 : 0;
  const keywordScore = keywordFreq ? keywordFrequencyScore(mem, keywordFreq) : 0;

  return (
    importance * 100 +
    expiration * 35 +
    confidence * 25 +
    personaRelevance * 25 +
    intimacyRelevance * 20 +
    Math.min(20, retrievalCount * 2) +
    keywordScore * 2 +
    recencyBoost
  );
}

export function trimByPriority(memories, max) {
  if (memories.length <= max) return memories;
  return prioritizeMemories(memories).slice(0, max);
}

/**
 * Selects protected memories that must be preserved during budget trimming.
 * Keeps at most one per requested type, preferring highest utility.
 *
 * @param {Array} memories
 * @param {Array<string>} requiredTypes
 * @returns {Array}
 */
export function selectProtectedMemories(memories, requiredTypes) {
  const prioritized = prioritizeMemories(memories);
  const selected = [];
  const used = new Set();
  for (const type of requiredTypes) {
    const pick = prioritized.find((m) => m.type === type && !used.has(m));
    if (pick) {
      selected.push(pick);
      used.add(pick);
    }
  }
  return selected;
}

/**
 * Chooses which memories go into the prompt when not all of them fit.
 *
 * `ranked` is the whole list, best first. It is walked twice:
 *
 * 1. Variety. An entry is taken while its type has fewer than `perTypeCap`
 *    entries and it still fits. A flood of one type (many preferences about
 *    the same thing) cannot crowd the other types out this way.
 * 2. Fill. What is left of the budget goes to the next-best entries of any
 *    type. An entry that is too long is passed over and a shorter one
 *    further down may still get in.
 *
 * Protected entries are always taken, whatever the budget, and a list that
 * is not empty never comes back empty: a budget too small for anything
 * still gets the best entry.
 *
 * The cap used to be applied after the budget trim. That removed entries
 * without putting anything in their place, so at a 500-token budget at most
 * three per type were injected however much room was left.
 *
 * @param {Array<{type: string, content: string}>} ranked - All candidates, best first.
 * @param {Object} options
 * @param {number} options.budget - Token budget for the list.
 * @param {number} options.perTypeCap - Entries per type the variety pass takes.
 * @param {Iterable<Object>} [options.protectedEntries] - Entries to take regardless (see selectProtectedMemories).
 * @param {function(Array): number} options.cost - Token count of a list in the form it is injected in.
 * @returns {Array} The chosen entries, in the order of `ranked`.
 */
export function selectWithinBudget(ranked, { budget, perTypeCap, protectedEntries = [], cost }) {
  if (ranked.length === 0) return [];
  const candidates = new Set(ranked);
  const chosen = new Set();
  const perType = new Map();
  const take = (m) => {
    chosen.add(m);
    perType.set(m.type, (perType.get(m.type) ?? 0) + 1);
  };
  const inOrder = () => ranked.filter((m) => chosen.has(m));
  const fits = (m) => {
    chosen.add(m);
    const ok = cost(inOrder()) <= budget;
    chosen.delete(m);
    return ok;
  };

  for (const m of protectedEntries) if (candidates.has(m)) take(m);
  for (const m of ranked) {
    if (!chosen.has(m) && (perType.get(m.type) ?? 0) < perTypeCap && fits(m)) take(m);
  }
  for (const m of ranked) {
    if (!chosen.has(m) && fits(m)) take(m);
  }
  if (chosen.size === 0) take(ranked[0]);
  return inOrder();
}

/**
 * Returns a new array sorted by timeline (oldest to newest).
 * Falls back to the original index when timestamps tie/missing.
 *
 * @param {Array<{ts?: number}>} memories
 * @returns {Array}
 */
export function sortByTimeline(memories) {
  return [...memories]
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      const ta = Number.isFinite(a.m.ts) ? a.m.ts : Number.MAX_SAFE_INTEGER;
      const tb = Number.isFinite(b.m.ts) ? b.m.ts : Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return a.i - b.i;
    })
    .map((x) => x.m);
}

/**
 * Builds a compact "current scene state" block from session memories.
 * Prioritizes the newest memory per scene-oriented type.
 *
 * @param {Array<{type?: string, content?: string, ts?: number}>} memories
 * @returns {string}
 */
export function buildCurrentSceneStateBlock(memories) {
  if (!Array.isArray(memories) || memories.length === 0) return '';

  const newestByType = new Map();
  for (const mem of memories) {
    const type = String(mem.type || '').toLowerCase();
    if (!['scene', 'development', 'detail', 'revelation'].includes(type)) continue;
    const existing = newestByType.get(type);
    const currentTs = Number.isFinite(mem.ts) ? mem.ts : 0;
    const existingTs = Number.isFinite(existing?.ts) ? existing.ts : 0;
    if (!existing || currentTs >= existingTs) {
      newestByType.set(type, mem);
    }
  }

  const lines = [];
  const scene = newestByType.get('scene');
  const development = newestByType.get('development');
  const detail = newestByType.get('detail');
  const revelation = newestByType.get('revelation');

  if (scene?.content) lines.push(`- Setting/atmosphere: ${scene.content}`);
  if (development?.content) lines.push(`- Relationship/situation shift: ${development.content}`);
  if (detail?.content) lines.push(`- Immediate continuity detail: ${detail.content}`);
  if (revelation?.content) lines.push(`- Newly revealed context: ${revelation.content}`);

  if (lines.length === 0) return '';
  return `Current scene state:\n${lines.join('\n')}`;
}

// What a consolidation line says about a memory. Everything else a memory
// carries (its id, where it was read, who was there, how often it was used,
// what it replaced) is not in the model's answer and must come from the
// memory the line was written from.
const WRITTEN_BY_CONSOLIDATION = [
  'type',
  'content',
  'importance',
  'expiration',
  'consolidated',
  '_raw_entity_names',
];

/**
 * A memory in the wording a consolidation line gave it: the same memory, so
 * it keeps its id and everything recorded about it.
 * @param {object} origin - The memory as stored.
 * @param {object} line - The parsed line.
 * @param {number} inferredTs - Timestamp to use when the stored memory has none.
 * @returns {object}
 */
function rewordedBy(origin, line, inferredTs) {
  const result = { ...origin };
  for (const key of WRITTEN_BY_CONSOLIDATION) {
    if (line[key] !== undefined) result[key] = line[key];
  }
  result.ts = Number.isFinite(origin.ts) ? origin.ts : inferredTs;
  // A line may name entities or carry triggers the stored memory lacks.
  if ((origin.entities ?? []).length === 0 && (line.entities ?? []).length > 0) {
    result.entities = line.entities;
  }
  if ((origin.triggers ?? []).length === 0 && line.triggers !== undefined) {
    result.triggers = line.triggers;
  }
  return result;
}

/**
 * Where a memory was read and who was there, for a line that was written
 * from several memories: taken from the one it most resembles.
 * @param {object|null} origin
 * @returns {object} The fields to spread into the new memory.
 */
function provenanceOf(origin) {
  if (!origin) return {};
  const fields = {};
  if (Array.isArray(origin.source_messages) && origin.source_messages.length > 0) {
    fields.source_messages = origin.source_messages;
    if (origin.source_chat_id !== undefined) fields.source_chat_id = origin.source_chat_id;
  }
  if (Array.isArray(origin.witnessed_by) && origin.witnessed_by.length > 0) {
    fields.witnessed_by = origin.witnessed_by;
  }
  return fields;
}

/**
 * Reconciles a set of promoted consolidation entries against an existing base.
 *
 * When the model outputs an enriched or updated version of a base entry (e.g.
 * "We are married. Happily." as a follow-up to "We are married."), we want to
 * replace the original rather than append alongside it. This function uses
 * similarity to detect when a promoted entry substantially overlaps with a
 * base entry of the same type - if it does, the base entry is replaced
 * in-place. Genuinely new entries are appended.
 *
 * A line is a parsed model answer: it has wording, importance and expiration
 * and nothing else. Three cases decide what the resulting memory is:
 *
 * - The line matches an entry already in the result (a base entry): that
 *   memory, reworded. It keeps its id and everything recorded about it.
 * - The line matches an entry of the batch (in `timelinePool`, not in
 *   `base`) that no earlier line has claimed: likewise that memory.
 * - Otherwise the line was written from several entries. It is a new memory
 *   and gets the timestamp, source messages and witnesses of the entry it
 *   most resembles, when one resembles it at all.
 *
 * Without this every consolidated memory came out with a new id, the source
 * range of the newest entry in the batch, no witnesses and a usage count of
 * zero.
 *
 * @param {Array<{type: string, content: string}>} base - Stable consolidated entries for one type.
 * @param {Array<{type: string, content: string}>} promoted - Entries output by consolidation for the same type.
 * @param {number} threshold - Similarity above which a promoted entry is the same memory as an existing one.
 * @param {Array<{type: string, content: string, ts?: number}>} [timelinePool=[]] - The entries the lines were
 *   written from: base plus the unprocessed batch.
 * @param {function(string[]): Promise<Map<string, number[]>>} [embedFn] - Embedding fetcher.
 *   Defaults to a no-op (returns empty Map) so callers in tests do not need the ST runtime.
 *   Production callers should pass getEmbeddingBatch from embeddings.js.
 * @returns {Promise<Array>} The reconciled array (new array, base is not mutated).
 */
export async function reconcileTypeEntries(
  base,
  promoted,
  threshold,
  timelinePool = [],
  embedFn = async () => new Map(),
) {
  const sourcePool = timelinePool.length > 0 ? timelinePool : base;

  // Batch-embed all unique content strings up front so similarity checks use
  // cosine distance rather than Jaccard word-overlap. Falls back to Jaccard
  // per-pair when the embedding call fails or returns no vector for a text.
  const allTexts = [...new Set([...base, ...promoted, ...sourcePool].map((m) => m.content))];
  const vectorMap = await embedFn(allTexts);

  const simFn = (a, b) => {
    const va = vectorMap.get(a);
    const vb = vectorMap.get(b);
    if (va && vb) return cosineSimilarity(va, vb);
    return jaccardSimilarity(a, b);
  };

  const reconciled = [...base];
  // Batch entries whose identity has gone to a line. Two lines never share one.
  const claimed = new Set();

  for (const mem of promoted) {
    const idx = reconciled.findIndex((ex) => {
      if (ex.type !== mem.type) return false;
      return simFn(mem.content, ex.content) > threshold;
    });

    // Default to now so the entry always has a valid timestamp even if no
    // source pool entry scores above the minimum inference threshold.
    let inferredTs = Number.isFinite(mem.ts) ? mem.ts : Date.now();
    let bestScore = 0;
    // The input entry the line most resembles, with or without a timestamp.
    let origin = null;
    let originScore = 0;
    // Require a minimum similarity before accepting an inferred timestamp - a
    // near-random match is not a meaningful source for the timeline.
    const MIN_TS_INFERENCE_SCORE = 0.3;
    for (const src of sourcePool) {
      if (src.type !== mem.type) continue;
      const score = simFn(mem.content, src.content);
      if (score < MIN_TS_INFERENCE_SCORE) continue;
      if (score > originScore) {
        originScore = score;
        origin = src;
      }
      if (score > bestScore && Number.isFinite(src.ts)) {
        bestScore = score;
        inferredTs = src.ts;
      }
    }

    if (idx >= 0) {
      reconciled[idx] = rewordedBy(reconciled[idx], mem, inferredTs);
    } else if (origin && originScore > threshold && !claimed.has(origin)) {
      claimed.add(origin);
      reconciled.push(rewordedBy(origin, mem, inferredTs));
    } else {
      reconciled.push({ ...mem, ts: inferredTs, ...provenanceOf(origin) });
    }
  }
  return reconciled;
}

// ---- Edits made during a slow operation -----------------------------------

/**
 * Records the user-visible state of a memory list at the moment a slow
 * operation (extraction, consolidation) loads it. Pass the result to
 * carryOverUserEdits before that operation saves.
 * @param {Array<{id?: string, type?: string, content?: string}>} memories
 * @returns {Array<{id: string|undefined, type: string, content: string}>}
 */
export function snapshotForUserEdits(memories) {
  return (memories ?? []).map((m) => ({ id: m.id, type: m.type, content: m.content }));
}

/**
 * Re-applies changes the user made to a stored memory list while a slow
 * operation was working on an older copy of it.
 *
 * Extraction and consolidation load the list, wait on the model for seconds
 * or minutes, then save what they computed. Anything edited, deleted or added
 * in the panel during that wait would be overwritten by the older copy. This
 * compares the list as it was loaded with the list as it is stored now, and
 * carries the difference into the list about to be saved:
 *
 *   - a memory the user deleted is removed,
 *   - a memory whose text the user edited keeps the edited text,
 *   - a memory the user added is appended.
 *
 * Memories are matched by id, with type and text as a second check so that an
 * entry without a stable id is never mistaken for a deletion or an addition.
 * A memory that the operation itself merged into a new entry is not tracked
 * further - the merged entry is kept as computed.
 *
 * @param {Array} before - snapshotForUserEdits() of the list when the operation loaded it.
 * @param {Array} current - The list as stored now.
 * @param {Array} result - The list the operation is about to save.
 * @returns {Array} A new list: result with the user's changes carried over.
 */
export function carryOverUserEdits(before, current, result) {
  const key = (m) => `${m.type}|${m.content}`;
  const beforeById = new Map(before.filter((m) => m.id).map((m) => [m.id, m]));
  const beforeKeys = new Set(before.map(key));
  const currentById = new Map(current.filter((m) => m.id).map((m) => [m.id, m]));
  const currentKeys = new Set(current.map(key));

  const deleted = new Set();
  const edited = new Map();
  for (const [id, old] of beforeById) {
    const now = currentById.get(id);
    if (!now) {
      // Gone by id. Only a deletion if its text is gone too.
      if (!currentKeys.has(key(old))) deleted.add(id);
    } else if (now.content !== old.content) {
      edited.set(id, now.content);
    }
  }
  const added = current.filter((m) => m.id && !beforeById.has(m.id) && !beforeKeys.has(key(m)));

  if (deleted.size === 0 && edited.size === 0 && added.length === 0) return result;

  const resultIds = new Set(result.map((m) => m.id));
  const merged = result
    .filter((m) => !deleted.has(m.id))
    .map((m) => (edited.has(m.id) ? { ...m, content: edited.get(m.id) } : m));
  for (const m of added) {
    if (!resultIds.has(m.id)) merged.push(m);
  }
  return merged;
}

// ---- Hybrid retrieval scoring -------------------------------------------

// Common words that start sentences and would be false-positives in
// proper-noun extraction (they look like proper nouns but are not entity names).
const SENTENCE_STARTERS = new Set([
  'i',
  'he',
  'she',
  'we',
  'they',
  'you',
  'it',
  'the',
  'a',
  'an',
  'my',
  'your',
  'his',
  'her',
  'its',
  'our',
  'their',
  'this',
  'that',
  'these',
  'those',
  'what',
  'who',
  'where',
  'when',
  'why',
  'how',
  'which',
  'there',
  'here',
  'yes',
  'no',
  'not',
  'but',
  'and',
  'or',
  'so',
  'if',
  'as',
  'at',
  'in',
  'on',
  'to',
  'of',
  'do',
  'did',
  'is',
  'are',
  'was',
  'were',
  'have',
  'had',
]);

/**
 * Extracts a set of lowercase proper-noun candidate names from the last 1-2
 * chat messages. Uses a lightweight regex pass - no model call required.
 *
 * A word is considered a proper-noun candidate if:
 * - it starts with an uppercase letter
 * - it is not a common sentence-starter
 * - it is at least 2 characters long
 *
 * Used to compute entity overlap between stored memories and the current turn.
 *
 * @param {Array<{mes?: string, name?: string}>} messages - Last 1-2 messages from context.chat.
 * @returns {Set<string>} Lowercase candidate proper nouns.
 */
export function extractTurnEntityMentions(messages) {
  const mentions = new Set();
  for (const msg of messages) {
    const text = String(msg?.mes || '');
    // Match sequences of title-case words (e.g. "The Silver Tavern", "Lady Vael")
    const matches = text.match(/\b[A-Z][a-z]{1,}/g) ?? [];
    for (const word of matches) {
      const lower = word.toLowerCase();
      if (!SENTENCE_STARTERS.has(lower)) {
        mentions.add(lower);
      }
    }
  }
  return mentions;
}

// Time-scope proximity weight: how "close to now" each scope is.
// scene > session > arc > global for injection relevance.
const TIME_SCOPE_PROXIMITY = { scene: 2, session: 1, arc: 0.5, global: 0 };

// Expiration proximity weight: scene-expiry memories are the most
// temporally specific, permanent ones are always relevant but diffuse.
const EXPIRATION_PROXIMITY = { scene: 2, session: 1, permanent: 0 };

/**
 * Computes the weighted hybrid retrieval score for a single memory.
 *
 * Combines five signals:
 *   w1 * utility_score       - existing importance/durability/retrieval composite
 *   w2 * entity_overlap      - 0-1, fraction of memory entities mentioned in the current turn
 *   w3 * arc_relevance       - 0-1, cosine similarity to the most relevant open arc
 *                              (pre-computed by hybridPrioritize; falls back to Jaccard)
 *   w4 * temporal_proximity  - 0-1, how time-scoped the memory is relative to the current moment
 *   w5 * turn_similarity     - 0-1, cosine similarity to the last AI turn text
 *                              (pre-computed by hybridPrioritize; 0 when absent)
 *                              w5 = 0.2 (Profile A) or 0.6 (Profile B)
 *   - contradiction_penalty  - flat deduction when the memory has unresolved contradictions
 *
 * @param {Object} mem - Memory object.
 * @param {{
 *   keywordFreq?: Map<string, number>,
 *   turnMentions?: Set<string>,
 *   entityRegistry?: Array<{id: string, name: string, aliases?: string[]}>,
 *   arcs?: Array<{content: string}>,
 *   arcSimilarities?: Map<string, number>,
 *   turnSimilarities?: Map<string, number>,
 *   w5?: number,
 *   recentText?: string,
 * }} [context={}] - Optional per-turn signals. arcSimilarities and turnSimilarities map
 *   memory id to pre-computed cosine scores - provided by hybridPrioritize.
 *   recentText is the lowercased concatenation of the last few chat messages,
 *   used to evaluate activation triggers.
 * @returns {number}
 */
export function hybridScore(mem, context = {}) {
  if (mem.superseded_by) return 0.001;

  const {
    keywordFreq = null,
    turnMentions = null,
    entityRegistry = null,
    arcs = null,
    arcSimilarities = null,
    turnSimilarities = null,
    w5 = 0,
    recentText = '',
  } = context;

  // w1: existing utility score (0-500+ range, dominates when other signals are absent)
  const utility = memoryUtilityScore(mem, keywordFreq);

  // w2: entity overlap - how many of this memory's entity ids map to entity names
  // that appear in the current turn's text. Requires both turnMentions and a registry.
  let entityOverlap = 0;
  if (
    turnMentions &&
    turnMentions.size > 0 &&
    entityRegistry &&
    Array.isArray(mem.entities) &&
    mem.entities.length > 0
  ) {
    let matched = 0;
    for (const entityId of mem.entities) {
      const entry = entityRegistry.find((e) => e.id === entityId);
      if (!entry) continue;
      const names = [entry.name, ...(entry.aliases ?? [])].map((n) => n.toLowerCase());
      if (names.some((n) => turnMentions.has(n))) matched++;
    }
    entityOverlap = matched / mem.entities.length;
  }

  // w3: arc relevance - how closely this memory relates to any open arc.
  // Uses pre-computed cosine similarities when hybridPrioritize has already
  // fetched them; falls back to inline Jaccard when not available.
  let arcRelevance = 0;
  if (arcSimilarities && arcSimilarities.has(mem.id)) {
    arcRelevance = arcSimilarities.get(mem.id);
  } else if (arcs && arcs.length > 0) {
    const memWords = tokenSet(mem.content);
    for (const arc of arcs) {
      const arcWords = tokenSet(arc.content);
      const intersection = [...memWords].filter((w) => arcWords.has(w)).length;
      const union = new Set([...memWords, ...arcWords]).size;
      const sim = union > 0 ? intersection / union : 0;
      if (sim > arcRelevance) arcRelevance = sim;
    }
  }

  // w4: temporal proximity - how "right now" is this memory?
  // Blend of time_scope and expiration so scene-tagged session memories
  // (the most temporally specific) score highest.
  const scopeProx = TIME_SCOPE_PROXIMITY[mem.time_scope || 'global'] ?? 0;
  const expProx = EXPIRATION_PROXIMITY[normalizeExpiration(mem.expiration, 'permanent')] ?? 0;
  const temporalProximity = (scopeProx + expProx) / 4; // normalise to 0-1 (scopeProx max 2 + expProx max 2 = 4)

  // w5: turn similarity - cosine similarity between this memory and the last AI
  // turn text. Pre-computed by hybridPrioritize and passed in turnSimilarities;
  // 0 when not available (no embeddings, no lastTurnText, or w5 = 0).
  const turnSim = turnSimilarities?.get(mem.id) ?? 0;

  // Contradiction penalty: subtract a fixed amount when the memory has
  // unresolved contradictions so the retrieval system prefers clean facts.
  const contradictionPenalty =
    Array.isArray(mem.contradicts) && mem.contradicts.length > 0 ? 50 : 0;

  // Contextual relevance bonus: rewards memories whose content overlaps with
  // the current turn text. For Profile B memories that carry LLM-suggested
  // triggers (synonyms and contextual cues not in the content itself), those
  // are checked first and score higher per hit. For all memories, content-word
  // overlap against the recent turn is the baseline signal - this is meaningful
  // because it surfaces memories about what is actually being discussed right now,
  // which noun-derived triggers would redundantly replicate from the content anyway.
  // Capped at 3 hits so a single verbose memory cannot dominate the budget.
  let triggerBonus = 0;
  if (recentText) {
    const recentWords = new Set(splitWords(recentText).filter((w) => w.length >= 4));
    let hits = 0;
    // LLM-suggested triggers (Profile B): higher bonus per hit because they add
    // signal beyond what direct content matching already provides.
    if (Array.isArray(mem.triggers) && mem.triggers.length > 0) {
      for (const t of mem.triggers) {
        if (recentWords.has(t)) {
          triggerBonus += 80;
          if (++hits >= 3) break;
        }
      }
    }
    // Content-word overlap (all profiles): bonus for significant words from the
    // memory content that appear in the recent turn. Uses keywordSet (3+ chars,
    // non-stopword) so common words do not inflate the score.
    if (hits < 3) {
      for (const w of keywordSet(mem.content)) {
        if (recentWords.has(w)) {
          triggerBonus += 40;
          if (++hits >= 3) break;
        }
      }
    }
  }

  return (
    utility +
    entityOverlap * 100 +
    arcRelevance * 60 +
    temporalProximity * 30 +
    turnSim * w5 * 100 +
    triggerBonus -
    contradictionPenalty
  );
}

/**
 * Sorts a memory array by hybridScore (descending) given the current-turn
 * context. Equivalent to prioritizeMemories but uses the enriched signal set
 * when context information is available.
 *
 * Pre-computes arc relevance for every memory in one embedding batch call so
 * hybridScore can use cosine similarity rather than Jaccard for that signal.
 * Falls back to the inline Jaccard path inside hybridScore when the embedding
 * call returns no vectors (embedding disabled, model unavailable, etc.).
 *
 * @param {Array} memories
 * @param {{
 *   turnMentions?: Set<string>,
 *   entityRegistry?: Array,
 *   arcs?: Array,
 *   embedFn?: function(string[]): Promise<Map<string, number[]>>,
 *   recentText?: string,
 * }} [context={}] - embedFn defaults to a no-op so tests do not need the ST runtime.
 *   Production callers should pass getEmbeddingBatch from embeddings.js.
 *   recentText is the lowercased concatenation of recent messages for trigger matching.
 * @returns {Promise<Array>}
 */
/**
 * Applies a diversity floor to an already-score-sorted memory array.
 *
 * The hybrid scorer can produce outputs dominated by a single type when
 * several entries of that type happen to score high (e.g., many recently
 * recalled relationship memories outscoring a single fact). The diversity
 * floor guarantees that the best entry from each required type appears in
 * the first positions of the output, so it is seen by the model and
 * survives tight budget trimming.
 *
 * Entries are promoted in `floorTypes` order. Within the promoted group,
 * their relative score order is preserved. The rest of the list follows
 * in score order with no duplicates.
 *
 * @param {Array} sorted - Memories already sorted by hybrid score (highest first).
 * @param {string[]} floorTypes - Types that must have at least one representative at the front.
 * @returns {Array} Reordered array with floor representatives promoted.
 */
function applyDiversityFloor(sorted, floorTypes) {
  if (!floorTypes || floorTypes.length === 0) return sorted;

  // Pick the highest-scoring (earliest in sorted) entry for each floor type.
  const promoted = new Set();
  for (const type of floorTypes) {
    const best = sorted.find((m) => m.type === type && !promoted.has(m));
    if (best) promoted.add(best);
  }

  if (promoted.size === 0) return sorted;

  // Promoted entries first (in their natural score order), then the rest.
  return [...sorted.filter((m) => promoted.has(m)), ...sorted.filter((m) => !promoted.has(m))];
}

export async function hybridPrioritize(memories, context = {}) {
  const {
    arcs = null,
    floorTypes = [],
    embedFn = async () => new Map(),
    lastTurnText = '',
    w5 = 0,
  } = context;
  // recentText (for trigger matching) passes through via the ...context spread below.
  const keywordFreq = buildKeywordFrequency(memories);

  // Pre-compute arc and turn similarities via a single embedding batch.
  // Includes memory texts + arc texts + the last-turn text when any of these
  // signals are active - one API call regardless of how many are requested.
  const memTexts = memories.map((m) => m.content);
  const arcTexts = arcs ? arcs.map((a) => a.content) : [];
  const lastTurnNorm = String(lastTurnText || '').trim();
  const needsEmbeddings =
    memories.length > 0 && (arcTexts.length > 0 || (lastTurnNorm.length > 0 && w5 > 0));

  let arcSimilarities = null;
  let turnSimilarities = null;

  if (needsEmbeddings) {
    const allTexts = [...memTexts, ...arcTexts, ...(lastTurnNorm && w5 > 0 ? [lastTurnNorm] : [])];
    const vectorMap = await embedFn(allTexts);

    if (vectorMap.size > 0) {
      if (arcTexts.length > 0) {
        arcSimilarities = new Map();
        const arcVectors = arcTexts.map((t) => vectorMap.get(t)).filter(Boolean);
        for (const mem of memories) {
          const memVec = vectorMap.get(mem.content);
          if (!memVec || arcVectors.length === 0) continue;
          const maxSim = Math.max(...arcVectors.map((av) => cosineSimilarity(memVec, av)));
          arcSimilarities.set(mem.id, maxSim);
        }
      }

      if (lastTurnNorm && w5 > 0) {
        const turnVec = vectorMap.get(lastTurnNorm);
        if (turnVec) {
          turnSimilarities = new Map();
          for (const mem of memories) {
            const memVec = vectorMap.get(mem.content);
            if (memVec) turnSimilarities.set(mem.id, cosineSimilarity(memVec, turnVec));
          }
        }
      }
    }
  }

  const ctx = { ...context, keywordFreq, arcSimilarities, turnSimilarities };
  const sorted = [...memories].sort((a, b) => {
    const sa = hybridScore(a, ctx);
    const sb = hybridScore(b, ctx);
    if (sa !== sb) return sb - sa;
    return numberOr(b.ts, 0) - numberOr(a.ts, 0) || 0;
  });

  return applyDiversityFloor(sorted, floorTypes);
}

// ---- Adaptive token budget ----------------------------------------------

// Keywords that signal each turn type. Grouped by increasing specificity
// so the classifier can return early on a clear match.
const INTIMATE_PATTERNS = [
  /\b(kiss(?:es|ed)?|caress(?:es|ed)?|embrace[sd]?|moan(?:s|ed)?|whisper(?:s|ed)?|tender(?:ly)?|gentle(?:ly)?|touch(?:es|ed)?|stroke[sd]?)\b/i,
  /\b(blush(?:es|ed)?|heart (races?|pounds?|flutters?)|pulse quicken|breath(?:es|ing)? (quicken|catch|hitch))\b/i,
];

const ACTION_PATTERNS = [
  /\b(stab(?:s|bed)?|slash(?:es|ed)?|shoot[s]?|shot|explod(?:es|ed)?|punch(?:es|ed)?|run(?:s|ning)?|flee[s]?|fled|dodge[sd]?|charge[sd]?|attack(?:s|ed)?|fight(?:s|ing)?|battle[sd]?)\b/i,
  /\b(blood(?:y)?|wound(?:s|ed)?|injur(?:es|ed|y)?|sweat(?:s|ing)?|adrenaline|chaos|panic(?:s|ked)?|urgent(?:ly)?)\b/i,
];

const TRANSITION_PATTERNS = [
  /\b(hours? later|days? later|weeks? later|the next (day|morning|night)|after (a while|some time)|meanwhile|time (passed?|skip(?:ped)?)|some time later|later that)\b/i,
  /\b(arrived? (at|in)|returned? (to|home)|left (the|a)|moved? (to|out|away)|journey(?:ed)?|travelled?|woke up)\b/i,
];

/**
 * Classifies the current AI response turn into one of four categories using
 * lightweight pattern matching. No model call - heuristic only.
 *
 * Categories:
 *   dialogue    - conversation-heavy, few scene changes (default)
 *   action      - physical events, fast-paced, high detail
 *   transition  - timeskip, location change, scene boundary
 *   intimate    - relationship/ERP-focused content
 *
 * @param {string} lastMessage - The most recent AI message text.
 * @returns {'dialogue'|'action'|'transition'|'intimate'}
 */
export function classifyTurn(lastMessage) {
  if (!lastMessage) return 'dialogue';
  // Intimate and transition are checked first - they are the most distinctive
  // and should override the action classifier when both apply.
  if (INTIMATE_PATTERNS.some((p) => p.test(lastMessage))) return 'intimate';
  if (TRANSITION_PATTERNS.some((p) => p.test(lastMessage))) return 'transition';
  if (ACTION_PATTERNS.some((p) => p.test(lastMessage))) return 'action';
  return 'dialogue';
}

// Budget multiplier table per turn type and tier.
// Multipliers > 1.0 shift tokens toward that tier; < 1.0 shift away.
// Total budget is capped at the user's configured maximum so this only
// redistributes the existing budget rather than inflating it.
const BUDGET_MULTIPLIERS = {
  //            longterm  session  scenes  arcs  profiles
  dialogue: { longterm: 1.2, session: 0.8, scenes: 0.7, arcs: 1.0, profiles: 1.2 },
  action: { longterm: 0.8, session: 1.3, scenes: 1.2, arcs: 1.0, profiles: 0.8 },
  transition: { longterm: 1.0, session: 0.9, scenes: 1.0, arcs: 1.3, profiles: 1.0 },
  intimate: { longterm: 0.9, session: 1.2, scenes: 1.0, arcs: 0.8, profiles: 1.3 },
};

/**
 * Returns adjusted token budgets for each injection tier based on the
 * current turn type. Base budgets come from the user's settings; multipliers
 * shift allocation without increasing the total.
 *
 * Total is preserved: if shifting would exceed the sum of all base budgets,
 * all tiers are scaled down proportionally so the total stays constant.
 *
 * @param {{
 *   longterm_inject_budget?: number,
 *   session_inject_budget?: number,
 *   scene_inject_budget?: number,
 *   arcs_inject_budget?: number,
 *   profiles_inject_budget?: number,
 * }} settings - The extension settings object.
 * @param {'dialogue'|'action'|'transition'|'intimate'} turnType
 * @returns {{ longterm: number, session: number, scenes: number, arcs: number, profiles: number }}
 */
export function adaptiveBudgets(settings, turnType) {
  const base = {
    longterm: settings.longterm_inject_budget ?? 500,
    session: settings.session_inject_budget ?? 400,
    scenes: settings.scene_inject_budget ?? 300,
    arcs: settings.arcs_inject_budget ?? 700,
    profiles: settings.profiles_inject_budget ?? 400,
  };

  const multipliers = BUDGET_MULTIPLIERS[turnType] ?? BUDGET_MULTIPLIERS.dialogue;
  const totalBase = Object.values(base).reduce((s, v) => s + v, 0);

  const adjusted = {};
  let totalAdjusted = 0;
  for (const [key, val] of Object.entries(base)) {
    adjusted[key] = Math.round(val * multipliers[key]);
    totalAdjusted += adjusted[key];
  }

  // If the adjusted total exceeds the original total, scale all tiers down
  // proportionally so reallocation never creates tokens from nothing.
  if (totalAdjusted > totalBase) {
    const scale = totalBase / totalAdjusted;
    for (const key of Object.keys(adjusted)) {
      adjusted[key] = Math.round(adjusted[key] * scale);
    }
  }

  return adjusted;
}

// Setting key and default per tier, for tiers whose budget shifts by turn type.
const ADAPTIVE_TIER_SETTINGS = {
  longterm: ['longterm_inject_budget', 500],
  session: ['session_inject_budget', 400],
  scenes: ['scene_inject_budget', 300],
  arcs: ['arcs_inject_budget', 400],
  profiles: ['profiles_inject_budget', 200],
};

// The turn type of the extraction pass in progress, or null outside a pass.
let passTurnType = null;

/**
 * Sets the turn type whose budget shift applies to injections made from now
 * on. An extraction pass sets it at its start and clears it (null) when it
 * ends, so the injections it performs lean toward what the current turn needs
 * while everything outside a pass uses the budgets exactly as configured.
 *
 * This replaces writing the shifted numbers into the settings object for the
 * length of the pass. The settings now always hold what the user chose, so
 * they cannot be saved, shown or auto-tuned in their shifted form.
 *
 * @param {'dialogue'|'action'|'transition'|'intimate'|null} turnType
 */
export function setPassTurnType(turnType) {
  passTurnType = turnType ?? null;
}

/**
 * Returns the token budget a tier should inject with right now: the
 * configured budget, shifted for the current turn type while an extraction
 * pass is running (see setPassTurnType and adaptiveBudgets).
 *
 * @param {'longterm'|'session'|'scenes'|'arcs'|'profiles'} tier
 * @param {Object} settings - The extension settings object.
 * @returns {number}
 */
export function getInjectBudget(tier, settings) {
  if (passTurnType) return adaptiveBudgets(settings, passTurnType)[tier];
  const [key, fallback] = ADAPTIVE_TIER_SETTINGS[tier];
  return settings[key] ?? fallback;
}

/**
 * Returns where the given messages sit in the chat, as the positions of the
 * first and the last of them. Messages are matched by identity, so they must
 * be the objects from the chat array and not copies.
 *
 * Extraction stores this range on each new memory so the panel can jump back
 * to the passage it came from. The window an extraction reads is not always
 * the tail of the chat: Memorize Chat works through the chat in chunks, and a
 * group member's long-term pass reads only the messages that member was part
 * of. The range has to come from the messages themselves.
 *
 * @param {Array} chat - The chat array (context.chat).
 * @param {Array} messages - Message objects taken from that array.
 * @returns {[number, number]|null} [first, last], or null when none of the messages is in the chat.
 */
export function sourceRange(chat, messages) {
  let first = -1;
  let last = -1;
  for (const msg of messages ?? []) {
    // Extraction windows sit near the end of the chat, so search from there.
    const index = (chat ?? []).lastIndexOf(msg);
    if (index < 0) continue;
    if (first < 0 || index < first) first = index;
    if (index > last) last = index;
  }
  return first < 0 ? null : [first, last];
}

/**
 * Deletes the memory at `index` and what points at it, so nothing is left
 * referring to a memory that no longer exists:
 *
 * - A memory it had replaced becomes current again. Without this the older
 *   fact would stay retired for good, with a "superseded by" link to nothing.
 * - It is taken out of other memories' `supersedes` and `contradicts` lists.
 * - It is taken out of the `memory_ids` of every entity in the registry.
 *
 * Mutates both arrays. The caller saves them.
 *
 * @param {Array<Object>} memories - The stored list the memory is in.
 * @param {number} index - Its position in that list.
 * @param {Array<Object>} [entityRegistry] - The registry that goes with the list.
 * @returns {Object|null} The removed memory, or null if there is none at that index.
 */
export function removeMemoryAt(memories, index, entityRegistry = []) {
  if (!Number.isInteger(index) || index < 0 || index >= memories.length) return null;
  const [removed] = memories.splice(index, 1);
  const id = removed?.id;
  if (!id) return removed ?? null;

  for (const mem of memories) {
    if (mem.superseded_by === id) {
      mem.superseded_by = null;
      mem.valid_to = null;
    }
    if (Array.isArray(mem.supersedes)) mem.supersedes = mem.supersedes.filter((x) => x !== id);
    if (Array.isArray(mem.contradicts)) mem.contradicts = mem.contradicts.filter((x) => x !== id);
  }
  for (const entity of entityRegistry ?? []) {
    if (Array.isArray(entity.memory_ids)) {
      entity.memory_ids = entity.memory_ids.filter((x) => x !== id);
    }
  }
  return removed;
}
