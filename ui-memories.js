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
 * Display layer: the two memory lists of the panel, long-term and session,
 * with their inline editors, add forms and the type picker both use.
 *
 * buildTypePicker     - builds a custom type-picker widget
 * initTypePickers     - registers the document-level close handler for type pickers
 * updateLongTermUI    - re-renders the long-term memories list and entity panel
 * renderMemoriesList  - renders the long-term memories list with edit/delete controls
 * updateSessionUI     - re-renders the session memory list
 *
 * Both lists are drawn by one function, renderMemoryList. A list hands it a
 * description of what is its own (MemoryList): storage, button classes, texts.
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { getContext } from '../../../extensions.js';
import { MEMORY_TYPES, SESSION_TYPES, generateMemoryId } from './constants.js';
import {
  loadCharacterMemories,
  saveCharacterMemories,
  deleteCharacterMemory,
  injectMemories,
} from './longterm.js';
import {
  loadSessionMemories,
  saveSessionMemories,
  deleteSessionMemory,
  injectSessionMemories,
} from './session.js';
import { getSelectedCharacterName } from './pipeline-state.js';
import { maybeInjectUnified } from './unified-inject.js';
import {
  escapeHtml,
  importanceLevel,
  waitsForEditor,
  replaceAddForm,
  findByAttr,
  jumpToSourceButton,
  updateTokenDisplay,
} from './ui.js';
import { updateEntityPanel } from './ui-entities.js';

/** Re-renders the long-term memories list and entity panel for the given character. */
export function updateLongTermUI(characterName, options) {
  const memories = characterName ? loadCharacterMemories(characterName) : [];
  renderMemoriesList(memories, characterName, options);
  updateEntityPanel(characterName, options);
}

/**
 * Builds a custom type-picker widget to replace the native <select>.
 * Native selects don't allow reliable per-option background styling in
 * Chromium/Electron because the select's own background bleeds into the
 * open dropdown, overriding option colors inconsistently.
 *
 * The returned element exposes its current value via $(el).attr('data-value').
 * Not .data('value'): jQuery reads a data attribute once and then answers from
 * its own copy, so a later pick would go unnoticed.
 * Clicking outside any open picker collapses it - register the document
 * handler once at init via initTypePickers().
 *
 * @param {string[]} types - ordered list of type values
 * @returns {jQuery} div.sm-type-picker
 */
export function buildTypePicker(types) {
  const initial = types[0];
  const $picker = $('<div class="sm-type-picker">').attr('data-value', initial);
  const $current = $('<div class="sm-type-picker-current">')
    .attr('data-value', initial)
    .text(initial);
  const $list = $('<div class="sm-type-picker-list">');

  types.forEach((t) => {
    $list.append($('<div class="sm-type-option">').attr('data-value', t).text(t));
  });

  $picker.append($current, $list);

  $current.on('click', (e) => {
    e.stopPropagation();
    // Close any other open pickers first.
    $('.sm-type-picker').not($picker).removeClass('open');
    $picker.toggleClass('open');
  });

  $list.on('click', '.sm-type-option', function () {
    const val = $(this).attr('data-value');
    $picker.attr('data-value', val).removeClass('open');
    $current.attr('data-value', val).text(val);
  });

  return $picker;
}

/**
 * Registers a single document-level click handler that closes all open
 * type pickers when the user clicks outside them. Called once at init.
 */
export function initTypePickers() {
  $(document).on('click.smTypePicker', (e) => {
    if (!$(e.target).closest('.sm-type-picker').length) {
      $('.sm-type-picker').removeClass('open');
    }
  });
}

/**
 * What the two memory lists do the same way: the rows with their badges, the
 * retired toggle, the link to the replacing memory, jump to source, the
 * inline editor, delete and the add form. A list describes what is its own:
 *
 * @typedef {object} MemoryList
 * @property {string} list - Selector of the list element.
 * @property {string} suffix - Last part of the button classes (`sm_edit_<suffix>` and so on); the stylesheet uses them.
 * @property {string[]} types - The types the add form offers.
 * @property {string} empty - Text shown when nothing is stored.
 * @property {string} placeholder - Placeholder of the add field.
 * @property {string} expiration - Expiration of a memory that has none, and of one added by hand.
 * @property {function(): Array} load - The stored memories.
 * @property {function(Array): (void|Promise<void>)} save - Stores them.
 * @property {function(): Promise<void>} inject - Puts the tier into the prompt again.
 * @property {function(string): Promise<boolean>} remove - Deletes the memory with this id; false when nothing was deleted.
 * @property {function(object=): void} redraw - Draws the list again from what is stored.
 * @property {function(object): boolean} canJump - Whether a memory's source messages are in the open chat.
 * @property {function(string): object} relevance - persona_relevance and intimacy_relevance of a memory added by hand.
 * @property {function(): (string|null)} entityCharacter - The character whose entity panel shows this list's entities.
 */

