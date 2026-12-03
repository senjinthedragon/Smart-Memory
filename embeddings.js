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
 * Semantic embedding support for memory deduplication and supersession detection.
 *
 * Supports two embedding sources: Ollama (/api/embed) and any OpenAI-compatible
 * endpoint (/v1/embeddings). Cosine similarity between vectors catches near-paraphrase
 * duplicates that word-overlap (Jaccard) misses - e.g. "Finn is Senjin's anchor" vs
 * "Finn serves as Senjin's emotional foundation" score near-zero in Jaccard but
 * ~0.92 in cosine space.
 *
 * Falls back to Jaccard automatically when embeddings are disabled, the model
 * is not available, or the API call fails - so the system degrades gracefully
 * for users who have not configured an embedding source.
 *
 * getEmbeddingBatch        - fetches vectors for multiple texts in one API call
 * embeddingEndpoint        - the address an embedding request goes to, from the URL as the user typed it
 * cosineSimilarity         - re-exported from similarity.js for callers that import here
 * batchVerify              - compares candidates against existing memories; returns
 *                            passed (new), superseded (pattern-confirmed updates),
 *                            uncertain (same-topic pairs for model confirmation), and
 *                            rejected (duplicates)
 * countAsRepeat            - settles one uncertain pair as "the stored memory again":
 *                            candidate dropped, stored memory confirmed
 * dropNearDuplicates       - settles the uncertain pairs without a model call: those
 *                            that scored as duplicates count as repeats
 * clearEmbeddingCache      - clears the in-session cache (call on chat change)
 * hasEmbeddingFailed       - returns true while embedding calls fail
 * getEmbeddingFailure      - what went wrong with the last embedding call, in words for the user
 * clearEmbeddingFailed     - forgets the failure (call when the user re-enables or reconfigures)
 * getHardwareProfile       - returns the active hardware profile ('a' or 'b')
 * saveEmbeddingApiKey - writes the API key to extension_settings
 * hasEmbeddingApiKey  - returns true when an API key is configured
 */

import { extension_settings } from '../../../extensions.js';
import { saveSettingsDebounced } from '../../../../script.js';
import { MODULE_NAME } from './constants.js';
import { memory_sources } from './generate.js';
import { cosineSimilarity, jaccardSimilarity, hasStateChangeMarker } from './similarity.js';

// In-session embedding cache: normalized text -> vector.
// Embeddings are deterministic for a given text + model, so caching within a
// session avoids redundant API calls during catch-up mode. Cleared on chat change.
const embeddingCache = new Map();

// Which source, server and model the cached vectors came from. Vectors of
// two models cannot be compared: with different lengths every similarity is
// 0 and deduplication stops matching, with equal lengths the scores are
// noise. The cache is emptied when any of the three changes.
let embeddingCacheOrigin = '';

// What went wrong with the last embedding request, in words for the user, or
// null while requests succeed. The panel shows its notice while this is set
// and the connection test prints it.
let embeddingFailure = null;

// Tracks whether the user has already been warned about an embedding failure
// this session so we don't spam a toastr on every extraction pass.
let embeddingWarnedThisSession = false;

/**
 * Returns the address an embedding request goes to.
 *
 * Providers show their address in different forms and users paste what they
 * see: the bare server, the base ending in /v1, or the whole endpoint. A URL
 * that already ends in the endpoint is used as it is, which also covers
 * servers whose embeddings path is not under /v1.
 *
 * @param {object} settings - The extension settings (embedding_source, embedding_url).
 * @returns {string}
 */
export function embeddingEndpoint(settings) {
  const base = String(settings.embedding_url || 'http://localhost:11434')
    .trim()
    .replace(/\/+$/, '');
  if ((settings.embedding_source ?? 'ollama') === 'openai_compatible') {
    if (/\/embeddings$/i.test(base)) return base;
    return /\/v1$/i.test(base) ? `${base}/embeddings` : `${base}/v1/embeddings`;
  }
  return /\/api\/embed$/i.test(base) ? base : `${base}/api/embed`;
}

/**
 * Pulls the server's own explanation out of an error response. OpenAI-style
 * servers answer { error: { message } }, Ollama answers { error: "..." }.
 * @param {string} body - The response body as text.
 * @returns {string} At most 200 characters, empty when there is nothing readable.
 */
