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
 * Read-only mode: a stretch of chat that leaves the stored memories alone
 * until the user decides what happens to it.
 *
 * While it is on, the automatic pipeline skips every tier that writes. When
 * it is switched off the user chooses: commit (the session is read into
 * memory as if read-only had never been on) or discard (what leaked into
 * session memory is removed and the session's messages are hidden from the
 * prompt). Closing the question without choosing leaves read-only on.
 *
 * The flag and the start of the session are stored per chat by the helpers
 * in longterm.js (isReadOnly, setReadOnly, getReadOnlyStartIndex, ...).
 *
 * startReadOnly - switches read-only on and notes where the session starts
 * endReadOnly   - asks what to do with the session and switches read-only off
 */

import { getContext } from '../../../extensions.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { hideChatMessageRange } from '../../../../scripts/chats.js';
import {
  setReadOnly,
  getReadOnlyStartIndex,
  getReadOnlyStartTime,
  setReadOnlyStartIndex,
} from './longterm.js';
import { purgeSessionMemoriesSince } from './session.js';
import { state, chatSwitchGuard } from './pipeline-state.js';
import { isMemorizeRunning, commitReadOnlyWindow } from './memorize.js';

/**
 * Switches read-only on for the open chat. The session starts at the next
 * message.
 * @returns {Promise<void>}
 */
export async function startReadOnly() {
  // The start index also records the time, which is what session memories
  // are purged by if the session is discarded. Flag and index are written
  // together: each call looks up the open chat itself, so awaiting one before
  // starting the other could split them over two chats.
  await Promise.all([setReadOnly(true), setReadOnlyStartIndex(getContext().chat?.length ?? 0)]);
}

/**
 * Clears the read-only flag and its window in the open chat, both before any
 * save is awaited.
 * @returns {Promise<void>}
 */
async function switchOff() {
  await Promise.all([setReadOnly(false), setReadOnlyStartIndex(null)]);
}

/**
 * Switches read-only off for the open chat, after asking what to do with the
 * session when there is one.
 *
 * @param {string} characterName - The character the panel shows.
 * @param {string[]} characters - Every character whose long-term memories a commit extracts.
 * @returns {Promise<'committed'|'discarded'|'off'|'kept'|'busy'|'left'>}
 *   'off': there was no session to decide about. 'kept': the question was
 *   closed without an answer, read-only is still on. 'busy': a memory pass is
 *   running, read-only is still on. 'left': the chat was switched meanwhile.
 */
export async function endReadOnly(characterName, characters) {
  // A commit runs an extraction pass of its own, and a pass that is running
  // now started under read-only and is skipping tiers on that basis.
  if (state.extractionRunning || isMemorizeRunning()) return 'busy';

  const chatChanged = chatSwitchGuard();
  const startIndex = getReadOnlyStartIndex();
  const startTime = getReadOnlyStartTime();
  const endIndex = (getContext().chat?.length ?? 0) - 1;
  const hasSession = startIndex !== null && endIndex >= startIndex;

  if (!hasSession) {
    await switchOff();
    return 'off';
  }

  const answer = await callGenericPopup(
    'What should happen to this read-only session?\n\n' +
      'Commit - keep it. Its messages are read into memory now.\n' +
      'Discard - forget it. Its messages are hidden from the AI.\n\n' +
      'Close this dialog to stay in read-only mode.',
    POPUP_TYPE.CONFIRM,
    '',
    { okButton: 'Commit', cancelButton: 'Discard' },
  );
  if (chatChanged()) return 'left';
  // Escape or a click outside the dialog is not a decision. Only the two
  // buttons are: they answer 1 and 0, a dismissal answers null.
  if (answer === null || answer === undefined) return 'kept';

  if (answer) {
    // Read-only goes off first: the extraction pass skips every tier while
    // it is on.
    await switchOff();
    // The window's start index belongs to the chat that was open.
    if (chatChanged()) return 'left';
    const outcome = await commitReadOnlyWindow(startIndex, characterName, characters);
    return outcome === 'left' ? 'left' : 'committed';
  }

  // Every step below works on whichever chat is open when it runs, and the
  // message range is only right for the chat the session was in.
  if (startTime !== null) {
    await purgeSessionMemoriesSince(startTime).catch((err) =>
      console.error('[SmartMemory] Session memory purge failed:', err),
    );
    if (chatChanged()) return 'left';
  }
  await hideChatMessageRange(startIndex, endIndex, false);
  if (chatChanged()) return 'left';
  await switchOff();
  return 'discarded';
}
