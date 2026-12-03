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
 * Display layer: the parts of the panel that follow the story. The summary
 * and canon boxes, relationship history, scenes, story arcs, profiles and
 * Perspectives & Secrets.
 *
 * updateShortTermUI            - syncs the short-term summary textarea
 * updateCanonUI                - populates the canon display and status line
 * updateRelationshipHistoryUI  - re-renders the relationship history panel with edit/delete/add controls
 * updateScenesUI               - re-renders the scene history list with edit/delete controls
 * updateArcsUI                 - re-renders the story arcs list
 * updateProfilesUI             - renders the profiles display panel
 * updateEpistemicUI            - re-renders the Perspectives & Secrets entry list with add/edit/delete controls
 */

import { saveSettingsDebounced } from '../../../../script.js';
import { getContext } from '../../../extensions.js';
import { estimateTokens } from './constants.js';
import {
  loadRelationshipHistory,
  saveRelationshipHistory,
  injectRelationshipHistory,
} from './longterm.js';
import { loadSceneHistory, saveSceneHistory, injectSceneHistory } from './scenes.js';
import {
  loadArcs,
  saveArcs,
  deleteArc,
  resolveArcWithSummary,
  injectArcs,
  promoteArc,
  demoteArc,
  reopenArc,
  loadPersistentArcs,
  savePersistentArcs,
  loadGroupPersistentArcs,
  saveGroupPersistentArcs,
} from './arcs.js';
import { loadCanon } from './canon.js';
import { getCurrentCharacterName } from './pipeline-state.js';
import {
  loadEpistemicKnowledge,
  saveEpistemicKnowledge,
  injectEpistemicKnowledge,
  shrinkEpistemicBudgetIfPossible,
} from './epistemic.js';
import { maybeInjectUnified } from './unified-inject.js';
import { escapeHtml, waitsForEditor, replaceAddForm, updateTokenDisplay } from './ui.js';

/** Syncs the short-term summary textarea with the current summary text. */
export function updateShortTermUI(summary) {
  $('#sm_current_summary').val(summary || '');
}

/**
 * Updates the Canon section UI to reflect the currently stored canon for the
 * given character. Populates the display textarea and status line.
 * @param {string|null} characterName
 */
export function updateCanonUI(characterName) {
  const canon = characterName ? loadCanon(characterName) : null;
  $('#sm_canon_display').val(canon?.text || '');
  if (canon) {
    // Canon belongs to the character and is kept without a record of what it
    // was built from. The arc summaries of the chat that happens to be open
    // say nothing about it, so no source count is shown.
    const when = canon.ts ? `, generated ${new Date(canon.ts).toLocaleDateString()}` : '';
    $('#sm_canon_status').text(`Canon: ${estimateTokens(canon.text)} tokens${when}.`);
  } else {
    $('#sm_canon_status').text('');
  }
}

/**
 * Renders the relationship history panel for the given character.
 * Each pair is shown as an editable row with subject, arrow, target,
 * descriptors, magnitude, and delete/edit controls.
 * @param {string|null} characterName
 */
export function updateRelationshipHistoryUI(characterName) {
  const $list = $('#sm_relationships_list');
  $list.empty();

  const history = characterName ? loadRelationshipHistory(characterName) : {};
  const pairs = Object.entries(history);

  if (pairs.length === 0) {
    $list.append('<div class="sm_no_char">No relationship history yet.</div>');
    return;
  }

  for (const [key, state] of pairs) {
    const [subject, target] = key.split('→').map((s) => s.trim());
    const descriptors = state.descriptors ?? [];
    // Display as "word(magnitude), word(magnitude)" for per-descriptor magnitudes.
    const descriptorStr = descriptors.map((d) => `${d.word}(${d.magnitude})`).join(', ');
    // For the edit form, serialize as "word(magnitude), ..." so it round-trips cleanly.
    const descriptorFieldVal = descriptorStr;

    const $row = $('<div class="sm_memory_item">');

    const $content = $('<div class="sm_memory_content">').text(
      `${subject} → ${target}: ${descriptorStr}`,
    );

    const $editBtn = $('<button class="sm_memory_action menu_button" title="Edit">')
      .append('<i class="fa-solid fa-pencil"></i>')
      .on('click', () => {
        // Populate the add form for editing this pair.
        $('#sm_rel_subject').val(subject);
        $('#sm_rel_target').val(target);
        $('#sm_rel_descriptors').val(descriptorFieldVal);
        $('#sm_relationship_add_form').show();
        // Store the key being edited so save can delete the old one.
        $('#sm_relationship_add_form').data('editing', key);
        $('#sm_rel_subject').focus();
      });

    const $deleteBtn = $(
      '<button class="sm_memory_action sm_memory_delete menu_button" title="Delete">',
    )
      .append('<i class="fa-solid fa-trash-can"></i>')
      .on('click', async () => {
        const h = loadRelationshipHistory(characterName);
        delete h[key];
        saveRelationshipHistory(characterName, h);
        saveSettingsDebounced();
        injectRelationshipHistory(characterName);
        updateRelationshipHistoryUI(characterName);
        updateTokenDisplay();
      });

    $row.append($content, $editBtn, $deleteBtn);
    $list.append($row);
  }
}

