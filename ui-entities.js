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
 * Display layer: the entity panel (who and what the memories are about,
 * with retype, merge and delete) and the timeline of a single entity.
 *
 * describeLastSeen    - "msg #12" or a date for an entity row
 * updateEntityPanel   - renders the entity registry panel
 * showEntityTimeline  - shows an inline timeline for a single entity
 */

import { loadCharacterMemories } from './longterm.js';
import { loadSessionMemories } from './session.js';
import { listEntities, retypeEntity, deleteEntity, mergeEntities } from './entities.js';
import {
  getStateCard,
  replaceStateCard,
  deleteStateCard,
  isStateLedgerEnabled,
  injectStateLedger,
  STATE_CARD_FIELDS,
  STATE_CARD_TYPES,
} from './state-ledger.js';
import { escapeHtml, waitsForEditor, findByAttr, updateTokenDisplay } from './ui.js';

/**
 * When an entity was last seen, in words: the message number if it came up in
 * the open chat, otherwise the date of the newest memory that mentions it.
 * @param {{last_seen?: number|null, last_seen_ts?: number}} entity - A row from listEntities.
 * @returns {string} Empty when nothing is known.
 */
export function describeLastSeen(entity) {
  if (Number.isInteger(entity.last_seen)) return `msg #${entity.last_seen}`;
  if (entity.last_seen_ts > 0) return new Date(entity.last_seen_ts).toLocaleDateString();
  return '';
}

/**
 * Renders the entity registry panel, combining long-term (extension_settings)
 * and session-scoped (chatMetadata) entities. Each entity row shows its type
 * badge, canonical name, memory count, and last-seen message index. Clicking
 * an entity row opens its timeline view.
 *
 * @param {string|null} characterName - Current character name for long-term registry lookup.
 */
