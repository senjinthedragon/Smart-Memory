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
 * The display layer's base: what the whole panel shares (escaping, the
 * editor-aware redraw helpers), the header (status line, token bar,
 * continuity badge, notices) and the search results card. The lists have
 * modules of their own: ui-memories.js, ui-story.js and ui-entities.js.
 * Nothing here knows index.js: safe to import from anywhere.
 *
 * escapeHtml              - makes a stored value safe to put into HTML
 * importanceLevel         - a memory's importance as 1, 2 or 3
 * waitsForEditor          - true when a background redraw must leave a list alone because an editor is open in it
 * replaceAddForm          - takes an open add form out of a list that is about to be redrawn, returns how to put it back
 * findByAttr              - finds the elements whose attribute has exactly this value
 * jumpToSourceButton      - the "jump to message" button of a memory row
 * TOKEN_TIERS             - metadata for each injection tier (key, label, colour)
 * PERSONAL_TIERS          - per-character tiers shown in group-chat rows
 * getGroupMembers         - ordered list of character names in the current group
 * estimateCharPersonalTokens - stored token footprint for one character's personal tiers
 * updateTokenDisplay      - refreshes the token usage bar chart
 * setStatusMessage        - updates the status bar text in the settings panel header
 * setContinuityBadge      - updates the contradiction count badge in the header
 * showContinuityResult    - shows the outcome of a continuity check in the result box
 * clearContinuityResult   - empties that box (it belongs to the chat it was filled for)
 * showQueuedRepair        - adds the "correction queued" block to the result box
 * startActivityLoader     - shows the sticky "working" toast, if the setting is on
 * stopActivityLoader      - removes that toast
 * showSearchResults       - renders a dismissible modal with /sm-search results
 * initTooltips            - wires up the floating tooltip on .sm-info elements
 * updateEmbeddingNotice   - shows/hides the embedding inactive notice
 * updateReadOnlyUI        - syncs the read-only checkbox and body class
 * updatePerChatUI         - syncs the "separate memories in every chat" checkbox with the character shown
 */

import { extension_prompts } from '../../../../script.js';
import { getContext, extension_settings } from '../../../extensions.js';
import {
  estimateTokens,
  MODULE_NAME,
  PROMPT_KEY_LONG,
  PROMPT_KEY_SESSION,
  PROMPT_KEY_SHORT,
  PROMPT_KEY_CANON,
  PROMPT_KEY_SCENES,
  PROMPT_KEY_ARCS,
  PROMPT_KEY_PROFILES,
  PROMPT_KEY_RELATIONSHIPS,
  PROMPT_KEY_EPISTEMIC,
  PROMPT_KEY_STATE_LEDGER,
} from './constants.js';
import { loadCharacterMemories } from './longterm.js';
import { loadCanon } from './canon.js';
import { keepsMemoriesPerChat } from './character-store.js';
import { loadProfiles } from './profiles.js';
import { getSelectedCharacterName, getCurrentGroup } from './pipeline-state.js';
import { getUnifiedTierBreakdown } from './unified-inject.js';
import { hasEmbeddingFailed } from './embeddings.js';
import {
  getTierTrimStats,
  hasAnyTrimmedTier,
  hasTrimToastFired,
  markTrimToastFired,
  isChatLoadComplete,
} from './trim-stats.js';

function getSettings() {
  return extension_settings[MODULE_NAME];
}

// Timer that hides the continuity badge after a clean result.
let continuityBadgeTimer = null;

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escapes a stored value for use in an HTML string, as text or inside a
 * quoted attribute.
 *
 * Every stored value that goes into markup passes through this, the short
 * ones too: a type, an id, an expiration. The parsers only ever write known
 * values there, but session memories and session entities are part of the
 * chat file, and chat files are shared and imported. What a file says a
 * memory's type is cannot be trusted to be a type.
 *
 * @param {*} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/**
 * A memory's importance as a whole number from 1 to 3, whatever is stored.
 * @param {{importance?: *}} mem
 * @returns {number}
 */
export function importanceLevel(mem) {
  const n = Math.round(Number(mem?.importance));
  return Number.isFinite(n) ? Math.min(3, Math.max(1, n)) : 1;
}

