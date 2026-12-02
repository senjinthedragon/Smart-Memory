// A scripted stand-in for the memory model, shared by the tests that run real
// extension code. It works out which task a prompt belongs to from wording
// that only that task's prompt contains, answers with what the test scripted
// for that task, and records every call in order.

import { setModel } from './host.mjs';

// Checked in order: more specific markers first.
const TASK_MARKERS = [
  ['session-consolidation', '[SESSION MEMORY CONSOLIDATION TASK'],
  ['session', '[SESSION MEMORY EXTRACTION'],
  ['longterm-consolidation', '[MEMORY CONSOLIDATION TASK'],
  ['longterm', '[MEMORY EXTRACTION TASK'],
  ['arc-summary', '[ARC SUMMARY'],
  ['arcs', '[STORY ARC EXTRACTION'],
  ['relationships', '[RELATIONSHIP HISTORY TASK'],
  ['triggers', '[KEYWORD TASK'],
  ['profiles', '[PROFILE GENERATION TASK'],
  ['state-ledger', '[STATE EXTRACTION TASK'],
  ['epistemic', '[EPISTEMIC EXTRACTION TASK'],
  ['supersession', '[MEMORY CLASSIFICATION'],
  ['continuity-repair', '[CONTINUITY REPAIR TASK'],
  ['continuity', '[CONTINUITY CHECK'],
  ['canon', '[CANON SUMMARY TASK'],
  ['scene-detect', 'mark the start of a new scene?'],
  ['scene-summary', 'summary of the following scene'],
];

/**
 * Names the task a prompt belongs to.
 * @param {string} prompt
 * @returns {string} A task name from TASK_MARKERS, or 'other'.
 */
export function taskOf(prompt) {
  return TASK_MARKERS.find(([, marker]) => prompt.includes(marker))?.[0] ?? 'other';
}

/**
 * Installs a fake model that answers per task and records what it was asked.
 * A task without a scripted answer gets an empty string, which every tier
 * treats as "nothing to store".
 *
 * @param {Object<string, string|function(string): (string|Promise<string>)>} [answers] - Answer per task name.
 * @returns {Array<{task: string, prompt: string}>} The calls, filled in as they happen.
 */
export function scriptedModel(answers = {}) {
  const calls = [];
  setModel(async (prompt) => {
    const task = taskOf(prompt);
    calls.push({ task, prompt });
    const answer = answers[task] ?? '';
    return typeof answer === 'function' ? await answer(prompt) : answer;
  });
  return calls;
}

/**
 * The task names of a list of recorded calls, in order.
 * @param {Array<{task: string}>} calls
 * @returns {string[]}
 */
export const tasks = (calls) => calls.map((c) => c.task);
