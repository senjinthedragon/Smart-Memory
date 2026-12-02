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
 * Scene break detection and scene history management.
 *
 * Detects when a scene ends - via regex heuristics (default) or an AI yes/no
 * call (optional, off by default) - then generates a mini-summary of the
 * completed scene and appends it to the per-chat scene history in chatMetadata.
 *
 * The scene in progress is tracked as a single chat index stored with the
 * chat (sceneStart): every message from that index onward belongs to it. A
 * message that opens a new scene ends the previous one, so the scene that gets
 * summarised is everything from sceneStart up to that message.
 *
 * getSceneStart              - chat index where the scene in progress began
 * setSceneStart              - records where the scene in progress begins (caller saves)
 * ensureSceneStart           - pins the start for chats that have none and clamps a stale one
 * getOpenSceneMessages       - the messages of the scene in progress
 * findLatestExchangeStart    - chat index where the latest user message and its replies begin (re-exported from parsers.js)
 * detectSceneBreakHeuristic  - pattern-based scene break check (cheap, no model call); includes dawn/sleep/wake patterns
 * detectSceneBreakAI         - AI yes/no check for scene breaks; used when scene_ai_detect is enabled
 * loadSceneHistory           - returns the stored scene history array
 * saveSceneHistory           - persists the scene history array to chatMetadata
 * clearSceneHistory          - empties scene history for the current chat and resets the scene start
 * summarizeScene             - generates a 2-3 sentence mini-summary of a scene
 * sceneSimilarity            - returns {score, semantic} between two scene summary strings
 * processSceneBreak          - orchestrates detection + summarization + dedup + storage
 * linkMemoriesToLastScene    - attaches memory ids to the most recent scene entry
 * injectSceneHistory         - pushes scene history into the prompt via setExtensionPrompt
 * getSceneParticipants       - derives the set of named characters present in a message window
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
  PROMPT_KEY_SCENES,
  SCENE_SUMMARY_MAX_CHARS,
  SCENE_FALLBACK_MESSAGES,
} from './constants.js';
import { getInjectBudget } from './memory-utils.js';
import { buildSceneDetectPrompt, SCENE_SUMMARY_PROMPT } from './prompts.js';
import {
  detectSceneBreakHeuristic,
  findLatestExchangeStart,
  formatChatExcerpt,
  fillTemplate,
} from './parsers.js';
import { smLog } from './logging.js';
import { getEmbeddingBatch, cosineSimilarity } from './embeddings.js';
import { invalidateUnifiedCache } from './unified-inject.js';
import { MACRO_NAMES, setMacroContent, isMacroActive } from './macros.js';
import { reportTierTrimStats } from './trim-stats.js';

// Re-export so index.js can import directly from scenes.js as before.
export { detectSceneBreakHeuristic, findLatestExchangeStart };

// ---- Deduplication ------------------------------------------------------

/**
 * Jaccard word-overlap similarity between two scene summary strings.
 * Used as a fallback when embeddings are unavailable.
 * @param {string} a
 * @param {string} b
 * @returns {number} Similarity in [0, 1].
 */
function sceneJaccard(a, b) {
  const aWords = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const bWords = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (aWords.size === 0 || bWords.size === 0) return 0;
  let intersection = 0;
  for (const w of aWords) if (bWords.has(w)) intersection++;
  return intersection / (aWords.size + bWords.size - intersection);
}

/**
 * Semantic similarity between two scene summary strings.
 * Uses embeddings when available and falls back to Jaccard.
 * @param {string} a
 * @param {string} b
 * @returns {Promise<{score: number, semantic: boolean}>}
 */
export async function sceneSimilarity(a, b) {
  const aKey = a.toLowerCase().trim();
  const bKey = b.toLowerCase().trim();
  const vectorMap = await getEmbeddingBatch([aKey, bKey]);
  const aVec = vectorMap.get(aKey);
  const bVec = vectorMap.get(bKey);
  if (aVec && bVec) {
    return { score: cosineSimilarity(aVec, bVec), semantic: true };
  }
  return { score: sceneJaccard(a, b), semantic: false };
}

// ---- Heuristics ---------------------------------------------------------

/**
 * Asks the model whether the message contains a scene break.
 * More accurate than the heuristic but costs one model call per message.
 * Only used when scene_ai_detect is enabled in settings.
 * @param {string} messageText - The last AI message to inspect.
 * @param {string} [previousMessageText] - The preceding AI message for context.
 * @returns {Promise<boolean>}
 */
