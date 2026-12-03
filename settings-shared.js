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
 * What the modules of the settings panel share: how a failed action is
 * reported, how a button that asks the model for something runs its job, and
 * the two reasons a button refuses to start.
 *
 * showError          - error toast for a failed action, with the details in the console
 * panelJob           - runs the job behind a button that calls the model: disables the button,
 *                      holds a running flag, stops quietly when the chat was switched
 * isCatchUpRunning   - true, with a warning, while Memorize Chat or a memory pass is running
 * refusedInReadOnly  - true, with a warning, when the chat is in read-only mode
 */

import { isReadOnly } from './longterm.js';
import { state, chatSwitchGuard } from './pipeline-state.js';
import { isMemorizeRunning } from './memorize.js';
import { setStatusMessage } from './ui.js';

/**
 * Shows a toastr error notification for a failed Smart Memory operation.
 * Used by all manual button handlers so failures are visible to the user.
 * @param {string} operation - Short label for what failed (e.g. "Summary generation").
 * @param {Error} err - The caught error.
 */
export function showError(operation, err) {
  console.error(`[SmartMemory] ${operation} failed:`, err);
  toastr.error(`${operation} failed. Check the browser console for details.`, 'Smart Memory', {
    timeOut: 6000,
    positionClass: 'toast-bottom-right',
  });
}

/**
 * Runs the job behind a panel button that asks the model for something.
 *
 * The button is disabled until the job ends. The job is handed `left`, a
 * check that turns true once another chat has been opened. The model can
 * take minutes, and whatever a job stores, injects or shows afterwards lands
 * in the chat that is open by then: a job passes `left` to the tier function
 * as its abort check where the function takes one, and returns right after
 * an await when `left()` is true. An error from a job whose chat was left is
 * logged and not shown.
 *
 * @param {HTMLElement} button - The clicked button.
 * @param {string} title - What the job is, for the error message.
 * @param {string} status - Status line while the job runs.
 * @param {function(function(): boolean): Promise<void>} job - Receives `left`.
 * @param {'extractionRunning'|'compactionRunning'|'continuityCheckRunning'|null} [flag] -
 *   A running flag of pipeline-state.js to hold while the job runs, which
 *   keeps the automatic pipeline from doing the same work at the same time.
 * @returns {Promise<void>}
 */
export async function panelJob(button, title, status, job, flag = null) {
  const left = chatSwitchGuard();
  const $button = $(button).prop('disabled', true);
  if (flag) state[flag] = true;
  setStatusMessage(status);
  try {
    await job(left);
  } catch (err) {
    if (left()) {
      console.error(`[SmartMemory] ${title} failed after its chat was closed:`, err);
    } else {
      showError(title, err);
      setStatusMessage('');
    }
  } finally {
    $button.prop('disabled', false);
    // After a chat change the flag was reset for the chat that is open now,
    // where another job may be holding it.
    if (flag && !left.flagsReset()) state[flag] = false;
  }
}

/**
 * Returns true and shows a warning toast if Memorize Chat, a memory pass
 * or a summary update is currently running. Use this to block manual
 * extract/clear buttons that would conflict with an in-progress job.
 * @returns {boolean}
 */
export function isCatchUpRunning() {
  // isMemorizeRunning also covers a run whose chat was left and that is
  // still finishing its last model call.
  if (isMemorizeRunning()) {
    toastr.warning(
      'Cannot do this while Memorize Chat is running. Cancel it first.',
      'Smart Memory',
      { timeOut: 4000, positionClass: 'toast-bottom-right' },
    );
    return true;
  }
  if (state.extractionRunning || state.compactionRunning) {
    toastr.warning('A memory pass is running. Try again when it has finished.', 'Smart Memory', {
      timeOut: 4000,
      positionClass: 'toast-bottom-right',
    });
    return true;
  }
  return false;
}

/**
 * True, with a message, when the chat is in read-only mode. Read-only
 * promises that nothing from this chat is written to memory. The automatic
 * pass keeps to that, and so do the buttons that extract by hand.
 * @returns {boolean}
 */
export function refusedInReadOnly() {
  if (!isReadOnly()) return false;
  toastr.warning(
    'This chat is in read-only mode, so nothing is extracted from it. Switch read-only off first.',
    'Smart Memory',
    { timeOut: 5000, positionClass: 'toast-bottom-right' },
  );
  return true;
}