export function updateEntityPanel(characterName, options) {
  const $panel = $('#sm_entity_panel');
  if (waitsForEditor($panel, options)) return;
  $panel.empty();

  // One row per name and type. The same entity usually exists in both the
  // long-term and the session registry, under a different id in each.
  const entities = listEntities(characterName);

  if (entities.length === 0) {
    $panel.append('<span class="sm-muted">No entities extracted yet.</span>');
    return;
  }

  const TYPE_ICONS = {
    character: 'fa-user',
    place: 'fa-location-dot',
    object: 'fa-cube',
    faction: 'fa-users',
    concept: 'fa-lightbulb',
    unknown: 'fa-question',
  };

  const ENTITY_TYPES = ['character', 'place', 'object', 'faction', 'concept', 'unknown'];

  // After an entity changed: draw the panel again. The state ledger in the
  // prompt was refreshed by the operation, so the token bar is redrawn too.
  const refresh = () => {
    updateEntityPanel(characterName);
    updateTokenDisplay();
  };

  for (const entity of entities) {
    const icon = TYPE_ICONS[entity.type] ?? 'fa-tag';
    const memCount = Array.isArray(entity.memory_ids) ? entity.memory_ids.length : 0;
    const lastSeen = describeLastSeen(entity);
    const safeName = $('<div>').text(entity.name).html();

    const $row = $(`
      <div class="sm_entity_row" data-entity-id="${escapeHtml(entity.id)}" style="position:relative;">
        <span class="sm_entity_type_badge sm_entity_type_${escapeHtml(entity.type)}" data-clickable title="Click to change type">
          <i class="fa-solid ${icon}"></i> ${escapeHtml(entity.type)}
        </span>
        <span class="sm_entity_name">${safeName}</span>
        <span class="sm_entity_meta">${memCount} ${memCount === 1 ? 'memory' : 'memories'}${lastSeen ? ` &middot; last seen ${escapeHtml(lastSeen)}` : ''}</span>
        <button class="sm_entity_merge_btn menu_button" title="Merge into another entity">
          <i class="fa-solid fa-code-merge"></i>
        </button>
        <button class="sm_entity_timeline_btn menu_button" title="View timeline for this entity">
          <i class="fa-solid fa-timeline"></i>
        </button>
        <button class="sm_entity_delete_btn menu_button" title="Delete this entity">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>
    `);

    // Type-picker: clicking the badge opens an inline dropdown to change the type.
    $row.find('.sm_entity_type_badge').on('click', (e) => {
      e.stopPropagation();
      $panel.find('.sm_entity_type_picker').remove();

      const $picker = $('<div class="sm_entity_type_picker">');
      for (const t of ENTITY_TYPES) {
        const tIcon = TYPE_ICONS[t] ?? 'fa-tag';
        const $opt = $(
          `<div class="sm_entity_type_option sm_entity_type_${t}"><i class="fa-solid ${tIcon}"></i> ${t}</div>`,
        );
        $opt.on('click', async (ev) => {
          ev.stopPropagation();
          $picker.remove();
          await retypeEntity(characterName, entity, t);
          refresh();
        });
        $picker.append($opt);
      }

      // Position below the badge and close on outside click.
      $row.append($picker);
      const closeOnOutside = (ev) => {
        if (!$picker[0].contains(ev.target)) {
          $picker.remove();
          $(document).off('click', closeOnOutside);
        }
      };
      setTimeout(() => $(document).on('click', closeOnOutside), 0);
    });

    // Merge button: shows a select of all other entity names.
    $row.find('.sm_entity_merge_btn').on('click', (e) => {
      e.stopPropagation();
      $panel.find('.sm_entity_type_picker').remove();

      const otherEntities = entities.filter((en) => en.id !== entity.id);
      if (otherEntities.length === 0) return;

      const $picker = $('<div class="sm_entity_type_picker">');
      $picker.append(
        $('<div style="font-size:0.75em;opacity:0.6;padding:2px 8px 4px;">Merge into:</div>'),
      );
      for (const target of otherEntities) {
        const label = target.name + (target.type !== 'unknown' ? ` (${target.type})` : '');
        const safeLabel = $('<div>').text(label).html();
        const $opt = $(`<div class="sm_entity_type_option">${safeLabel}</div>`);
        $opt.on('click', async (ev) => {
          ev.stopPropagation();
          $picker.remove();

          const srcCard = getStateCard(entity.name, entity.type);
          const dstCard = getStateCard(target.name, target.type);

          // If both entities have state cards and the ledger is enabled, ask which to keep.
          // When the ledger is disabled, silently keep the destination card.
          if (isStateLedgerEnabled() && srcCard && dstCard) {
            const $modal = $(`
              <dialog class="sm_state_merge_modal">
                <div class="sm_state_merge_modal_inner">
                  <div class="sm_state_merge_title">Both entities have state cards</div>
                  <div class="sm_state_merge_body">
                    Merging <strong>${$('<span>').text(entity.name).html()}</strong> into
                    <strong>${$('<span>').text(target.name).html()}</strong> will discard one state card.
                    Which card should survive?
                  </div>
                  <div class="sm_state_merge_actions">
                    <button class="menu_button sm_state_keep_src">Keep "${$('<span>').text(entity.name).html()}" card</button>
                    <button class="menu_button sm_state_keep_dst">Keep "${$('<span>').text(target.name).html()}" card</button>
                    <button class="menu_button sm_state_cancel">Cancel</button>
                  </div>
                </div>
              </dialog>
            `);

            const closeModal = () => {
              $modal[0].close();
              $modal.remove();
            };
            // Escape key: treat as cancel.
            $modal[0].addEventListener('cancel', closeModal);

            const doMerge = async (keepSrc) => {
              closeModal();
              await mergeEntities(characterName, entity, target, keepSrc ? 'source' : 'target');
              refresh();
            };

            $modal.find('.sm_state_keep_src').on('click', () => doMerge(true));
            $modal.find('.sm_state_keep_dst').on('click', () => doMerge(false));
            $modal.find('.sm_state_cancel').on('click', closeModal);
            document.body.appendChild($modal[0]);
            $modal[0].showModal();
            return;
          }

          // With one card, or with the ledger switched off, the target's
          // card is kept, or the source's when the target has none.
          await mergeEntities(characterName, entity, target);
          refresh();
        });
        $picker.append($opt);
      }

      $row.append($picker);
      const closeOnOutside = (ev) => {
        if (!$picker[0].contains(ev.target)) {
          $picker.remove();
          $(document).off('click', closeOnOutside);
        }
      };
      setTimeout(() => $(document).on('click', closeOnOutside), 0);
    });

    $row.find('.sm_entity_timeline_btn').on('click', (e) => {
      e.stopPropagation();
      showEntityTimeline(entity, characterName);
    });

    $row.find('.sm_entity_delete_btn').on('click', async (e) => {
      e.stopPropagation();
      $panel.find('.sm_entity_type_picker').remove();

      const doDelete = async () => {
        await deleteEntity(characterName, entity);
        refresh();
      };

      // Warn before discarding a populated state card - only when the ledger is enabled.
      // When disabled, the card is silently deleted alongside the entity.
      if (
        isStateLedgerEnabled() &&
        STATE_CARD_TYPES.has(entity.type) &&
        getStateCard(entity.name, entity.type)
      ) {
        $row.find('.sm_delete_state_warning').remove();
        const $warn = $(`
          <div class="sm_delete_state_warning">
            <span>This entity has a state card. Delete anyway?</span>
            <button class="menu_button sm_delete_anyway">Delete</button>
            <button class="menu_button sm_delete_cancel">Cancel</button>
          </div>
        `);
        $warn.find('.sm_delete_anyway').on('click', async () => {
          $warn.remove();
          await doDelete();
        });
        $warn.find('.sm_delete_cancel').on('click', () => $warn.remove());
        $row.append($warn);
        return;
      }

      await doDelete();
    });

    $panel.append($row);

    // State card subsection - only when the ledger is enabled and the entity type supports state cards.
    if (isStateLedgerEnabled() && STATE_CARD_TYPES.has(entity.type)) {
      const fields = STATE_CARD_FIELDS[entity.type] ?? [];
      const existingCard = getStateCard(entity.name, entity.type);

      const $section = $('<div class="sm_state_card_section">');

      // Summary header line: shows populated fields or a placeholder.
      const summaryParts = existingCard
        ? fields.filter((f) => existingCard[f]).map((f) => `${f}: ${existingCard[f]}`)
        : [];
      const summaryText = summaryParts.length > 0 ? summaryParts.join(' | ') : 'No state card';
      const $header = $(
        `<div class="sm_state_card_header sm-muted">${$('<div>').text(summaryText).html()}</div>`,
      );

      const $editBtn = $(
        `<button class="sm_state_card_edit_btn menu_button" title="${existingCard ? 'Edit state card' : 'Add state card'}">
          <i class="fa-solid ${existingCard ? 'fa-pen' : 'fa-plus'}"></i>
        </button>`,
      );

      const $headerRow = $('<div class="sm_state_card_header_row">');
      $headerRow.append($header, $editBtn);
      $section.append($headerRow);

      // Editor: hidden until the edit button is clicked.
      const $editor = $('<div class="sm_state_card_editor" style="display:none;">');
      const $inputs = {};
      for (const f of fields) {
        const $field = $('<div class="sm_state_card_field">');
        const label = f.replace(/_/g, ' ');
        const currentVal = existingCard?.[f] ?? '';
        const inputId = `sm_sc_${entity.id}_${f}`;
        const $inp = $('<input type="text" class="text_pole">').attr('id', inputId);
        $field.append($('<label>').attr('for', inputId).text(label));
        $inp.val(currentVal);
        $field.append($inp);
        $inputs[f] = $inp;
        $editor.append($field);
      }

      const $actions = $('<div class="sm_state_card_actions">');
      const $saveBtn = $('<button class="menu_button">Save</button>');
      const $cancelBtn = $('<button class="menu_button">Cancel</button>');
      const $clearBtn = $(
        '<button class="menu_button sm_state_card_clear_btn">Clear card</button>',
      );
      $actions.append($saveBtn, $cancelBtn, existingCard ? $clearBtn : null);
      $editor.append($actions);
      $section.append($editor);

      // Opens or closes the editor. Closing without saving puts the stored
      // values back, so the next opening does not show an abandoned edit.
      const showEditor = (open) => {
        $editor.toggle(open);
        const $icon = $editBtn.find('i');
        if (open) {
          $icon.removeClass('fa-pen fa-plus').addClass('fa-times');
        } else {
          $icon.removeClass('fa-times').addClass(existingCard ? 'fa-pen' : 'fa-plus');
          for (const f of fields) $inputs[f].val(existingCard?.[f] ?? '');
        }
      };

      $editBtn.on('click', (e) => {
        e.stopPropagation();
        showEditor(!$editor.is(':visible'));
      });

      $saveBtn.on('click', async (e) => {
        e.stopPropagation();
        // Every field goes along, the empty ones too: emptying a field and
        // saving removes it from the card.
        const newFields = {};
        for (const f of fields) newFields[f] = String($inputs[f].val() ?? '');
        await replaceStateCard(entity.name, entity.type, newFields);
        injectStateLedger();
        updateEntityPanel(characterName);
        updateTokenDisplay();
      });

      $cancelBtn.on('click', (e) => {
        e.stopPropagation();
        showEditor(false);
      });

      $clearBtn.on('click', async (e) => {
        e.stopPropagation();
        await deleteStateCard(entity.name, entity.type);
        injectStateLedger();
        updateEntityPanel(characterName);
        updateTokenDisplay();
      });

      $panel.append($section);
    } else if (isStateLedgerEnabled() && entity.type === 'unknown') {
      // Model failed to classify this entity - hint that retyping it unlocks the state card.
      $panel.append(
        '<div class="sm_state_card_section sm-muted" style="font-size:0.85em;padding:2px 0 4px 4px;">' +
          '<i class="fa-solid fa-circle-info"></i> Change type to enable state card' +
          '</div>',
      );
    }
  }
}