/**
 * Re-renders the scene history list. Each summary can be edited or deleted:
 * a stored summary goes into every prompt from then on, so a wrong one has
 * to be correctable from the panel.
 * @param {{background?: boolean}} [options] - `background`: a refresh nobody asked for (a pass
 *   finished). It leaves the list alone while a summary is being edited.
 */
export function updateScenesUI(options) {
  const $list = $('#sm_scenes_list');
  if (waitsForEditor($list, options)) return;
  const history = loadSceneHistory();
  $list.empty();

  if (history.length === 0) {
    $list.append('<div class="sm_no_char">No scenes recorded yet.</div>');
    return;
  }

  // Scenes have no id. A scene is found again by when it was stored and what
  // it says: a pass can add a scene or push the oldest one out while an
  // editor is open, so positions do not hold.
  const positionOf = (scenes, scene) =>
    scenes.findIndex((s) => s.ts === scene.ts && s.summary === scene.summary);
  const gone = () => {
    toastr.warning(
      'That scene is no longer in the history: a memory pass changed it in the meantime.',
      'Smart Memory',
    );
    updateScenesUI();
  };
  const afterChange = () => {
    injectSceneHistory();
    maybeInjectUnified();
    updateTokenDisplay();
    updateScenesUI();
  };

  history.forEach((scene, i) => {
    const $item = $(`
      <div class="sm_scene_item">
        <span class="sm_scene_text"><b>Scene ${i + 1}:</b> ${escapeHtml(scene.summary)}</span>
        <button class="sm_edit_scene menu_button" title="Edit this scene summary"><i class="fa-solid fa-pencil"></i></button>
        <button class="sm_delete_scene menu_button" title="Delete this scene from the history"><i class="fa-solid fa-trash-can"></i></button>
      </div>
    `);

    $item.find('.sm_edit_scene').on('click', () => {
      const $textarea = $('<textarea class="sm_memory_edit_input">').val(scene.summary);
      const $save = $('<button class="sm_save_scene menu_button" title="Save">Save</button>');
      const $cancel = $(
        '<button class="sm_cancel_scene menu_button" title="Cancel">Cancel</button>',
      );
      $item.find('.sm_scene_text').replaceWith($textarea);
      $item.find('.sm_edit_scene, .sm_delete_scene').remove();
      $item.append($save, $cancel);
      $textarea.trigger('focus');

      $save.on('click', async () => {
        const summary = String($textarea.val()).trim();
        if (!summary) return;
        const scenes = loadSceneHistory();
        const at = positionOf(scenes, scene);
        if (at < 0) return gone();
        scenes[at].summary = summary;
        await saveSceneHistory(scenes);
        afterChange();
      });

      $cancel.on('click', () => updateScenesUI());
    });

    $item.find('.sm_delete_scene').on('click', async () => {
      const scenes = loadSceneHistory();
      const at = positionOf(scenes, scene);
      if (at < 0) return gone();
      scenes.splice(at, 1);
      await saveSceneHistory(scenes);
      afterChange();
    });

    $list.append($item);
  });
}