/**
 * Whether a redraw has to wait for the user.
 *
 * `background` marks a redraw nobody asked for: the memory pass refreshing
 * the panel when it finishes. If an editor is open in that part of the panel
 * at that moment, redrawing would throw away what the user is typing. The
 * redraw is skipped instead; Save or Cancel redraws from what is stored.
 *
 * Until then the other rows are out of date, and most of their buttons refer
 * to rows by position. They are disabled so that none of them can act on a
 * row that has moved.
 *
 * @param {JQuery} $container - The list or panel about to be redrawn.
 * @param {{background?: boolean}} [options]
 * @returns {boolean} True when the redraw must be skipped.
 */
export function waitsForEditor($container, options) {
  if (!options?.background) return false;
  const $editing = $container
    .find('.sm_memory_edit_input')
    .closest('.sm_memory_item, .sm_arc_item, .sm_scene_item')
    .add($container.find('.sm_state_card_editor:visible').closest('.sm_state_card_section'));
  if ($editing.length === 0) return false;
  $container.find('button').not($editing.find('button')).prop('disabled', true);
  return true;
}

/**
 * Removes the add form below a list, to be rebuilt, and returns a function
 * that puts the text the user had typed in it into the new form.
 * @param {JQuery} $list
 * @returns {function(JQuery): void}
 */
export function replaceAddForm($list) {
  const $old = $list.next('.sm_add_memory_form');
  const $oldInput = $old.find('.sm_add_memory_input');
  const typed = String($oldInput.val() ?? '');
  const hadFocus = typed !== '' && $oldInput.is(':focus');
  $old.remove();
  return ($form) => {
    if (!typed) return;
    const $input = $form.find('.sm_add_memory_input').val(typed);
    if (hadFocus) $input.trigger('focus');
  };
}

/**
 * Narrows a set of elements to those whose attribute holds exactly the given
 * value. Used instead of building a selector from a stored id, which would
 * need the id escaped for CSS.
 * @param {JQuery} $elements
 * @param {string} attribute
 * @param {*} value
 * @returns {JQuery}
 */
export function findByAttr($elements, attribute, value) {
  const wanted = String(value);
  return $elements.filter((_, el) => $(el).attr(attribute) === wanted);
}

/**
 * The "jump to source" button for a memory, or an empty string when the
 * memory has no usable source range.
 * @param {{source_messages?: Array}} mem
 * @returns {string} HTML.
 */