export async function detectSceneBreakAI(messageText, previousMessageText) {
  try {
    const prompt = buildSceneDetectPrompt(messageText, previousMessageText);
    const response = await generateMemoryExtract(prompt, {
      responseLength: 5,
      task: 'scene-detect',
      quick: true,
    });
    return response?.trim().toUpperCase().startsWith('YES') ?? false;
  } catch (err) {
    console.error('[SmartMemory] AI scene break detection failed:', err);
    return false;
  }
}

// ---- Storage ------------------------------------------------------------

/**
 * Returns the scene history array for the current chat.
 * @returns {Array<{summary: string, ts: number}>}
 */
export function loadSceneHistory() {
  const context = getContext();
  return context.chatMetadata?.[META_KEY]?.sceneHistory ?? [];
}

/**
 * Persists the scene history array to chatMetadata.
 * @param {Array<{summary: string, ts: number}>} scenes
 */
export async function saveSceneHistory(scenes) {
  const context = getContext();
  if (!context.chatMetadata) context.chatMetadata = {};
  if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
  context.chatMetadata[META_KEY].sceneHistory = scenes;
  await context.saveMetadata();
}

/**
 * Empties scene history for the current chat and forgets where the scene in
 * progress began, so the next break starts again from the recent-message
 * fallback (see getSceneStart).
 */
export async function clearSceneHistory() {
  const context = getContext();
  if (context.chatMetadata?.[META_KEY]) {
    context.chatMetadata[META_KEY].sceneHistory = [];
    delete context.chatMetadata[META_KEY].sceneStart;
    ensureSceneStart();
    await context.saveMetadata();
  }
}

/**
 * Derives the set of named characters present in a message window.
 * Includes the AI character and any named user personas; excludes system messages.
 *
 * Note: NPCs invented mid-scene appear only in prose, not as message senders, so
 * they will not appear in this list. The extraction model reads the full prose and
 * catches them regardless - this list is a participant hint, not an exhaustive registry.
 *
 * @param {Object[]} messages - Chat message objects.
 * @returns {string[]} Deduplicated array of character names.
 */
export function getSceneParticipants(messages) {
  const names = new Set();
  for (const m of messages) {
    if (m.is_system) continue;
    if (m.name) names.add(m.name);
  }
  return [...names];
}

// ---- Scene in progress ---------------------------------------------------

/**
 * Returns the chat index where the scene in progress began. Every message
 * from this index to the end of the chat belongs to that scene.
 *
 * A chat with no stored start (last used before the start was tracked) falls
 * back to a short window at the end of the chat, so the first scene break
 * after an update summarises recent messages instead of the whole chat.
 *
 * @returns {number} Index into the chat array, between 0 and the chat length.
 */
export function getSceneStart() {
  const context = getContext();
  const chatLength = context.chat?.length ?? 0;
  const stored = context.chatMetadata?.[META_KEY]?.sceneStart;
  if (!Number.isInteger(stored) || stored < 0) {
    return Math.max(0, chatLength - SCENE_FALLBACK_MESSAGES);
  }
  return Math.min(stored, chatLength);
}

/**
 * Records where the scene in progress begins. Only updates chatMetadata in
 * memory - the caller saves, usually together with the scene history.
 * @param {number} index - Chat index of the first message of the scene.
 */
export function setSceneStart(index) {
  const context = getContext();
  if (!context.chatMetadata) context.chatMetadata = {};
  if (!context.chatMetadata[META_KEY]) context.chatMetadata[META_KEY] = {};
  context.chatMetadata[META_KEY].sceneStart = Math.max(0, Math.floor(index));
}

/**
 * Makes the stored scene start usable for the chat as it is now: pins the
 * fallback for a chat that has none, and pulls a start that points past the
 * end of the chat (messages were deleted, or the chat is a shorter branch)
 * back to the end. Called on chat load, after a message is deleted, and
 * before each scene break check.
 *
 * Does nothing for a chat that holds no Smart Memory data yet, so opening a
 * chat never writes to it. Such a chat is pinned once its first data exists.
 */
export function ensureSceneStart() {
  if (!getContext().chatMetadata?.[META_KEY]) return;
  setSceneStart(getSceneStart());
}