function serverErrorText(body) {
  let text = '';
  try {
    const data = JSON.parse(body);
    const error = data?.error;
    text = (typeof error === 'string' ? error : error?.message) || data?.message || '';
  } catch {
    // Not JSON: a short plain-text answer is worth showing, an HTML error page is not.
    if (!/^\s*</.test(body)) text = body;
  }
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Asks the embedding server for the vectors of a list of texts.
 * @param {object} settings - The extension settings.
 * @param {string[]} texts
 * @returns {Promise<Array>} One entry per text, in order; an entry the server left out is null.
 * @throws {Error} With a message written for the user: what was asked, what came back, what to check.
 */
async function requestVectors(settings, texts) {
  const openai = (settings.embedding_source ?? 'ollama') === 'openai_compatible';
  const endpoint = embeddingEndpoint(settings);
  // Without a scheme the browser would resolve the address against
  // SillyTavern's own and report a 404 from the wrong server.
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new Error('The embedding URL has to start with http:// or https://.');
  }
  const model = settings.embedding_model || 'nomic-embed-text';

  const headers = { 'Content-Type': 'application/json' };
  const apiKey = openai ? settings.embedding_api_key || '' : '';
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  const body = openai
    ? { input: texts, model }
    : {
        input: texts,
        model,
        keep_alive: settings.embedding_keep ? -1 : undefined,
        truncate: true,
      };

  let response;
  try {
    response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch {
    // The browser gives no reason for a failed request: a server that is
    // down and one that refuses requests from a web page look the same.
    // Ollama refuses pages it does not know, which is the usual cause when
    // SillyTavern is opened from another device.
    throw new Error(
      openai
        ? `Could not reach ${endpoint}. The server is not running, the address is wrong, or it does not accept requests from a browser.`
        : `Could not reach ${endpoint}. Ollama is not running, the address is wrong, or Ollama does not accept requests from the address you open SillyTavern with (that is set with OLLAMA_ORIGINS).`,
    );
  }

  if (!response.ok) {
    let raw = '';
    try {
      raw = await response.text();
    } catch {
      // No readable body: the status alone is reported.
    }
    const said = serverErrorText(raw);
    let check = 'Check the URL and the model name.';
    if (openai && (response.status === 401 || response.status === 403)) {
      check = apiKey
        ? 'The server did not accept the API key.'
        : 'The server wants an API key. Embeddings have a key field of their own: the Memory LLM key is not used here.';
    } else if (response.status === 429) {
      check = 'The provider is limiting requests or the account is out of credit.';
    } else if (response.status >= 500) {
      check = 'The server itself failed. Its log will say more.';
    }
    throw new Error(
      `${endpoint} answered with error ${response.status}${said ? ` ("${said}")` : ''}. ${check}`,
    );
  }

  const data = await response.json().catch(() => null);
  const vectors = openai
    ? Array.isArray(data?.data) && data.data.map((entry) => entry?.embedding ?? null)
    : data?.embeddings;
  if (!Array.isArray(vectors) || !vectors.some((v) => Array.isArray(v) && v.length > 0)) {
    throw new Error(
      `${endpoint} answered, but not with embeddings. Check that the URL is the address of an embeddings API and that "${model}" is an embedding model.`,
    );
  }
  return vectors;
}

/**
 * Fetches embedding vectors for a list of texts in a single API call.
 * Texts already in the cache are not re-fetched. Returns a Map from
 * normalized text to vector. Any text that fails (bad response, network
 * error) will be absent from the returned Map - callers fall back to Jaccard.
 * A failed request is remembered (getEmbeddingFailure) and announced once per
 * session, with the reason.
 * @param {string[]} texts
 * @param {object} [options]
 * @param {boolean} [options.fresh=false] - Ask the server even for texts that are cached. For the
 *   connection test, which would otherwise report success from the cache with the server down.
 * @param {boolean} [options.quiet=false] - No toast on failure. For the connection test, which
 *   prints the reason next to its button.
 * @returns {Promise<Map<string, number[]>>}
 */
export async function getEmbeddingBatch(texts, { fresh = false, quiet = false } = {}) {
  const settings = extension_settings[MODULE_NAME];
  const result = new Map();

  if (!settings.embedding_enabled || !Array.isArray(texts) || texts.length === 0) return result;

  const normalized = texts.map((t) => String(t || '').trim()).filter(Boolean);
  if (normalized.length === 0) return result;

  const origin = [
    settings.embedding_source ?? 'ollama',
    settings.embedding_url ?? '',
    settings.embedding_model ?? '',
  ].join('|');
  if (origin !== embeddingCacheOrigin) {
    embeddingCache.clear();
    embeddingCacheOrigin = origin;
  }

  // Populate from cache first - only fetch what is missing.
  const uncached = [];
  for (const text of normalized) {
    if (!fresh && embeddingCache.has(text)) {
      result.set(text, embeddingCache.get(text));
    } else {
      uncached.push(text);
    }
  }

  if (uncached.length === 0) return result;

  let vectors;
  try {
    vectors = await requestVectors(settings, uncached);
  } catch (err) {
    // Callers fall back to Jaccard. A rejected key or an unknown model is
    // reported like an unreachable server: either way deduplication runs on
    // word overlap until it is fixed, and the user should know.
    embeddingFailure = err.message;
    if (!quiet && !embeddingWarnedThisSession) {
      embeddingWarnedThisSession = true;
      toastr?.warning(
        `Embeddings are not working, falling back to keyword matching. ${err.message}`,
        'Smart Memory',
        // The reason can quote the server's answer.
        { timeOut: 12000, escapeHtml: true },
      );
    }
    return result;
  }
  embeddingFailure = null;

  for (let i = 0; i < uncached.length; i++) {
    const vector = vectors[i];
    if (Array.isArray(vector) && vector.length > 0) {
      embeddingCache.set(uncached[i], vector);
      result.set(uncached[i], vector);
    }
  }

  return result;
}

// cosineSimilarity, jaccardSimilarity, STATE_CHANGE_PATTERNS, and hasStateChangeMarker
// live in similarity.js (no ST runtime deps) so unit tests can load embeddings
// consumers without pulling in extensions.js. Re-exported here for callers that
// already import from embeddings.js.
export { cosineSimilarity } from './similarity.js';

/**
 * Writes the embedding API key to extension_settings.
 * @param {string} value
 */
export function saveEmbeddingApiKey(value) {
  extension_settings[MODULE_NAME].embedding_api_key = value;
  saveSettingsDebounced();
}

/**
 * Returns true when an embedding API key is configured.
 * @returns {boolean}
 */
export function hasEmbeddingApiKey() {
  return !!extension_settings[MODULE_NAME]?.embedding_api_key;
}

/**
 * Returns true while embedding calls fail: the last one did not come back
 * with vectors. Used by the UI to show a persistent warning when embeddings
 * are falling back to keyword matching.
 * @returns {boolean}
 */
export function hasEmbeddingFailed() {
  return embeddingFailure !== null;
}

/**
 * Returns what went wrong with the last embedding call: what was asked, what
 * the server answered and what to check.
 * @returns {string|null} Null while embedding calls succeed.
 */
export function getEmbeddingFailure() {
  return embeddingFailure;
}

/**
 * Forgets the embedding failure. Call when the user re-enables embeddings
 * or changes the URL/model so the next call gets a fresh chance, and is
 * announced again if it fails too.
 */
export function clearEmbeddingFailed() {
  embeddingFailure = null;
  embeddingWarnedThisSession = false;
}

/**
 * Returns the active hardware profile: 'a' (local/low-VRAM) or 'b' (hosted).
 *
 * Auto-detects from the configured memory source:
 *   - ollama or webllm -> Profile A
 *   - main or openai_compatible -> Profile B
 *
 * Can be overridden by the user in settings (hardware_profile: 'a' | 'b').
 *
 * Defined here (rather than index.js) so all modules can import it without
 * creating circular dependencies.
 *
 * @returns {'a'|'b'}
 */
export function getHardwareProfile() {
  const s = extension_settings[MODULE_NAME] ?? {};
  const override = s.hardware_profile ?? 'auto';
  if (override === 'a') return 'a';
  if (override === 'b') return 'b';
  const source = s.source ?? memory_sources.main;
  return source === memory_sources.ollama || source === memory_sources.webllm ? 'a' : 'b';
}

/**
 * Batch-verifies a list of candidate memories against existing memories,
 * classifying each candidate into one of three buckets:
 *
 *   passed     - genuinely new information, should be added
 *   superseded - same topic as an existing memory but state has changed;
 *                the existing memory should be retired and this one added
 *   (neither)  - near-duplicate with no state change; silently dropped
 *
 * All unique texts are embedded in a single API call, then cosine similarity
 * is computed locally. Falls back to Jaccard when embeddings are unavailable.
 *
 * Supersession heuristic (Profile A - no model call):
 *   When a candidate scores above the "same-topic" lower threshold against an
 *   existing memory of the same type, AND the candidate text contains a
 *   state-change marker (e.g. "no longer", "moved to", "became"), it is
 *   classified as superseding the best-matching existing memory rather than
 *   being rejected as a duplicate.
 *
 * Thresholds (semantic / Jaccard fallback):
 *   duplicate threshold  0.82 / 0.65  - above this, same-type = duplicate
 *   same-topic threshold 0.55 / 0.40  - above this, same-topic check applies
 *   cross-type duplicate 0.88 / 0.75
 *
 * @param {Array<{content: string, type: string, id?: string}>} candidates
 * @param {Array<{content: string, type: string, id?: string}>} existing
 * @returns {Promise<{passed: Set<string>, superseded: Map<string, string>, confirmed: Set<string>, uncertain: Array, semantic: boolean}>}
 *   passed     - Set of candidate content strings (lowercase) that are new
 *   superseded - Map from candidate content string to the id of the existing
 *                memory it replaces (only present when ex.id is available)
 *   confirmed  - Set of existing memory ids that were re-extracted this pass
 *                (duplicate candidate matched them, confirming they are still true)
 *   uncertain  - Pairs that scored above the same-topic threshold but had no
 *                state-change pattern; the caller should run a model confirmation
 *                call (method B) for each before deciding
 *                Each entry: { candText, candObj, existingId, existingContent, score, nearDuplicate }
 *                nearDuplicate is true when the pair scored as a duplicate. The
 *                candidate is in `passed` all the same: the caller settles each
 *                pair, by asking the model or with dropNearDuplicates
 *   semantic   - true if cosine similarity was used, false if Jaccard
 */
export async function batchVerify(candidates, existing) {
  const passed = new Set();
  const superseded = new Map(); // candContent -> existingId
  const confirmed = new Set(); // existingId -> confirmed this extraction pass
  const uncertain = []; // pairs for model confirmation (B)
  if (!candidates || candidates.length === 0)
    return { passed, superseded, confirmed, uncertain, semantic: false };

  // Embed all unique texts in one call.
  const allTexts = [
    ...candidates.map((m) =>
      String(m.content || '')
        .toLowerCase()
        .trim(),
    ),
    ...existing.map((m) =>
      String(m.content || '')
        .toLowerCase()
        .trim(),
    ),
  ];
  const vectorMap = await getEmbeddingBatch(allTexts);
  const anyEmbeddings = vectorMap.size > 0;

  // Hoist the profile lookup: it can't change mid-pass and calling it inside
  // the inner loop is pure overhead proportional to candidates * existing.
  const profile = getHardwareProfile();

  for (const cand of candidates) {
    const candText = String(cand.content || '')
      .toLowerCase()
      .trim();
    const candVec = anyEmbeddings ? (vectorMap.get(candText) ?? null) : null;
    const candHasStateChange = hasStateChangeMarker(candText);

    let isDuplicate = false;
    let confirmedId = null; // id of the existing memory being confirmed by this duplicate
    let bestSupersessionScore = 0;
    let bestSupersessionId = null;
    // Best same-type pair above the same-topic threshold that had no pattern match.
    // Collected so the caller can run a model confirmation call (B) if needed.
    let bestUncertainScore = 0;
    let bestUncertainId = null;
    let bestUncertainContent = null;
    // True when that pair scored as a duplicate, not just as the same topic.
    let bestUncertainNearDuplicate = false;

    for (const ex of existing) {
      const exText = String(ex.content || '')
        .toLowerCase()
        .trim();
      const exVec = anyEmbeddings ? (vectorMap.get(exText) ?? null) : null;

      // Choose scoring method and thresholds. Fall back to Jaccard with its
      // own thresholds when either vector is missing - mixing methods and
      // thresholds produces wrong results.
      //
      // Profile B (hosted) uses slightly higher dup thresholds so nuanced
      // memories from powerful models are less likely to be incorrectly
      // rejected as duplicates of semantically adjacent but distinct facts.
      // Profile B also uses a lower same-topic threshold to catch more
      // supersession candidates, since hosted models write more varied prose.
      let score, dupThreshold, crossDupThreshold, sameTopicThreshold;
      if (candVec && exVec) {
        score = cosineSimilarity(candVec, exVec);
        if (profile === 'b') {
          dupThreshold = 0.85;
          crossDupThreshold = 0.91;
          sameTopicThreshold = 0.52;
        } else {
          dupThreshold = 0.82;
          crossDupThreshold = 0.88;
          sameTopicThreshold = 0.55;
        }
      } else {
        score = jaccardSimilarity(candText, exText);
        if (profile === 'b') {
          dupThreshold = 0.68;
          crossDupThreshold = 0.78;
          sameTopicThreshold = 0.38;
        } else {
          dupThreshold = 0.65;
          crossDupThreshold = 0.75;
          sameTopicThreshold = 0.4;
        }
      }

      const isSameType = ex.type === cand.type;
      const effectiveDupThreshold = isSameType ? dupThreshold : crossDupThreshold;

      if (score >= effectiveDupThreshold) {
        // High similarity: would normally be a duplicate. If the candidate
        // contains a state-change marker it is superseding this fact instead.
        // Without a pattern, mark as uncertain so B can make the call.
        // Exception: if the content is identical after normalization, always
        // treat as a duplicate - a memory cannot supersede itself.
        const contentIdentical = candText === exText;
        if (isSameType && ex.id && !contentIdentical) {
          if (candHasStateChange && score > bestSupersessionScore) {
            bestSupersessionScore = score;
            bestSupersessionId = ex.id;
          } else if (!candHasStateChange && score > bestUncertainScore) {
            bestUncertainScore = score;
            bestUncertainId = ex.id;
            bestUncertainContent = ex.content;
            bestUncertainNearDuplicate = true;
          }
        } else {
          isDuplicate = true;
          confirmedId = ex.id ?? null;
          break;
        }
      } else if (isSameType && score >= sameTopicThreshold && ex.id) {
        if (candHasStateChange && score > bestSupersessionScore) {
          // Medium similarity on same topic + state-change marker: likely supersession.
          bestSupersessionScore = score;
          bestSupersessionId = ex.id;
        } else if (!candHasStateChange && score > bestUncertainScore) {
          // Same topic, no pattern - let B decide.
          bestUncertainScore = score;
          bestUncertainId = ex.id;
          bestUncertainContent = ex.content;
          bestUncertainNearDuplicate = false;
        }
      }
    }

    if (isDuplicate) {
      // The candidate matched an existing memory - that memory is confirmed still true.
      if (confirmedId) confirmed.add(confirmedId);
      continue; // silently drop the candidate
    }

    if (bestSupersessionId !== null) {
      // Pattern confirmed supersession.
      superseded.set(candText, bestSupersessionId);
      passed.add(candText);
    } else {
      passed.add(candText);
      // Queue for model confirmation if there was a same-topic pair with no pattern.
      if (bestUncertainId !== null) {
        uncertain.push({
          candText,
          candObj: cand,
          existingId: bestUncertainId,
          existingContent: bestUncertainContent,
          score: bestUncertainScore,
          nearDuplicate: bestUncertainNearDuplicate,
        });
      }
    }
  }

  return { passed, superseded, confirmed, uncertain, semantic: anyEmbeddings };
}

/**
 * Records that the candidate of an uncertain pair is the stored memory again
 * in other words: it is not stored, and the memory it repeats counts as
 * confirmed.
 *
 * @param {{passed: Set<string>, confirmed: Set<string>}} result - A batchVerify result; changed in place.
 * @param {{candText: string, existingId: string}} pair - One entry of its `uncertain` list.
 */
export function countAsRepeat(result, pair) {
  result.passed.delete(pair.candText);
  result.confirmed.add(pair.existingId);
}

/**
 * Settles the uncertain pairs of a batchVerify result without asking the
 * model: a candidate that scored as a duplicate of a stored memory and has
 * no state-change marker is counted as a repeat of it. Same-topic pairs
 * below the duplicate threshold stay new memories.
 *
 * For a tier that does not spend a model call on confirmation (session).
 *
 * @param {{passed: Set<string>, confirmed: Set<string>, uncertain: Array}} result - A batchVerify result; changed in place.
 */
export function dropNearDuplicates(result) {
  for (const pair of result.uncertain) {
    if (pair.nearDuplicate) countAsRepeat(result, pair);
  }
}

/**
 * Clears the in-session embedding cache.
 * Called on CHAT_CHANGED / CHAT_LOADED to prevent unbounded memory growth.
 */
export function clearEmbeddingCache() {
  embeddingCache.clear();
}