/**
 * Draws a memory list.
 * @param {MemoryList} tier
 * @param {Array} memories - What is stored, in stored order.
 * @param {{background?: boolean}} [options] - `background`: wait if the user has an editor open.
 */
function renderMemoryList(tier, memories, options) {
  const $list = $(tier.list);
  if (waitsForEditor($list, options)) return;
  $list.empty();

  if (memories.length === 0) {
    $list.append(`<div class="sm_no_char">${escapeHtml(tier.empty)}</div>`);
  }

  // Rows are found again by the memory's id, never by their position: the
  // list is shown in time order, stored in another, and a memory pass can
  // change both while an editor is open.
  const sorted = [...memories].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  const idOf = (el) => String($(el).closest('.sm_memory_item').attr('data-memory-id') ?? '');

  // "Show retired" toggle - only rendered when retired memories exist.
  if (sorted.some((m) => m.superseded_by)) {
    const $toggle = $(
      '<button class="sm_toggle_retired menu_button" style="margin-bottom:6px;font-size:0.8em;">' +
        '<i class="fa-solid fa-eye-slash"></i> Show retired memories</button>',
    );
    $list.append($toggle);
    $toggle.on('click', function () {
      const showing = $list.find('.sm_memory_item.sm_memory_retired').first().is(':visible');
      $list.find('.sm_memory_item.sm_memory_retired').toggle(!showing);
      $(this).html(
        `<i class="fa-solid ${showing ? 'fa-eye-slash' : 'fa-eye'}"></i> ${showing ? 'Show' : 'Hide'} retired memories`,
      );
    });
  }

  sorted.forEach((mem) => {
    const isRetired = Boolean(mem.superseded_by);
    const hasConflict = Array.isArray(mem.contradicts) && mem.contradicts.length > 0;
    const retiredClass = isRetired ? ' sm_memory_retired' : '';
    const retiredBadge = isRetired
      ? '<span class="sm_memory_retired_badge" title="This memory was superseded by a newer fact">retired</span>'
      : '';
    const supersededByLink = isRetired
      ? `<button class="sm_superseded_by_link menu_button" data-superseded-by="${escapeHtml(mem.superseded_by)}" title="Jump to the memory that replaced this one">→ superseded by</button>`
      : '';
    const conflictBadge = hasConflict
      ? `<span class="sm_memory_conflict_badge" title="This memory conflicts with ${mem.contradicts.length} other ${mem.contradicts.length === 1 ? 'memory' : 'memories'} - run the continuity checker to review"><i class="fa-solid fa-triangle-exclamation"></i></span>`
      : '';

    const importance = importanceLevel(mem);
    const importanceDots = '●'.repeat(importance);
    const expiration = escapeHtml(mem.expiration ?? tier.expiration);
    const $item = $(`
            <div class="sm_memory_item${retiredClass}" data-memory-id="${escapeHtml(mem.id)}" ${isRetired ? 'style="display:none"' : ''}>
                <span class="sm_memory_type sm_type_${escapeHtml(mem.type)}">${escapeHtml(mem.type)}</span>
                <span class="sm_memory_importance sm_importance_${importance}" title="Importance ${importance}/3">${importanceDots}</span>
                <span class="sm_memory_expiration sm_expiration_${expiration}" title="Expires: ${expiration}">${expiration}</span>
                ${retiredBadge}${supersededByLink}${conflictBadge}
                <span class="sm_memory_text">${$('<div>').text(mem.content).html()}</span>
                ${tier.canJump(mem) ? jumpToSourceButton(mem) : ''}
                <button class="sm_edit_${tier.suffix} menu_button" title="Edit this memory" ${isRetired ? 'style="display:none"' : ''}>
                    <i class="fa-solid fa-pencil"></i>
                </button>
                <button class="sm_delete_${tier.suffix} menu_button" title="Delete this memory">
                    <i class="fa-solid fa-trash-can"></i>
                </button>
            </div>
        `);
    $list.append($item);
  });

  // Jump-to-replacement handler for "→ superseded by" links.
  $list.find('.sm_superseded_by_link').on('click', function () {
    const targetId = $(this).data('superseded-by');
    if (!targetId) return;
    const $target = findByAttr($list.find('.sm_memory_item'), 'data-memory-id', targetId);
    if (!$target.length) return;
    // The target is normally an active memory and visible. If it has been
    // retired as well, show the retired entries first.
    if (!$target.is(':visible')) {
      $list.find('.sm_memory_item.sm_memory_retired').show();
      $list
        .find('.sm_toggle_retired')
        .html('<i class="fa-solid fa-eye"></i> Hide retired memories');
    }
    $target[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
    $target.addClass('sm_memory_highlight');
    setTimeout(() => $target.removeClass('sm_memory_highlight'), 1500);
  });

  $list.find('.sm_jump_source').on('click', function () {
    const startIdx = parseInt($(this).data('source-start'), 10);
    const endIdx = parseInt($(this).data('source-end'), 10);
    const $startMsg = $(`#chat .mes[mesid="${startIdx}"]`);
    if (!$startMsg.length) return;
    // Close the extensions panel so the chat is visible when the scroll lands.
    if ($('#rm_extensions_block').hasClass('openDrawer')) {
      $('#extensions-settings-button .drawer-toggle').trigger('click');
    }
    // Scroll to the first message in the source range.
    setTimeout(() => {
      const $chat = $('#chat');
      const scrollTarget = $startMsg.offset().top - $chat.offset().top + $chat.scrollTop();
      $chat.animate({ scrollTop: scrollTarget }, 400);
      // Flash all messages in the range so the user can see what produced this memory.
      const FLASH_DURATION_MS = 2400; // 3 pulses × 0.8 s each
      for (let i = startIdx; i <= endIdx; i++) {
        const $m = $(`#chat .mes[mesid="${i}"]`);
        if ($m.length) {
          $m.addClass('sm_source_flash');
          setTimeout(() => $m.removeClass('sm_source_flash'), FLASH_DURATION_MS);
        }
      }
    }, 300);
  });

  // What follows a change to the stored list: the tier goes into the prompt
  // again, in unified mode the single block is rebuilt, and the token bar
  // shows the new size.
  const afterChange = async () => {
    await tier.inject();
    maybeInjectUnified();
    updateTokenDisplay();
  };

  $list.find(`.sm_edit_${tier.suffix}`).on('click', function () {
    const memId = idOf(this);
    const $item = $(this).closest('.sm_memory_item');
    const $textSpan = $item.find('.sm_memory_text');
    const mem = tier.load().find((m) => m.id === memId);
    if (!mem) return;

    // Replace text span with an inline textarea for editing.
    const $textarea = $('<textarea class="sm_memory_edit_input">').val(mem.content);
    $textSpan.replaceWith($textarea);
    $textarea.trigger('focus');

    // Swap edit/delete buttons with save/cancel.
    $(this).hide();
    $item.find(`.sm_delete_${tier.suffix}`).hide();
    const $save = $(
      `<button class="sm_save_${tier.suffix} menu_button" title="Save">Save</button>`,
    );
    const $cancel = $(
      `<button class="sm_cancel_${tier.suffix} menu_button" title="Cancel">Cancel</button>`,
    );
    $item.append($save, $cancel);

    $save.on('click', async () => {
      const newContent = $textarea.val().trim();
      if (!newContent) return;
      const stored = tier.load();
      const target = stored.find((m) => m.id === memId);
      // Gone: a pass merged it into another memory while it was being edited.
      if (target) {
        target.content = newContent;
        await tier.save(stored);
        await afterChange();
      } else {
        toastr.warning(
          'That memory no longer exists: a memory pass replaced it while you were editing.',
          'Smart Memory',
        );
      }
      tier.redraw();
    });

    $cancel.on('click', () => tier.redraw());
  });

  $list.find(`.sm_delete_${tier.suffix}`).on('click', async function () {
    if (!(await tier.remove(idOf(this)))) return;
    maybeInjectUnified();
    tier.redraw();
    // The entity it mentioned has one memory less.
    updateEntityPanel(tier.entityCharacter());
    updateTokenDisplay();
  });

  // Add memory form at the bottom of the list.
  const restoreAddForm = replaceAddForm($list);
  const $addForm = $(`
    <div class="sm_add_memory_form">
      <input type="text" class="sm_add_memory_input" placeholder="${escapeHtml(tier.placeholder)}">
      <button class="sm_add_memory_btn menu_button" title="Add memory">Add</button>
    </div>
  `);
  $addForm.prepend(buildTypePicker(tier.types));
  $list.after($addForm);
  restoreAddForm($addForm);

  $addForm.find('.sm_add_memory_btn').on('click', async () => {
    const type = $addForm.find('.sm-type-picker').attr('data-value');
    const content = $addForm.find('.sm_add_memory_input').val().trim();
    if (!content) return;
    const stored = tier.load();
    stored.push({
      // A stored id is required: without one a new random id is made up on
      // every load, and anything that looks the memory up by id cannot find it.
      id: generateMemoryId(),
      type,
      content,
      importance: 2,
      expiration: tier.expiration,
      ts: Date.now(),
      consolidated: true,
      confidence: 1.0,
      ...tier.relevance(type),
      retrieval_count: 0,
      last_confirmed_ts: Date.now(),
    });
    await tier.save(stored);
    await afterChange();
    // Stored: the field is emptied, or the redraw would carry the text over
    // as if it were still being typed.
    $addForm.find('.sm_add_memory_input').val('');
    tier.redraw();
  });
}

const SESSION_LIST = {
  list: '#sm_session_list',
  suffix: 'session_memory',
  types: SESSION_TYPES,
  empty: 'No session memories yet.',
  placeholder: 'New session memory...',
  expiration: 'session',
  load: loadSessionMemories,
  save: saveSessionMemories,
  inject: injectSessionMemories,
  remove: (id) => deleteSessionMemory(loadSessionMemories().findIndex((m) => m.id === id)),
  redraw: (options) => updateSessionUI(options),
  canJump: () => true,
  relevance: () => ({ persona_relevance: 1, intimacy_relevance: 1 }),
  entityCharacter: getSelectedCharacterName,
};

/**
 * Re-renders the session memory list from chatMetadata.
 * @param {{background?: boolean}} [options] - `background`: wait if the user has an editor open.
 */
export function updateSessionUI(options) {
  renderMemoryList(SESSION_LIST, loadSessionMemories(), options);
}

/**
 * Renders the long-term memories list with per-memory edit and delete buttons.
 * Shows a placeholder message when no character is selected or no memories exist.
 * @param {Array} memories - Memory array for the character.
 * @param {string|null} characterName - Character name, used for save/inject calls.
 * @param {{background?: boolean}} [options] - `background`: wait if the user has an editor open.
 */
export function renderMemoriesList(memories, characterName, options) {
  if (!characterName) {
    const $list = $('#sm_memories_list');
    if (waitsForEditor($list, options)) return;
    $list.empty().append('<div class="sm_no_char">No character selected.</div>');
    // The add form of the character shown before would store into that character.
    $list.next('.sm_add_memory_form').remove();
    return;
  }

  renderMemoryList(
    {
      list: '#sm_memories_list',
      suffix: 'memory',
      types: MEMORY_TYPES,
      empty: 'No memories stored yet for this character.',
      placeholder: 'New memory...',
      expiration: 'permanent',
      load: () => loadCharacterMemories(characterName),
      save: (stored) => {
        saveCharacterMemories(characterName, stored);
        saveSettingsDebounced();
      },
      inject: () => injectMemories(characterName),
      remove: (id) => deleteCharacterMemory(characterName, id),
      redraw: (redrawOptions) =>
        renderMemoriesList(loadCharacterMemories(characterName), characterName, redrawOptions),
      // A long-term memory can come from any chat with this character.
      canJump: (mem) => mem.source_chat_id === getContext().chatId,
      relevance: (type) => ({
        persona_relevance: type === 'relationship' ? 3 : 1,
        intimacy_relevance: type === 'preference' ? 3 : 1,
      }),
      entityCharacter: () => characterName,
    },
    memories,
    options,
  );
}