export function jumpToSourceButton(mem) {
  const range = Array.isArray(mem.source_messages) ? mem.source_messages.at(-1) : null;
  const start = Number(range?.[0]);
  const end = Number(range?.[1]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return '';
  return `<button class="sm_jump_source menu_button" data-source-start="${start}" data-source-end="${end}" title="Jump to source message"><i class="fa-solid fa-arrow-up-right-from-square"></i></button>`;
}

// Tier colours use OKLCH for perceptual uniformity: 10 hues at 36-degree
// intervals (360/10) with fixed lightness and chroma give maximum perceptual
// separation regardless of the display. oklch(62% 0.14 H).
const TIER_COLORS = {
  relationships: 'oklch(62% 0.14 0)',
  scenes: 'oklch(62% 0.14 36)',
  state: 'oklch(62% 0.14 72)',
  epistemic: 'oklch(62% 0.14 108)',
  shortterm: 'oklch(62% 0.14 144)',
  profiles: 'oklch(62% 0.14 180)',
  canon: 'oklch(62% 0.14 216)',
  longterm: 'oklch(62% 0.14 252)',
  session: 'oklch(62% 0.14 288)',
  arcs: 'oklch(62% 0.14 324)',
};

/**
 * Metadata for each injection tier used by the token usage display.
 * Order determines the visual stacking order in the bar chart.
 */
export const TOKEN_TIERS = [
  { key: PROMPT_KEY_LONG, label: 'Long-term', color: TIER_COLORS.longterm },
  { key: PROMPT_KEY_SESSION, label: 'Session', color: TIER_COLORS.session },
  { key: PROMPT_KEY_SHORT, label: 'Short-term', color: TIER_COLORS.shortterm },
  { key: PROMPT_KEY_CANON, label: 'Canon', color: TIER_COLORS.canon },
  { key: PROMPT_KEY_SCENES, label: 'Scenes', color: TIER_COLORS.scenes },
  { key: PROMPT_KEY_ARCS, label: 'Arcs', color: TIER_COLORS.arcs },
  { key: PROMPT_KEY_PROFILES, label: 'Profiles', color: TIER_COLORS.profiles },
  { key: PROMPT_KEY_RELATIONSHIPS, label: 'Relationships', color: TIER_COLORS.relationships },
  { key: PROMPT_KEY_EPISTEMIC, label: 'Perspectives', color: TIER_COLORS.epistemic },
  { key: PROMPT_KEY_STATE_LEDGER, label: 'State', color: TIER_COLORS.state },
];

// Personal tiers shown in per-character group rows. Shared tiers (session,
// scenes, arcs, short-term) are omitted - they are identical across all group
// members and already represented in the top bar.
export const PERSONAL_TIERS = [
  { key: 'longterm', label: 'Long-term', color: TIER_COLORS.longterm },
  { key: 'canon', label: 'Canon', color: TIER_COLORS.canon },
  { key: 'profiles', label: 'Profiles', color: TIER_COLORS.profiles },
];

/**
 * Returns the ordered list of character names in the current group chat,
 * or null when not in a group chat.
 * @returns {string[]|null}
 */
export function getGroupMembers() {
  const context = getContext();
  const group = getCurrentGroup(context);
  if (!group) return null;
  return (group.members ?? [])
    .map((avatarId) => context.characters.find((c) => c.avatar === avatarId)?.name)
    .filter(Boolean);
}

/**
 * Estimates the stored token footprint of a character's personal memory tiers:
 * long-term memories, canon, and profiles. Does not include shared tiers
 * (session, scenes, arcs, short-term) which are identical for all group members.
 *
 * Reads from stored data rather than injected content, so values reflect the
 * full memory footprint before budget trimming.
 *
 * @param {string} charName
 * @returns {{ longterm: number, canon: number, profiles: number, total: number }}
 */
export function estimateCharPersonalTokens(charName) {
  const memories = loadCharacterMemories(charName).filter((m) => !m.superseded_by);
  const longtermTokens =
    memories.length > 0 ? estimateTokens(memories.map((m) => `- ${m.content}`).join('\n')) : 0;

  const canon = loadCanon(charName);
  const canonTokens = canon?.text ? estimateTokens(canon.text) : 0;

  const profiles = loadProfiles(charName);
  const profileTokens = profiles
    ? estimateTokens(
        [profiles.character_state, profiles.world_state, profiles.relationship_matrix]
          .filter(Boolean)
          .join('\n'),
      )
    : 0;

  return {
    longterm: longtermTokens,
    canon: canonTokens,
    profiles: profileTokens,
    total: longtermTokens + canonTokens + profileTokens,
  };
}

/**
 * Reads the currently injected content for each tier from extension_prompts
 * and updates the token usage bar chart and totals line. In group chats,
 * also renders a compact per-character row for each group member showing their
 * stored personal memory footprint (long-term, canon, profiles).
 *
 * Called after any injection or chat change so the display stays current.
 * Uses the estimateTokens heuristic (~4 chars/token) - fast, synchronous,
 * accurate enough for budget tuning.
 */
export function updateTokenDisplay() {
  const bar = document.getElementById('sm_token_bar');
  if (!bar) return;

  // ---- Top bar: actual injected content for the active character ----------

  // In unified mode the individual slots are empty - use the breakdown saved
  // by the last injectUnified call so tier colours are still visible.
  const settings = getSettings();
  const tiers = (
    settings.unified_injection
      ? getUnifiedTierBreakdown()
      : TOKEN_TIERS.map((t) => ({
          ...t,
          tokens: estimateTokens(extension_prompts[t.key]?.value ?? ''),
        }))
  ).filter((t) => t.tokens > 0);

  const total = tiers.reduce((sum, t) => sum + t.tokens, 0);
  const maxContext = getContext().maxContext || 0;

  // Each segment's width is its share of total SM tokens. The title tooltip
  // carries the detail breakdown that the old legend used to show inline.
  bar.innerHTML = '';
  for (const tier of tiers) {
    const widthPct = total > 0 ? ((tier.tokens / total) * 100).toFixed(1) : 0;
    const sharePct = total > 0 ? ((tier.tokens / total) * 100).toFixed(0) : 0;
    const seg = document.createElement('div');
    seg.style.width = `${widthPct}%`;
    seg.style.background = tier.color;

    const trimStats = getTierTrimStats(tier.key);
    const isTrimmed = trimStats && trimStats.full > trimStats.injected;
    seg.className = isTrimmed ? 'sm-token-segment sm-token-trimmed' : 'sm-token-segment';

    if (isTrimmed) {
      const dropped = trimStats.full - trimStats.injected;
      seg.title =
        `${tier.label}: ~${tier.tokens.toLocaleString()} tokens injected (${sharePct}%)\n` +
        `~${dropped.toLocaleString()} tokens trimmed to fit budget`;
    } else {
      seg.title = `${tier.label}: ~${tier.tokens.toLocaleString()} tokens (${sharePct}%)`;
    }

    bar.appendChild(seg);
  }

  const contextPct = maxContext && total ? ((total / maxContext) * 100).toFixed(1) : '0';
  const usedEl = document.getElementById('sm_token_used');
  const maxEl = document.getElementById('sm_token_max');
  const pctEl = document.getElementById('sm_token_pct');
  if (usedEl) usedEl.textContent = `~${total.toLocaleString()}`;
  if (maxEl) maxEl.textContent = maxContext ? maxContext.toLocaleString() : '?';
  if (pctEl) pctEl.textContent = contextPct;

  // Fire a one-time notification the first time any tier is found to be trimming
  // content. Users who never open the settings panel will still see this once,
  // prompting them to check the token bar. Subsequent calls are silent.
  if (isChatLoadComplete() && hasAnyTrimmedTier() && !hasTrimToastFired()) {
    markTrimToastFired();
    toastr.warning(
      'One or more memory tiers are trimming content to stay within budget. Check the token bar in Smart Memory settings.',
      'Smart Memory',
      { timeOut: 8000, extendedTimeOut: 4000, closeButton: true },
    );
  }

  // ---- Per-character rows (group chats only) ------------------------------

  const groupRowsEl = document.getElementById('sm_token_group_rows');
  if (!groupRowsEl) return;

  const members = getGroupMembers();
  if (!members || members.length === 0) {
    groupRowsEl.style.display = 'none';
    return;
  }

  groupRowsEl.style.display = '';
  groupRowsEl.innerHTML = '';

  const activeChar = getSelectedCharacterName();

  for (const member of members) {
    const personal = estimateCharPersonalTokens(member);
    const isActive = member === activeChar;

    const row = document.createElement('div');
    row.className = 'sm-token-group-row' + (isActive ? ' sm-token-active' : '');
    row.title = `Click to view ${member}'s memories`;
    row.addEventListener('click', () => {
      $('#sm_group_char_select').val(member).trigger('change');
    });

    const nameEl = document.createElement('span');
    nameEl.className = 'sm-token-group-name';
    nameEl.textContent = member;
    row.appendChild(nameEl);

    const barWrap = document.createElement('div');
    barWrap.className = 'sm-token-mini-bar-wrap';
    const miniBar = document.createElement('div');
    miniBar.className = 'sm-token-mini-bar';

    if (personal.total > 0) {
      for (const tier of PERSONAL_TIERS) {
        const tierTokens = personal[tier.key];
        if (tierTokens === 0) continue;
        const widthPct = ((tierTokens / personal.total) * 100).toFixed(1);
        const seg = document.createElement('div');
        seg.className = 'sm-token-segment';
        seg.style.width = `${widthPct}%`;
        seg.style.background = tier.color;
        seg.title = `${tier.label}: ~${tierTokens.toLocaleString()} tokens (stored)`;
        miniBar.appendChild(seg);
      }
    }

    barWrap.appendChild(miniBar);
    row.appendChild(barWrap);

    const countEl = document.createElement('span');
    countEl.className = 'sm-token-group-count';
    if (personal.total > 0) {
      countEl.textContent = `~${personal.total.toLocaleString()}`;
      countEl.title = 'Stored memory size before budget trimming';
    } else {
      countEl.textContent = 'no data';
    }
    row.appendChild(countEl);

    groupRowsEl.appendChild(row);
  }
}

/** Updates the status bar text shown at the top of the settings panel. */
export function setStatusMessage(msg) {
  $('#sm_status').text(msg);
}

/**
 * Updates the continuity badge shown in the settings panel header.
 * Called after the Profile B auto-check completes each AI turn.
 * @param {number|null} count - Contradiction count from checkContinuity, or null to clear.
 */
export function setContinuityBadge(count) {
  const $badge = $('#sm_continuity_badge');
  $badge.removeClass('sm_continuity_badge_clean sm_continuity_badge_warn');
  // A "clean" badge hides itself after a moment. Whatever is shown next must
  // not be hidden by that timer.
  clearTimeout(continuityBadgeTimer);
  if (count === null) {
    $badge.hide();
    return;
  }
  if (count === 0) {
    $badge.addClass('sm_continuity_badge_clean').text('clean').show();
    // Positive state is transient - hide after 4 s so it doesn't linger.
    continuityBadgeTimer = setTimeout(() => $badge.hide(), 4000);
  } else {
    $badge
      .addClass('sm_continuity_badge_warn')
      .text(`${count} conflict${count === 1 ? '' : 's'}`)
      .show();
  }
}

/**
 * Shows the outcome of a continuity check in the result box of the panel:
 * a "no contradictions" line, or the list of contradictions found.
 * @param {string[]} contradictions - As returned by checkContinuity.
 */
export function showContinuityResult(contradictions) {
  const $result = $('#sm_continuity_result');
  $result.empty().removeClass('sm_continuity_clean sm_continuity_warn');
  if (contradictions.length === 0) {
    $result.addClass('sm_continuity_clean').text('No contradictions found.').show();
    return;
  }
  $result.addClass('sm_continuity_warn');
  $result.append('<b>Contradictions found:</b>');
  const $ul = $('<ul>');
  contradictions.forEach((c) => $ul.append($('<li>').text(c)));
  $result.append($ul).show();
}

/**
 * Empties the continuity result box. What it shows was found in one chat,
 * and the "Cancel correction" button in it acts on the chat that is open,
 * so it must not stay when another chat is opened.
 */
export function clearContinuityResult() {
  $('#sm_continuity_result').hide().empty().removeClass('sm_continuity_clean sm_continuity_warn');
}

/**
 * Adds the "correction queued" block to the continuity result box, with a
 * button to cancel the correction before the next reply uses it.
 * @param {string|null} note - The correction that was queued, or null if generating it failed.
 * @param {function(): void} [onCancel] - Called when the user cancels the correction.
 */
export function showQueuedRepair(note, onCancel = null) {
  const $result = $('#sm_continuity_result');
  if (!note) {
    $result.append(
      $('<p class="sm_repair_queued">').text('Correction could not be generated - check console.'),
    );
    return;
  }
  const $block = $('<div class="sm_repair_queued">');
  $block.append($('<p>').text('Correction queued for next response:'));
  $block.append($('<p class="sm_repair_note">').text(note));
  const $cancel = $('<button class="menu_button sm_repair_cancel">Cancel correction</button>');
  $cancel.on('click', () => {
    $block.remove();
    onCancel?.();
  });
  $block.append($cancel);
  $result.append($block);
}

/**
 * Shows a sticky toastr notification if the activity indicator setting is enabled.
 * Returns the toast element so it can be cleared when the operation finishes.
 * Returns null if the setting is off.
 * @param {object} settings - The Smart Memory settings object.
 * @param {string} [message] - Status text to display.
 * @returns {JQuery|null}
 */
export function startActivityLoader(settings, message = 'Processing...') {
  if (!(settings.show_activity_indicator ?? true)) return null;
  return toastr.info(message, 'Smart Memory', {
    timeOut: 0,
    extendedTimeOut: 0,
    tapToDismiss: false,
  });
}

/**
 * Clears the toast returned by startActivityLoader.
 * Safe to call with null (when the setting was off).
 * @param {JQuery|null} handle
 */
export function stopActivityLoader(handle) {
  // Use direct DOM removal rather than toastr.clear() - toastr's clear()
  // resolves by queue position rather than by element identity, which causes
  // it to dismiss the wrong toast when multiple toasts exist concurrently
  // (e.g. a continuity check toast still lingering when extraction starts).
  if (handle) handle.remove();
}

/**
 * Displays memory search results in a dismissible modal overlay.
 * Called by the /sm-search slash command.
 * @param {string} query - The original search query.
 * @param {Array<{mem: Object, score: number}>} results - Top-K scored memories, sorted descending.
 */
export function showSearchResults(query, results) {
  $('#sm_search_overlay').remove();

  // Use a <dialog> element so it renders in the browser's top layer, immune
  // to ST's transformed ancestors that trap position:fixed divs on mobile.
  const dialog = document.createElement('dialog');
  dialog.id = 'sm_search_overlay';

  const card = $('<div class="sm_search_card">');
  card.append($('<h3>Memory Search Results</h3>'));
  card.append(
    $('<p class="sm_search_query_label">').text(
      `Query: "${query}" - ${results.length} result${results.length === 1 ? '' : 's'}`,
    ),
  );

  if (results.length === 0) {
    card.append($('<p>').text('No matching memories found.'));
  } else {
    const $list = $('<ul class="sm_search_list">');
    for (const { mem, score } of results) {
      const $item = $('<li class="sm_search_item">');
      $item.append(
        $('<span class="sm_search_badge sm_search_badge_tier">').text(mem._tier),
        $('<span>').addClass(`sm_search_badge sm_type_${mem.type}`).text(mem.type),
        $('<span class="sm_search_content">').text(String(mem.content || '')),
        $('<span class="sm_search_score">').text(`${Math.round(score * 100)}%`),
      );
      $list.append($item);
    }
    card.append($list);
  }

  const $footer = $('<div class="sm_search_footer">');
  const $dismiss = $('<button>Dismiss</button>').addClass('menu_button');
  const dismiss = () => {
    dialog.close();
    dialog.remove();
  };
  $dismiss.on('click', dismiss);
  $(dialog).on('click', (e) => {
    if (e.target === dialog) dismiss();
  });
  // Escape closes a dialog natively but leaves it in the page, and the
  // stylesheet keeps this one displayed. The key is also kept from
  // SillyTavern, which would close the Extensions drawer or stop a reply.
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    dismiss();
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  });
  $footer.append($dismiss);
  card.append($footer);
  $(dialog).append(card);
  document.body.appendChild(dialog);
  dialog.showModal();
}