/** Re-renders the story arcs list with per-arc edit, resolve, and add buttons. */
export function updateArcsUI(options) {
  const arcs = loadArcs();
  const $list = $('#sm_arcs_list');
  const $resolvedList = $('#sm_resolved_arcs_list');
  const $resolvedSection = $('#sm_resolved_arcs_section');
  if (waitsForEditor($list, options)) {
    // Resolved arcs are addressed by position too.
    $resolvedList.find('button').prop('disabled', true);
    return;
  }
  $list.empty();
  $resolvedList.empty();

  const ctx = getContext();
  const groupId = ctx.groupId ?? null;
  const charName = groupId ? null : getCurrentCharacterName();
  const canPin = !!(charName || groupId);

  const activeArcs = arcs.filter((a) => !a.resolved);
  const resolvedArcs = arcs.filter((a) => a.resolved);

  if (activeArcs.length === 0) {
    $list.append('<div class="sm_no_char">No open story threads.</div>');
  }

  arcs.forEach((arc, idx) => {
    const isPersistent = !!arc.persistent;
    const isResolved = !!arc.resolved;

    if (isResolved) {
      const $item = $(`
              <div class="sm_arc_item sm_arc_persistent sm_arc_resolved" data-index="${idx}">
                  <span class="sm_arc_text">${$('<div>').text(arc.content).html()}</span>
                  <button class="sm_reopen_arc menu_button" data-index="${idx}" title="Re-open this thread"><i class="fa-solid fa-rotate-left"></i></button>
                  <button class="sm_remove_resolved_arc menu_button" data-index="${idx}" title="Remove"><i class="fa-solid fa-xmark"></i></button>
              </div>
          `);
      $resolvedList.append($item);
    } else {
      const pinTitle = isPersistent
        ? 'Unpin - keep only in this chat'
        : 'Pin - carry this thread into future chats';
      const $item = $(`
              <div class="sm_arc_item${isPersistent ? ' sm_arc_persistent' : ''}" data-index="${idx}">
                  <span class="sm_arc_text">${$('<div>').text(arc.content).html()}</span>
                  ${canPin ? `<button class="sm_pin_arc menu_button${isPersistent ? ' sm_pin_active' : ''}" data-index="${idx}" title="${pinTitle}"><i class="fa-solid fa-thumbtack"></i></button>` : ''}
                  <button class="sm_edit_arc menu_button" data-index="${idx}" title="Edit this arc">
                      <i class="fa-solid fa-pencil"></i>
                  </button>
                  <button class="sm_resolve_arc menu_button" data-index="${idx}" title="Resolve this thread and generate an arc summary. Best used right after the thread concludes in the story - the summary is built from recent scene context, so resolving old threads may produce vague results.">
                      <i class="fa-solid fa-check"></i>
                  </button>
                  <button class="sm_delete_arc menu_button" data-index="${idx}" title="Delete this thread without summarising">
                      <i class="fa-solid fa-trash-can"></i>
                  </button>
              </div>
          `);
      $list.append($item);
    }
  });

  // Show the resolved section only when there are resolved arcs.
  $resolvedSection.toggle(resolvedArcs.length > 0);

  $resolvedList.find('.sm_reopen_arc').on('click', async function () {
    const idx = parseInt($(this).data('index'), 10);
    await reopenArc(idx, charName, groupId);
    injectArcs();
    updateArcsUI();
  });

  $resolvedList.find('.sm_remove_resolved_arc').on('click', async function () {
    const idx = parseInt($(this).data('index'), 10);
    // deleteArc also takes a pinned arc out of the character's or the
    // group's pinned arcs.
    await deleteArc(idx, charName, groupId);
    injectArcs();
    updateArcsUI();
  });

  $list.find('.sm_pin_arc').on('click', async function () {
    const idx = parseInt($(this).data('index'), 10);
    const arc = loadArcs()[idx];
    if (!arc) return;
    if (arc.persistent) {
      await demoteArc(idx, charName, groupId);
    } else {
      await promoteArc(idx, charName, groupId);
    }
    injectArcs();
    updateArcsUI();
  });

  $list.find('.sm_edit_arc').on('click', async function () {
    const idx = parseInt($(this).data('index'), 10);
    const $item = $(this).closest('.sm_arc_item');
    const $textSpan = $item.find('.sm_arc_text');
    const current = loadArcs();
    if (!current[idx]) return;
    const oldContent = current[idx].content;

    const $textarea = $('<textarea class="sm_memory_edit_input">').val(oldContent);
    $textSpan.replaceWith($textarea);
    $textarea.trigger('focus');

    $(this).hide();
    $item.find('.sm_pin_arc').hide();
    $item.find('.sm_delete_arc').hide();
    const $save = $('<button class="sm_save_arc menu_button" title="Save">Save</button>');
    const $cancel = $('<button class="sm_cancel_arc menu_button" title="Cancel">Cancel</button>');
    $item.append($save, $cancel);

    $save.on('click', async () => {
      const newContent = $textarea.val().trim();
      if (!newContent) return;
      const arcs = loadArcs();
      // Found again by its text: a memory pass can add, resolve or drop arcs
      // while the editor is open, and arcs have no id.
      const arc = arcs.find((a) => a.content === oldContent && !a.resolved);
      if (!arc) {
        toastr.warning(
          'That story thread no longer exists: a memory pass changed it while you were editing.',
          'Smart Memory',
        );
        updateArcsUI();
        return;
      }
      const isPersistent = !!arc.persistent;
      arc.content = newContent;
      await saveArcs(arcs);
      // Mirror content edits into the persistent store so the updated text
      // carries into future chats instead of the old version resurfacing.
      if (isPersistent) {
        if (groupId) {
          const gPersistent = loadGroupPersistentArcs(groupId);
          const match = gPersistent.find((p) => p.content === oldContent);
          if (match) {
            match.content = newContent;
            saveGroupPersistentArcs(groupId, gPersistent);
          }
        } else if (charName) {
          const cPersistent = loadPersistentArcs(charName);
          const match = cPersistent.find((p) => p.content === oldContent);
          if (match) {
            match.content = newContent;
            savePersistentArcs(charName, cPersistent);
          }
        }
      }
      injectArcs();
      updateArcsUI();
    });

    $cancel.on('click', () => updateArcsUI());
  });

  $list.find('.sm_resolve_arc').on('click', async function () {
    const idx = parseInt($(this).data('index'), 10);
    // Writing the summary takes a while. Until the list is redrawn, every
    // row button still refers to positions in the list as it is now.
    $list.find('button').prop('disabled', true);
    const summaryGenerated = await resolveArcWithSummary(idx, charName, groupId);
    if (summaryGenerated) {
      $(document).trigger('smart_memory:arc_resolved_with_summary', [charName, groupId]);
    }
    injectArcs();
    updateArcsUI();
  });

  $list.find('.sm_delete_arc').on('click', async function () {
    const idx = parseInt($(this).data('index'), 10);
    await deleteArc(idx, charName, groupId);
    injectArcs();
    updateArcsUI();
  });

  // Add arc form at the bottom of the list.
  const restoreAddForm = replaceAddForm($list);
  const $addForm = $(`
    <div class="sm_add_memory_form">
      <input type="text" class="sm_add_memory_input" placeholder="New story thread...">
      <button class="sm_add_memory_btn menu_button" title="Add arc">Add</button>
    </div>
  `);
  $list.after($addForm);
  restoreAddForm($addForm);

  $addForm.find('.sm_add_memory_btn').on('click', async () => {
    const content = $addForm.find('.sm_add_memory_input').val().trim();
    if (!content) return;
    const arcs = loadArcs();
    arcs.push({ content, ts: Date.now() });
    await saveArcs(arcs);
    injectArcs();
    // Stored: the field is emptied, or the redraw would carry the text over
    // as if it were still being typed.
    $addForm.find('.sm_add_memory_input').val('');
    updateArcsUI();
  });
}