/**
 * Returns the messages of the scene in progress.
 * @returns {Array} Message objects from the scene start to the end of the chat.
 */
export function getOpenSceneMessages() {
  return (getContext().chat ?? []).slice(getSceneStart());
}

// ---- Scene summary ------------------------------------------------------

/**
 * Generates a 2-3 sentence narrative mini-summary of the messages in a completed scene.
 * The summary is stored in scene history and later injected as past-scene context.
 * @param {Array} sceneMessages - Message objects from the completed scene.
 * @returns {Promise<string|null>} The summary text, or null if generation failed.
 */
export async function summarizeScene(sceneMessages) {
  const settings = extension_settings[MODULE_NAME];
  try {
    // A long scene keeps its opening and its ending so the summary covers how
    // it began and how it concluded while the prompt stays affordable on
    // local hardware.
    const sceneText = formatChatExcerpt(sceneMessages, SCENE_SUMMARY_MAX_CHARS, 0.25);

    if (!sceneText.trim()) return null;

    // A function replacement keeps "$" sequences in the chat text literal.
    const prompt = fillTemplate(SCENE_SUMMARY_PROMPT, 'scene_text', sceneText);

    const response = await generateMemoryExtract(prompt, {
      responseLength: settings.scene_summary_length ?? 200,
      task: 'scene-summary',
    });

    return response?.trim() || null;
  } catch (err) {
    console.error('[SmartMemory] Scene summary failed:', err);
    throw err;
  }
}

// ---- Orchestration ------------------------------------------------------

/**
 * Checks the latest message for a scene break and, if found, summarizes
 * the completed scene and appends it to scene history.
 *
 * Uses AI detection if scene_ai_detect is enabled, otherwise heuristics.
 * Respects scene_max_history - oldest scenes are dropped when the limit is exceeded.
 *
 * When a break is accepted the scene in progress is moved to nextSceneStart,
 * so the following break summarises only what happened after this one.
 *
 * @param {string} lastMessageText - Text of the latest exchange (user message and reply).
 * @param {Array} sceneMessages - Messages of the scene that ends if this is a break: everything from the scene start up to, but not including, the latest exchange.
 * @param {string} [previousAiMessage] - The preceding AI message for context (AI detection only).
 * @param {Function|null} [abortCheck] - Optional zero-arg function; if it returns true the write is skipped (chat switched).
 * @param {number|null} [nextSceneStart] - Chat index of the first message of the new scene. Stored when a break is accepted; null leaves the scene start alone.
 * @returns {Promise<boolean>} True if a scene break was detected and processed.
 */
export async function processSceneBreak(
  lastMessageText,
  sceneMessages,
  previousAiMessage,
  abortCheck = null,
  nextSceneStart = null,
) {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.scene_enabled) return false;

  // Require a minimum number of messages in the scene before accepting a
  // break. Without this, the heuristic can fire multiple times in quick
  // succession at the start of a new scene (e.g. several messages all
  // describing a morning wake-up), producing summaries of a scene that has
  // not had a chance to develop.
  const minMessages = settings.scene_min_messages ?? 5;
  const nonSystemMessages = sceneMessages.filter((m) => m.mes && !m.is_system);
  if (nonSystemMessages.length < minMessages) {
    smLog(
      `[SmartMemory] Scene break suppressed - only ${nonSystemMessages.length}/${minMessages} messages in the scene.`,
    );
    return false;
  }

  const isBreak = settings.scene_ai_detect
    ? await detectSceneBreakAI(lastMessageText, previousAiMessage)
    : detectSceneBreakHeuristic(lastMessageText);

  if (!isBreak) return false;

  smLog('[SmartMemory] Scene break detected.');

  const summary = await summarizeScene(sceneMessages);
  if (!summary) return false;

  const history = loadSceneHistory();

  // Do not store the summary if it is too similar to any of the last three
  // stored scenes. Checking a small window guards against scene descriptions
  // that repeat after a few exchanges (e.g. slow-paced scenes that the
  // detector splits in two). Uses semantic embeddings when available, falling
  // back to Jaccard. Cosine threshold 0.82 catches rephrased versions of the
  // same scene that Jaccard misses due to varied wording.
  // The break itself still stands: the scene start moves on either way, so
  // the same messages are not summarised again at the next break.
  let duplicate = false;
  for (const candidate of history.slice(-3)) {
    const { score, semantic } = await sceneSimilarity(summary, candidate.summary);
    const threshold = semantic ? 0.82 : 0.55;
    if (score >= threshold) {
      smLog(
        `[SmartMemory] Scene summary too similar to a recent scene (${semantic ? 'semantic' : 'jaccard'} ${score.toFixed(3)}) - not stored.`,
      );
      duplicate = true;
      break;
    }
  }

  if (!duplicate) {
    const max = settings.scene_max_history ?? 5;

    // source_memory_ids is populated after extraction via linkMemoriesToLastScene.
    history.push({ summary, ts: Date.now(), source_memory_ids: [] });
    if (history.length > max) history.splice(0, history.length - max);
  }

  if (abortCheck?.()) return false;
  if (Number.isInteger(nextSceneStart)) setSceneStart(nextSceneStart);
  await saveSceneHistory(history);
  return true;
}

