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
 * State the per-turn pipeline shares between modules: which jobs are running,
 * the counters that decide when a pass is due, and which chat and character
 * the work belongs to. Kept in one place so the event handlers, the pipeline
 * and the settings panel all read and write the same values.
 *
 * state                    - the shared flags and counters (see below)
 * CHAT_SWITCHED            - sentinel thrown to leave a pass when the chat changed
 * chatSwitchGuard          - returns a check that turns true once the chat changes
 * getCurrentCharacterName  - the character SillyTavern has active
 * getCurrentGroup          - the group that is open, or undefined
 * getSelectedCharacterName - the character the settings panel is showing
 * getChatCharacters        - every character a manual pass over the chat covers
 */

import { getContext } from '../../../extensions.js';

/**
 * Mutable state shared by the pipeline, the event handlers and the settings
 * panel. Plain fields, read and written directly.
 */
export const state = {
  // Set by GENERATION_STARTED (type 'normal' only, never for a dry run) and
  // cleared by MESSAGE_RECEIVED. Guards the message handler against
  // intermediate streaming renders. Used instead of ST's is_send_press, which
  // is still true when CHARACTER_MESSAGE_RENDERED fires in non-streaming mode
  // and would make extraction skip silently. Quiet generations (background
  // calls from other extensions) are excluded on purpose: setting the flag
  // for them would skip extraction whenever one fires between
  // MESSAGE_RECEIVED and CHARACTER_MESSAGE_RENDERED.
  generationInProgress: false,

  // Turns (solo) or rounds (group) since the last extraction pass.
  messagesSinceLastExtraction: 0,
  // Turns since profiles were last generated, by a pass or on schedule.
  // Reset whenever profiles are regenerated so the two triggers do not stack.
  messagesSinceLastProfileRegen: 0,

  // Guards against re-entrant model calls when ST fires events faster than
  // the previous job completes.
  compactionRunning: false,
  extractionRunning: false,
  consolidationRunning: false,
  // At most one automatic continuity check at a time (Profile B).
  continuityCheckRunning: false,

  // Set on every chat change. A Memorize Chat run reads it to learn that the
  // chat it belongs to is no longer the open one.
  catchUpCancelled: false,

  // Names of the group members who replied in the current round. Filled by
  // the message handler, cleared when the next round starts.
  respondedThisRound: new Set(),
  // True once the one-shot continuity repair note has been injected for the
  // first member of a group round, so later members do not get it again.
  repairInjectedThisRound: false,

  // Last observed chat length, to tell a new message from a swipe:
  // CHARACTER_MESSAGE_RENDERED fires for both, and a swipe does not grow the chat.
  lastKnownChatLength: 0,

  // Incremented on every chat load or switch. Async work captures the value
  // when it starts (see chatSwitchGuard) and stops before writing if it has
  // changed, so a slow model call cannot write into a different chat.
  chatLoadId: 0,

  // The group member the settings panel is showing. Only meaningful in a
  // group chat. Null means no selection yet.
  selectedGroupCharacter: null,
};

/** Thrown inside an extraction pass to leave it when the chat was switched. */
export const CHAT_SWITCHED = Symbol('chat-switched');

/**
 * Captures the chat that is open now and returns a check for "the user has
 * since switched to another chat". Pass it to the tier functions as their
 * abort check so a write after a slow model call is skipped.
 *
 * The check looks at two things. SillyTavern replaces the chat's metadata
 * object the moment it starts to load or close a chat, so a different object
 * means the chat is gone, from the first instant. The counter follows only
 * when the chat change handler has run, which is a debounce (100 ms) after
 * SillyTavern's event, which in turn comes after the new chat has been
 * fetched. A check on the counter alone left that whole stretch open: a model
 * call returning in it passed the check and wrote into the new chat.
 *
 * The running flags are a separate matter. They are reset for the new chat by
 * the chat change handler, so a job of the old chat may clear its flag until
 * that handler has run and not after. `flagsReset()` on the returned function
 * answers that question; it is the counter alone.
 *
 * @returns {(function(): boolean) & {flagsReset: function(): boolean}}
 */
export function chatSwitchGuard() {
  const captured = state.chatLoadId;
  const metadata = getContext().chatMetadata;
  const flagsReset = () => state.chatLoadId !== captured;
  const left = () => flagsReset() || getContext().chatMetadata !== metadata;
  left.flagsReset = flagsReset;
  return left;
}

/**
 * Returns the active character name, or null if no character is loaded.
 * @returns {string|null}
 */
export function getCurrentCharacterName() {
  const context = getContext();
  return context.name2 || context.characterName || null;
}

/**
 * Returns the group that is open, or undefined in a 1:1 chat.
 *
 * Ids are compared as strings. SillyTavern holds a group's id as a string
 * and the selected id mostly as one too, but compares the two loosely
 * itself, and a strict comparison finds no group when one side is a number.
 *
 * @param {Object} [context] - A context already fetched, to avoid fetching it again.
 * @returns {Object|undefined}
 */
export function getCurrentGroup(context = getContext()) {
  if (!context.groupId) return undefined;
  const wanted = String(context.groupId);
  return context.groups?.find((g) => String(g.id) === wanted);
}

/**
 * Returns the character name the settings panel should operate on.
 * In group chats this is the explicitly selected group member; in 1:1 chats
 * it is the active character.
 * @returns {string|null}
 */
export function getSelectedCharacterName() {
  if (getContext().groupId) {
    // selectedGroupCharacter is briefly null during chat transitions (reset
    // when a chat load starts, set again once the selector is rebuilt). Fall
    // back to the selector's own value so buttons still work in that window.
    return state.selectedGroupCharacter || $('#sm_group_char_select').val() || null;
  }
  return getCurrentCharacterName();
}

/**
 * Returns the characters a manual pass over the open chat covers: the active
 * character in a 1:1 chat, every enabled member in a group chat.
 * @returns {string[]}
 */
export function getChatCharacters() {
  const context = getContext();
  if (!context.groupId) {
    const name = getCurrentCharacterName();
    return name ? [name] : [];
  }
  const group = getCurrentGroup(context);
  if (!group) {
    const selected = getSelectedCharacterName();
    return selected ? [selected] : [];
  }
  const disabled = group.disabled_members ?? [];
  return (group.members ?? [])
    .filter((avatar) => !disabled.includes(avatar))
    .map((avatar) => context.characters.find((c) => c.avatar === avatar)?.name)
    .filter(Boolean);
}