/**
 * Updates the profiles display panel with the current stored profiles.
 * Shows a placeholder when no profiles exist yet.
 * @param {{character_state: string, world_state: string, relationship_matrix: string}|null} profiles
 */
export function updateProfilesUI(profiles) {
  const $display = $('#sm_profiles_display');
  $display.empty();

  if (!profiles) {
    $display.append('<span class="sm-muted">No profiles generated yet.</span>');
    return;
  }

  const sections = [
    { key: 'character_state', label: 'Character state' },
    { key: 'world_state', label: 'World state' },
    { key: 'relationship_matrix', label: 'Current Relationships' },
  ];

  let hasContent = false;
  for (const { key, label } of sections) {
    const text = profiles[key];
    if (!text) continue;
    $display.append($('<span class="sm_profiles_section-label">').text(label + ':'));
    $display.append($('<div>').text(text));
    hasContent = true;
  }

  if (!hasContent) {
    $display.append('<span class="sm-muted">No profiles generated yet.</span>');
  }
}

const EPISTEMIC_TYPE_LABELS = {
  knows: 'Knows',
  suspects: 'Suspects',
  unaware: 'Unaware',
  believes: 'Believes (false)',
  hiding: 'Hiding',
};

/**
 * Re-renders the Perspectives & Secrets entry list for a character.
 * Each entry gets an edit and delete button. An add form is appended after the list.
 * believes and hiding entries are grouped behind a spoiler to avoid unintentional
 * player-side reveals in collaborative RP.
 *
 * @param {string|null} characterName - Card character name (storage key).
 */