// ---- Source memory linking ----------------------------------------------

/**
 * Attaches memory ids to the most recent scene entry in history.
 * Called after extraction so each scene knows which memories it produced.
 *
 * Only adds ids that are not already present to avoid duplicates when
 * multiple extraction passes run against the same scene.
 *
 * @param {string[]} memoryIds - Ids of memories extracted during this scene.
 * @returns {Promise<void>}
 */
export async function linkMemoriesToLastScene(memoryIds) {
  if (!memoryIds || memoryIds.length === 0) return;
  const history = loadSceneHistory();
  if (history.length === 0) return;

  const last = history[history.length - 1];
  if (!Array.isArray(last.source_memory_ids)) last.source_memory_ids = [];

  const existing = new Set(last.source_memory_ids);
  for (const id of memoryIds) {
    if (id && !existing.has(id)) {
      last.source_memory_ids.push(id);
      existing.add(id);
    }
  }

  await saveSceneHistory(history);
}

// ---- Injection ----------------------------------------------------------

/**
 * Injects the scene history into the prompt via setExtensionPrompt.
 * Clears the slot if scene detection is disabled or no history exists.
 */
export function injectSceneHistory() {
  const settings = extension_settings[MODULE_NAME];
  if (!settings.scene_enabled) {
    setMacroContent(MACRO_NAMES.scenes, '');
    setExtensionPrompt(PROMPT_KEY_SCENES, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_SCENES);
    return;
  }

  const history = loadSceneHistory();
  if (history.length === 0) {
    setMacroContent(MACRO_NAMES.scenes, '');
    setExtensionPrompt(PROMPT_KEY_SCENES, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_SCENES);
    return;
  }

  // Trim to token budget: drop oldest scenes (from the front) until we fit.
  // If a single scene still exceeds the budget, hard-truncate so the injection
  // is always within the cap regardless of individual summary length.
  const budget = getInjectBudget('scenes', settings);
  const fullText = history.map((sc, i) => `Scene ${i + 1}: ${sc.summary}`).join('\n');
  const fullTokens = estimateTokens(`Previous scenes:\n${fullText}`);
  const trimmed = [...history];
  while (trimmed.length > 1) {
    const text = trimmed.map((sc, i) => `Scene ${i + 1}: ${sc.summary}`).join('\n');
    if (estimateTokens(text) <= budget) break;
    trimmed.shift();
  }

  let text = trimmed.map((sc, i) => `Scene ${i + 1}: ${sc.summary}`).join('\n');
  if (estimateTokens(text) > budget) {
    const ratio = budget / estimateTokens(text);
    text = text.slice(0, Math.floor(text.length * ratio)).trim();
  }
  const content = `Previous scenes:\n${text}`;
  reportTierTrimStats(PROMPT_KEY_SCENES, estimateTokens(content), fullTokens);

  setMacroContent(MACRO_NAMES.scenes, content);
  if (isMacroActive(MACRO_NAMES.scenes)) {
    setExtensionPrompt(PROMPT_KEY_SCENES, '', extension_prompt_types.NONE, 0);
    invalidateUnifiedCache(PROMPT_KEY_SCENES);
    return;
  }

  setExtensionPrompt(
    PROMPT_KEY_SCENES,
    content,
    settings.scene_position ?? extension_prompt_types.IN_PROMPT,
    settings.scene_depth ?? 6,
    false,
    settings.scene_role ?? extension_prompt_roles.SYSTEM,
  );
}
