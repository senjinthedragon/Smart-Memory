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
 * Trigger keyword generation shared by the long-term and session tiers.
 *
 * Triggers are a few model-suggested keywords stored on a memory (synonyms,
 * broader categories, situational cues) that let retrieval surface it when
 * the conversation touches the subject without using the memory's own words.
 *
 * generateTriggersForMemories - asks the model for the keywords of the memories that still need them, several per call
 */

import { TRIGGER_BATCH_SIZE, TRIGGER_MAX_ATTEMPTS } from './constants.js';
import { generateMemoryExtract } from './generate.js';
import { smLog } from './logging.js';
import { filterTriggersByFrequency, planTriggerBatches } from './memory-utils.js';
import { parseTriggerResponse, parseTriggerBatchResponse } from './parsers.js';
import { buildTriggerGenerationPrompt, buildTriggerBatchPrompt } from './prompts.js';

/**
 * Generates trigger keywords for the memories that still need them and writes
 * them onto the memory objects in place. The caller saves the list.
 *
 * Memories are grouped by planTriggerBatches, so a pass costs one model call
 * per batch instead of one per memory. Batches run one after another - the
 * backend serialises requests anyway and parallel calls risk running out of
 * VRAM. A memory that comes back without usable keywords has its
 * trigger_attempts counter raised, and is no longer asked about once it
 * reaches TRIGGER_MAX_ATTEMPTS.
 *
 * @param {Array<Object>} fresh - Memories stored this pass.
 * @param {Array<Object>} backlog - Older active memories that may be back-filled. Pass [] to skip back-filling.
 * @param {Array<Object>} allActive - Every active memory of the tier, used to drop keywords that match too many of them.
 * @param {string} [label='Triggers'] - Prefix for the verbose log lines.
 * @returns {Promise<number>} How many memories received keywords.
 */
export async function generateTriggersForMemories(fresh, backlog, allActive, label = 'Triggers') {
  const batches = planTriggerBatches(fresh, backlog, TRIGGER_BATCH_SIZE, TRIGGER_MAX_ATTEMPTS);
  let filled = 0;

  for (const batch of batches) {
    const contents = batch.map((m) => m.content);
    let lists;
    try {
      if (batch.length === 1) {
        const response = await generateMemoryExtract(buildTriggerGenerationPrompt(contents[0]), {
          responseLength: 60,
          task: 'triggers',
          quick: true,
        });
        lists = [parseTriggerResponse(response, contents[0])];
      } else {
        const response = await generateMemoryExtract(buildTriggerBatchPrompt(contents), {
          responseLength: 60 * batch.length,
          task: 'triggers',
          quick: true,
        });
        lists = parseTriggerBatchResponse(response, contents);
      }
    } catch (err) {
      smLog(`[SmartMemory] ${label}: generation failed: ${err.message}`);
      lists = contents.map(() => []);
    }

    batch.forEach((mem, i) => {
      mem.triggers = filterTriggersByFrequency(lists[i] ?? [], allActive);
      if (mem.triggers.length > 0) {
        filled++;
        delete mem.trigger_attempts;
      } else {
        mem.trigger_attempts = (mem.trigger_attempts ?? 0) + 1;
      }
      smLog(`[SmartMemory] ${label} for "${mem.content.slice(0, 50)}": ${mem.triggers.join(', ')}`);
    });
  }

  return filled;
}