export function updateEpistemicUI(characterName) {
  const $list = $('#sm_epistemic_list');
  // The spoiler block stays open over a redraw if the user had opened it.
  const spoilerWasOpen = $list.find('.sm_epistemic_spoiler').prop('open') === true;
  $list.empty();

  const entries = characterName ? loadEpistemicKnowledge(characterName) : [];

  if (entries.length === 0) {
    $list.append('<div class="sm_no_char">No perspective entries yet.</div>');
    return;
  }

  const spoilerTypes = new Set(['believes', 'hiding']);
  const open = entries.filter((e) => !spoilerTypes.has(e.type));
  const secret = entries.filter((e) => spoilerTypes.has(e.type));

  /**
   * Builds and appends a single entry row to a target container.
   * @param {Object} entry
   * @param {jQuery} $target
   */
  function appendEntryRow(entry, $target) {
    const typeLabel = EPISTEMIC_TYPE_LABELS[entry.type] ?? entry.type;
    const displayText =
      entry.type === 'hiding'
        ? `${entry.subject} / ${typeLabel} from ${entry.target}: ${entry.content}`
        : `${entry.subject} / ${typeLabel}: ${entry.content}`;

    const $row = $('<div class="sm_memory_item">');
    const $content = $('<div class="sm_memory_content">').text(displayText);

    const $editBtn = $('<button class="sm_memory_action menu_button" title="Edit">')
      .append('<i class="fa-solid fa-pencil"></i>')
      .on('click', () => {
        $('#sm_ep_type').val(entry.type);
        $('#sm_ep_subject').val(entry.subject);
        $('#sm_ep_target').val(entry.target ?? '');
        $('#sm_ep_content').val(entry.content);
        // Show target field only for hiding type.
        $('.sm_ep_target_field').toggle(entry.type === 'hiding');
        $('#sm_epistemic_add_form').data('editing', entry.id).show();
        $('#sm_ep_subject').focus();
      });

    const $deleteBtn = $(
      '<button class="sm_memory_action sm_memory_delete menu_button" title="Delete">',
    )
      .append('<i class="fa-solid fa-trash-can"></i>')
      .on('click', () => {
        const current = loadEpistemicKnowledge(characterName);
        saveEpistemicKnowledge(
          characterName,
          current.filter((e) => e.id !== entry.id),
        );
        shrinkEpistemicBudgetIfPossible(characterName, characterName);
        injectEpistemicKnowledge(characterName, characterName);
        updateEpistemicUI(characterName);
        updateTokenDisplay();
      });

    $row.append($content, $editBtn, $deleteBtn);
    $target.append($row);
  }

  for (const entry of open) appendEntryRow(entry, $list);

  // Always render the spoiler block so the user knows it exists and can tell
  // whether any believes/hiding entries were extracted.
  const $details = $('<details class="sm_epistemic_spoiler">').prop('open', spoilerWasOpen);
  const $summary = $(`
    <summary class="sm_epistemic_spoiler_summary">
      <span class="sm_spoiler_closed"><i class="fa-solid fa-lock"></i> Spoiler - false beliefs and hidden secrets <em>(click to reveal)</em></span>
      <span class="sm_spoiler_open"><i class="fa-solid fa-lock-open"></i> False beliefs and hidden secrets <em>(click to hide)</em></span>
    </summary>
  `);

  // Intercept the open action to warn before revealing spoiler content.
  // Closing needs no confirmation - the user has already seen the content.
  $summary.on('click', (e) => {
    if (!$details.prop('open')) {
      e.preventDefault();
      if (
        confirm(
          'This will reveal hidden character secrets - false beliefs and things the character is concealing.\n\nOpen spoiler?',
        )
      ) {
        $details.prop('open', true);
      }
    }
  });

  $details.append($summary);

  if (secret.length === 0) {
    $details.append(
      '<div class="sm_no_char" style="padding: 4px 0;">No false beliefs or hidden secrets found.</div>',
    );
  } else {
    for (const entry of secret) appendEntryRow(entry, $details);
  }

  $list.append($details);
}