/**
 * Shows a CSS-only vertical timeline of memories involving a specific entity.
 * Memories are ordered by the time they were written, with retired entries
 * shown in muted style. Renders inline below the entity row.
 *
 * @param {Object} entity - The entity object from the registry.
 * @param {string|null} characterName - Current character name.
 */
export function showEntityTimeline(entity, characterName) {
  const $panel = $('#sm_entity_panel');

  // Remove any existing timeline (toggle if same entity).
  const existingEntityId = $panel.find('.sm_entity_timeline').data('entity-id');
  $panel.find('.sm_entity_timeline').remove();
  if (existingEntityId === entity.id) return;

  const ltMemories = characterName ? loadCharacterMemories(characterName) : [];
  const sessionMems = loadSessionMemories();
  const allMemories = [...ltMemories, ...sessionMems];

  const memIds = new Set(Array.isArray(entity.memory_ids) ? entity.memory_ids : []);
  const linked = allMemories
    .filter((m) => m.id && memIds.has(m.id))
    .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));

  const $timeline = $('<div class="sm_entity_timeline">').attr('data-entity-id', entity.id);
  $timeline.append(
    $(`<div class="sm_entity_timeline_header">`).text(
      `Timeline: ${entity.name} (${linked.length} ${linked.length === 1 ? 'memory' : 'memories'})`,
    ),
  );

  if (linked.length === 0) {
    $timeline.append('<div class="sm_timeline_empty sm-muted">No linked memories found.</div>');
  } else {
    const $list = $('<div class="sm_timeline_list">');
    for (const mem of linked) {
      const isRetired = Boolean(mem.superseded_by);
      const when = mem.ts != null ? new Date(mem.ts).toLocaleString() : 'unknown';
      const $entry = $(`
        <div class="sm_timeline_entry${isRetired ? ' sm_timeline_entry_retired' : ''}">
          <div class="sm_timeline_dot"></div>
          <div class="sm_timeline_body">
            <span class="sm_timeline_when">${escapeHtml(when)}</span>
            <span class="sm_memory_type sm_type_${escapeHtml(mem.type)}">${escapeHtml(mem.type)}</span>
            ${isRetired ? '<span class="sm_memory_retired_badge">retired</span>' : ''}
            <span class="sm_timeline_text">${$('<div>').text(mem.content).html()}</span>
          </div>
        </div>
      `);
      $list.append($entry);
    }
    $timeline.append($list);
  }

  // Insert the timeline after the entity row for this entity.
  const $entityRow = findByAttr($panel.find('.sm_entity_row'), 'data-entity-id', entity.id);
  if ($entityRow.length) {
    $entityRow.after($timeline);
  } else {
    $panel.append($timeline);
  }
}