/**
 * Injects a single #sm-tooltip div into <body> and wires up hover/focus
 * events on all .sm-info elements inside the settings panel.
 *
 * Using position:fixed on the tooltip div means it escapes ST's
 * overflow:hidden extensions panel and is never clipped at the edge.
 */
export function initTooltips() {
  // Remove any previous tooltip element before creating a new one.
  // Guards against the settings panel being re-rendered (e.g. on extension
  // reload) which would otherwise append a second tooltip div to the body.
  document.getElementById('sm-tooltip')?.remove();
  const tooltip = document.createElement('div');
  tooltip.id = 'sm-tooltip';
  document.body.appendChild(tooltip);

  const panel = document.getElementById('smart_memory_settings');
  if (!panel) return;

  panel.addEventListener('mouseover', (e) => {
    const target = e.target.closest('.sm-info');
    if (!target?.dataset.tooltip) return;
    tooltip.textContent = target.dataset.tooltip;
    const rect = target.getBoundingClientRect();
    // Prefer showing below the icon; flip above if too close to the bottom.
    const spaceBelow = window.innerHeight - rect.bottom;
    // Use the tooltip's actual rendered width to clamp the left position,
    // falling back to 260 before the first render when offsetWidth is 0.
    const tooltipWidth = tooltip.offsetWidth || 260;
    tooltip.style.left = `${Math.min(rect.left, window.innerWidth - tooltipWidth - 8)}px`;
    tooltip.style.top =
      spaceBelow > 80 ? `${rect.bottom + 6}px` : `${rect.top - tooltip.offsetHeight - 6}px`;
    tooltip.classList.add('sm-tooltip-visible');
  });

  panel.addEventListener('mouseout', (e) => {
    if (!e.target.closest('.sm-info')) return;
    tooltip.classList.remove('sm-tooltip-visible');
  });
}

/**
 * Shows or hides the embedding inactive notice at the top of the settings panel.
 * Visible when embeddings are disabled in settings OR when an API call has
 * failed this session (meaning the model is enabled but unreachable).
 */
export function updateEmbeddingNotice() {
  const settings = getSettings();
  const inactive = !settings.embedding_enabled || hasEmbeddingFailed();
  $('#sm_embedding_notice').toggle(inactive);
}

/**
 * Syncs the read-only checkbox and the body class that hides SillyTavern's
 * delete-message buttons.
 * @param {boolean} readOnly
 */
export function updateReadOnlyUI(readOnly) {
  $('#sm_read_only').prop('checked', !!readOnly);
  $('body').toggleClass('sm-read-only', !!readOnly);
}

/**
 * Syncs the "separate memories in every chat" checkbox with the character
 * the panel is showing. The setting belongs to a character, so the box is
 * off and cannot be used while no character is shown.
 */
export function updatePerChatUI() {
  const characterName = getSelectedCharacterName();
  $('#sm_per_chat_memories')
    .prop('checked', keepsMemoriesPerChat(characterName))
    .prop('disabled', !characterName);
  $('#sm_per_chat_name').text(characterName || 'this character');
}
