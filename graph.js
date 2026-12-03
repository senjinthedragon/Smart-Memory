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
 * Memory graph visualization: force-directed canvas rendering of entities and memories.
 *
 * showMemoryGraph - opens the full-screen graph overlay for a given character
 * buildGraph      - works out the nodes and edges from what is stored (no DOM, changes nothing)
 * isTap           - whether a press and its release were close enough together to count as a click
 */

import { loadCharacterMemories } from './longterm.js';
import { loadSessionMemories } from './session.js';
import {
  loadCharacterEntityRegistry,
  loadSessionEntityRegistry,
  reconcileEntityRegistry,
} from './graph-migration.js';

// ---- Visual constants -------------------------------------------------------

// Entity type colors (kept in sync with CSS badge definitions in style.css).
const ENTITY_COLORS = {
  character: '#7ecfff',
  place: '#a8d88f',
  object: '#d4b97a',
  faction: '#c49de8',
  concept: '#f0a0a0',
  unknown: '#999999',
};

// Memory type colors (kept in sync with CSS badge definitions in style.css).
const MEMORY_COLORS = {
  fact: 'oklch(57% 0.10 252)',
  relationship: 'oklch(57% 0.10 0)',
  preference: 'oklch(57% 0.10 144)',
  event: 'oklch(57% 0.10 36)',
  scene: 'oklch(57% 0.10 180)',
  revelation: 'oklch(57% 0.10 324)',
  development: 'oklch(57% 0.10 108)',
  detail: 'oklch(57% 0.10 216)',
};

const ENTITY_RADIUS = 32;
// Memory node radii by importance level (1/2/3).
// Wide ratio so tiers read clearly on large screens.
const MEMORY_RADII = [7, 13, 21];

// ---- Theme helpers ----------------------------------------------------------

/**
 * Reads the active SillyTavern theme's CSS variables so the canvas renderer
 * can match the surrounding UI. Called once per render frame so theme changes
 * (e.g. the user switching themes while the graph is open) are reflected
 * without needing to reopen the graph.
 * @returns {{ bg: string, text: string, edgeLink: string, retiredStroke: string, selectGlow: string, hoverGlow: string }}
 */
function getGraphTheme() {
  const style = getComputedStyle(document.documentElement);
  const get = (v, fallback) => style.getPropertyValue(v).trim() || fallback;
  const bg = get('--SmartThemeBlurTintColor', '#12121e');
  const text = get('--SmartThemeBodyColor', '#dcdcd2');
  const em = get('--SmartThemeEmColor', '#919191');
  return {
    bg,
    text,
    // Link edges use the theme's muted text color at low opacity.
    edgeLink: em,
    // Supersession arrows use the theme's quote/accent color when available,
    // falling back to the original orange which reads well on most backgrounds.
    edgeSupersedes: get('--SmartThemeQuoteColor', '#d4905b'),
    // Retired node dashed border adapts to text color.
    retiredStroke: text,
    // Selection and hover glows are neutral so they work on any background.
    selectGlow: 'rgba(255,255,200,0.18)',
    hoverGlow: 'rgba(128,128,128,0.15)',
    // Label shadow contrasts against both light and dark backgrounds.
    labelShadow: 'rgba(0,0,0,0.85)',
  };
}

// ---- Force simulation constants ---------------------------------------------

const REPULSION_K = 3500; // Coulomb-like repulsion strength
const SPRING_K = 0.05; // Hooke's law spring stiffness
const SPRING_REST_EM = 140; // entity-memory edge rest length
const SPRING_REST_MM = 55; // memory-memory (supersedes) rest length
const DAMPING = 0.9; // velocity multiplied by this each tick
const GRAVITY_K = 0.012; // pull toward world origin (0,0)
const ALPHA_DECAY = 0.992; // simulation cools by this factor each tick
const ALPHA_MIN = 0.004; // stop when alpha falls below this
const MAX_MEMORIES = 100; // max memory nodes rendered (top by importance)

// ---- Module state -----------------------------------------------------------

// All state lives here and is reset on close so there are no leaks.
let gs = null; // active graph state, null when closed

// ---- Public API -------------------------------------------------------------

/**
 * Opens the memory graph overlay for a character.
 * If the overlay is already open it is closed first.
 * @param {string|null} characterName - Active character name for long-term lookups.
 */
export function showMemoryGraph(characterName) {
  if (gs) closeGraph();

  const opts = { showSession: true, showRetired: false };
  const { nodes, edges } = buildGraph(characterName, opts);

  if (nodes.length === 0) {
    // Show a brief inline message rather than opening an empty graph.
    const $panel = $('#sm_entity_panel');
    const $msg = $(
      '<div class="sm-muted" style="padding:6px 0">No entities or memories to display yet.</div>',
    );
    $panel.prepend($msg);
    setTimeout(() => $msg.remove(), 3000);
    return;
  }

  const $overlay = $(buildOverlayHTML(characterName));
  document.body.appendChild($overlay[0]);
  // Use showModal() so the overlay renders in the browser's top layer, immune
  // to ST's transformed ancestors that trap position:fixed divs on mobile.
  // Prevent the browser's default Escape handling - our keydown handler calls
  // closeGraph() which does proper canvas/state cleanup before removing.
  $overlay[0].addEventListener('cancel', (e) => e.preventDefault());
  $overlay[0].showModal();

  const canvas = document.getElementById('sm_graph_canvas');
  const ctx = canvas.getContext('2d');
  const view = fitCanvas(canvas);

  initPositions(nodes, edges);

  gs = {
    nodes,
    edges,
    nodeById: new Map(nodes.map((n) => [n.id, n])),
    canvas,
    ctx,
    // Size of the drawing area in CSS pixels, and how many bitmap pixels one
    // of those is. Everything except the bitmap itself works in CSS pixels.
    view,
    characterName,
    opts,
    // Camera: pan offset (world units) and zoom scale.
    camera: { x: 0, y: 0, scale: 1 },
    // Interaction state.
    dragging: null, // { node, offsetX, offsetY }
    hovered: null, // node or null
    selected: null, // node or null
    press: null, // { x, y, moved } while one pointer is down
    mouseWorld: { x: 0, y: 0 },
    // Animation.
    alpha: 1.0,
    rafId: null,
    // Pan state.
    panning: false,
    panStart: null,
    cameraAtPanStart: null,
  };

  bindEvents(canvas, $overlay, characterName);

  // Run the simulation to get an initial settled layout before showing the
  // graph. 200 ticks brings alpha to ~0.20 (vs ~0.38 at 120), clearing the
  // main turbulence phase where large entity nodes would otherwise visibly
  // orbit each other before damping takes over.
  for (let i = 0; i < 200; i++) tick();
  fitCameraToNodes();

  scheduleFrame();
}

// ---- Graph data builder -----------------------------------------------------

/**
 * Builds the nodes and edges arrays from stored memory data. Reads only.
 * @param {string|null} characterName
 * @param {{ showSession: boolean, showRetired: boolean }} opts
 * @returns {{ nodes: object[], edges: object[] }}
 */
export function buildGraph(characterName, opts) {
  const nodes = [];
  const edges = [];
  const nodeById = new Map();

  // ---- Memories ----
  const ltMems = characterName ? loadCharacterMemories(characterName) : [];
  const sessionMems = opts.showSession ? loadSessionMemories() : [];
  const allMems = [...ltMems, ...sessionMems];
  const filtered = opts.showRetired ? allMems : allMems.filter((m) => !m.superseded_by);

  // ---- Entity nodes ----
  // The picture links an entity to every memory that mentions it, in either
  // store: a session memory to a long-term entity and the other way round.
  // The stored registries only link inside their own store, so the links are
  // worked out here, on copies. Looking at the graph changes nothing that is
  // stored.
  const linkable = filtered.map((m) => ({ ...m, entities: [...(m.entities ?? [])] }));
  const ltEntities = characterName
    ? structuredClone(loadCharacterEntityRegistry(characterName))
    : [];
  const sessionEntities = opts.showSession ? structuredClone(loadSessionEntityRegistry()) : [];
  reconcileEntityRegistry(ltEntities, linkable);
  reconcileEntityRegistry(sessionEntities, linkable);

  // Deduplicate by name|type. When the same entity appears in both LT and
  // session registries, merge their memory_ids so edges to both LT and session
  // memory nodes are drawn. Discarding the session entry's memory_ids would
  // leave session memories linked only to the session entity as floating nodes.
  const entityByKey = new Map();
  for (const e of [...ltEntities, ...sessionEntities]) {
    const key = `${e.name.toLowerCase().trim()}|${e.type ?? 'unknown'}`;
    if (!entityByKey.has(key)) {
      entityByKey.set(key, { ...e, memory_ids: [...(e.memory_ids ?? [])] });
    } else {
      const existing = entityByKey.get(key);
      for (const id of e.memory_ids ?? []) {
        if (!existing.memory_ids.includes(id)) existing.memory_ids.push(id);
      }
    }
  }

  for (const entity of entityByKey.values()) {
    const node = {
      id: entity.id,
      nodeType: 'entity',
      label: entity.name,
      detail: `${entity.type}`,
      subtype: entity.type ?? 'unknown',
      color: ENTITY_COLORS[entity.type] ?? ENTITY_COLORS.unknown,
      radius: ENTITY_RADIUS,
      memoryIds: new Set(entity.memory_ids ?? []),
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fixed: false,
    };
    nodes.push(node);
    nodeById.set(entity.id, node);
  }

  // ---- Memory nodes ----
  // Keep top MAX_MEMORIES by importance, then recency.
  const sorted = [...filtered].sort(
    (a, b) => (b.importance ?? 1) - (a.importance ?? 1) || (b.ts ?? 0) - (a.ts ?? 0),
  );
  const visible = sorted.slice(0, MAX_MEMORIES);
  const visibleIds = new Set(visible.map((m) => m.id));

  for (const mem of visible) {
    const r = MEMORY_RADII[(mem.importance ?? 1) - 1] ?? MEMORY_RADII[0];
    const node = {
      id: mem.id,
      nodeType: 'memory',
      label: '',
      // Truncate for tooltip.
      detail: mem.content?.length > 200 ? mem.content.slice(0, 197) + '...' : (mem.content ?? ''),
      subtype: mem.type ?? 'fact',
      color: MEMORY_COLORS[mem.type] ?? '#666',
      radius: r,
      retired: Boolean(mem.superseded_by),
      triggers: Array.isArray(mem.triggers) && mem.triggers.length > 0 ? mem.triggers : null,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fixed: false,
    };
    nodes.push(node);
    nodeById.set(mem.id, node);
  }

  // ---- Edges ----
  // Entity -> memory links.
  for (const node of nodes) {
    if (node.nodeType !== 'entity') continue;
    for (const memId of node.memoryIds) {
      if (visibleIds.has(memId) && nodeById.has(memId)) {
        edges.push({ source: node.id, target: memId, edgeType: 'link' });
      }
    }
  }

  // Memory supersedes chains.
  for (const mem of visible) {
    if (!Array.isArray(mem.supersedes)) continue;
    for (const oldId of mem.supersedes) {
      if (visibleIds.has(oldId) && nodeById.has(oldId)) {
        edges.push({ source: oldId, target: mem.id, edgeType: 'supersedes' });
      }
    }
  }

  return { nodes, edges };
}

/**
 * Places nodes at reasonable starting positions so the simulation converges quickly.
 * Entities are arranged in a circle; memories near their first linked entity.
 * @param {object[]} nodes
 * @param {object[]} edges
 */
function initPositions(nodes, edges) {
  const entities = nodes.filter((n) => n.nodeType === 'entity');
  const memories = nodes.filter((n) => n.nodeType === 'memory');

  // Entities: evenly spaced on a circle. Radius scales with both count and
  // node size so large entity nodes start far enough apart that the initial
  // repulsion burst doesn't produce orbital energy before damping can absorb it.
  const er = Math.max(ENTITY_RADIUS * 7, entities.length * 50);
  entities.forEach((e, i) => {
    const angle = (2 * Math.PI * i) / Math.max(entities.length, 1) - Math.PI / 2;
    e.x = Math.cos(angle) * er;
    e.y = Math.sin(angle) * er;
  });

  // Build a quick lookup: memId -> first entity that links to it.
  const memAnchor = new Map();
  for (const edge of edges) {
    if (edge.edgeType !== 'link') continue;
    if (!memAnchor.has(edge.target)) {
      const entityNode = nodes.find((n) => n.id === edge.source);
      if (entityNode) memAnchor.set(edge.target, entityNode);
    }
  }

  // Memories: jitter near anchor entity, or random near origin if unlinked.
  for (const mem of memories) {
    const anchor = memAnchor.get(mem.id);
    const cx = anchor ? anchor.x : 0;
    const cy = anchor ? anchor.y : 0;
    const spread = anchor ? 70 : 200;
    mem.x = cx + (Math.random() - 0.5) * spread;
    mem.y = cy + (Math.random() - 0.5) * spread;
  }
}

// ---- Force simulation -------------------------------------------------------

/**
 * Advances the simulation by one tick. Applies repulsion, spring forces,
 * gravity, and integrates velocity. Cools alpha each tick.
 */
function tick() {
  const { nodes, edges, alpha } = gs;
  const n = nodes.length;

  // Repulsion between all pairs (O(n²) - fine for n <= ~150).
  // Effective distance is floored at the sum of both radii + padding so the
  // repulsion force always separates circles regardless of their sizes.
  const NODE_GAP = 14; // minimum gap between node edges in world units
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const minDist = a.radius + b.radius + NODE_GAP;
      const effectiveDist = Math.max(dist, minDist * 0.5); // soft floor
      const force = (REPULSION_K * alpha) / (effectiveDist * effectiveDist);
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
  }

  // Spring forces along edges.
  const nodeById = gs.nodeById;
  for (const edge of edges) {
    const a = nodeById.get(edge.source);
    const b = nodeById.get(edge.target);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 1;
    const rest = edge.edgeType === 'supersedes' ? SPRING_REST_MM : SPRING_REST_EM;
    const force = SPRING_K * (dist - rest) * alpha;
    const fx = (dx / dist) * force;
    const fy = (dy / dist) * force;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }

  // Gravity toward origin and velocity integration.
  for (const node of nodes) {
    if (node.fixed) continue;
    node.vx += -GRAVITY_K * node.x * alpha;
    node.vy += -GRAVITY_K * node.y * alpha;
    node.vx *= DAMPING;
    node.vy *= DAMPING;
    node.x += node.vx;
    node.y += node.vy;
  }

  // Hard collision resolution: push overlapping nodes apart so circles never
  // intersect regardless of how strongly the springs pull them together.
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const minDist = a.radius + b.radius + NODE_GAP;
      if (dist < minDist) {
        const push = (minDist - dist) / 2;
        const ux = dx / dist;
        const uy = dy / dist;
        if (!a.fixed) {
          a.x += ux * push;
          a.y += uy * push;
        }
        if (!b.fixed) {
          b.x -= ux * push;
          b.y -= uy * push;
        }
      }
    }
  }

  gs.alpha *= ALPHA_DECAY;
}

// ---- Renderer ---------------------------------------------------------------

/**
 * Draws the current graph state onto the canvas.
 */
function render() {
  const { nodes, edges, ctx, camera, selected, hovered } = gs;
  const { width, height, dpr } = gs.view;
  const theme = getGraphTheme();

  // The bitmap has dpr pixels per CSS pixel, so the picture is sharp on a
  // high-density screen. From here on every number is in CSS pixels.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  // Background - matches the card's panel background from the active ST theme.
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  // Camera transform: world origin maps to canvas center + pan offset.
  ctx.save();
  ctx.translate(width / 2 + camera.x, height / 2 + camera.y);
  ctx.scale(camera.scale, camera.scale);

  const nodeById = gs.nodeById;

  // When a node is selected, dim everything not directly connected.
  const highlightIds = buildHighlightSet(selected, edges);

  // ---- Edges ----
  for (const edge of edges) {
    const a = nodeById.get(edge.source);
    const b = nodeById.get(edge.target);
    if (!a || !b) continue;

    // An edge stays lit only between two lit nodes. One that runs on from a
    // neighbour to a dimmed node would draw a bright line across the dimmed
    // part of the picture.
    const dimmed = selected && !(highlightIds.has(edge.source) && highlightIds.has(edge.target));
    const baseAlpha = edge.edgeType === 'supersedes' ? 0.75 : 0.22;
    const alpha = dimmed ? 0.04 : baseAlpha;

    if (edge.edgeType === 'supersedes') {
      drawArrow(ctx, a.x, a.y, b.x, b.y, theme.edgeSupersedes, alpha, b.radius);
    } else {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = theme.edgeLink;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  // ---- Node circles (first pass) ----
  for (const node of nodes) {
    const dimmed = selected && !highlightIds.has(node.id);
    const isSelected = selected && node.id === selected.id;
    const isHovered = hovered && node.id === hovered.id;

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.15 : 1.0;

    // Glow ring for selected or hovered.
    if (isSelected || isHovered) {
      ctx.beginPath();
      ctx.arc(node.x, node.y, node.radius + 5, 0, 2 * Math.PI);
      ctx.fillStyle = isSelected ? theme.selectGlow : theme.hoverGlow;
      ctx.fill();
    }

    // Node circle.
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.radius, 0, 2 * Math.PI);
    ctx.fillStyle = node.color;
    ctx.fill();

    // Retired memory: dashed border.
    if (node.nodeType === 'memory' && node.retired) {
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = theme.retiredStroke;
      ctx.globalAlpha = (ctx.globalAlpha ?? 1) * 0.3;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  // ---- Entity labels (second pass, always on top of all circles) ----
  for (const node of nodes) {
    if (node.nodeType !== 'entity') continue;
    const dimmed = selected && !highlightIds.has(node.id);
    ctx.save();
    ctx.globalAlpha = dimmed ? 0.15 : 1.0;
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.shadowColor = theme.labelShadow;
    ctx.shadowBlur = 3;
    ctx.fillStyle = theme.text;
    ctx.fillText(node.label, node.x, node.y + node.radius + 4);
    ctx.shadowBlur = 0;
    ctx.restore();
  }

  ctx.restore(); // undo camera transform

  // ---- Tooltip (in screen space) ----
  renderTooltip();
}

/**
 * Returns the set of node ids that should be highlighted when a node is selected:
 * the selected node itself plus all directly connected neighbours.
 * @param {object|null} selected
 * @param {object[]} edges
 * @returns {Set<string>}
 */
function buildHighlightSet(selected, edges) {
  if (!selected) return new Set();
  const ids = new Set([selected.id]);
  for (const edge of edges) {
    if (edge.source === selected.id) ids.add(edge.target);
    if (edge.target === selected.id) ids.add(edge.source);
  }
  return ids;
}

/**
 * Draws a directed arrow between two points, stopping short of the target node centre.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} x1 - source x (world)
 * @param {number} y1 - source y
 * @param {number} x2 - target x
 * @param {number} y2 - target y
 * @param {string} color
 * @param {number} alpha - global alpha
 * @param {number} targetRadius - stop this many units from target centre
 */
function drawArrow(ctx, x1, y1, x2, y2, color, alpha, targetRadius = 10) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len < 2) return;

  const ux = dx / len;
  const uy = dy / len;
  // End point: stop just outside the target node's edge.
  const tx = x2 - ux * (targetRadius + 4);
  const ty = y2 - uy * (targetRadius + 4);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(tx, ty);
  ctx.stroke();

  // Arrowhead.
  const headLen = 8;
  const angle = Math.atan2(ty - y1, tx - x1);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(
    tx - headLen * Math.cos(angle - Math.PI / 6),
    ty - headLen * Math.sin(angle - Math.PI / 6),
  );
  ctx.lineTo(
    tx - headLen * Math.cos(angle + Math.PI / 6),
    ty - headLen * Math.sin(angle + Math.PI / 6),
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * Updates the tooltip element position and content based on the hovered or selected node.
 */
function renderTooltip() {
  const $tip = $('#sm_graph_tooltip');
  const node = gs.hovered ?? gs.selected;
  if (!node) {
    $tip.hide();
    return;
  }

  // Convert world coords to screen coords for positioning.
  const { camera, canvas, view } = gs;
  const sx = node.x * camera.scale + view.width / 2 + camera.x;
  const sy = node.y * camera.scale + view.height / 2 + camera.y;

  const esc = (s) => $('<div>').text(s).html();
  const typeLabel = node.nodeType === 'entity' ? `Entity - ${node.subtype}` : node.subtype;
  const triggersLine = node.triggers
    ? `<span class="sm_graph_tip_triggers">Triggers: ${esc(node.triggers.join(', '))}</span>`
    : '';
  const content = `<strong>${esc(node.nodeType === 'entity' ? node.label : node.subtype)}</strong>
    <span class="sm_graph_tip_type">${esc(typeLabel)}</span>
    <span class="sm_graph_tip_detail">${esc(node.detail)}</span>${triggersLine}`;

  // Render off-screen first so outerWidth/Height return accurate dimensions.
  // When the tooltip is hidden, jQuery returns 0 and the fallback value is
  // used instead - causing bottom-clamp miscalculation for tall tooltips.
  $tip.html(content).css({ left: -9999, top: -9999 }).show();

  // Position tooltip: prefer above/right of node, clamp to canvas bounds.
  const tipW = $tip.outerWidth(true) || 220;
  const tipH = $tip.outerHeight(true) || 80;
  const pad = 10;
  let left = sx + node.radius * camera.scale + pad;
  let top = sy - tipH / 2;

  const canvasRect = canvas.getBoundingClientRect();
  const overlayLeft =
    canvasRect.left - document.getElementById('sm_graph_card').getBoundingClientRect().left;
  const overlayTop =
    canvasRect.top - document.getElementById('sm_graph_card').getBoundingClientRect().top;

  left += overlayLeft;
  top += overlayTop;

  if (left + tipW > view.width + overlayLeft - 4)
    left = sx - tipW - node.radius * camera.scale - pad + overlayLeft;
  // Final clamp keeps tooltip inside canvas bounds on all sides, including
  // after a left-flip that would push it off the left edge on small screens.
  left = Math.max(overlayLeft + 4, Math.min(left, view.width + overlayLeft - tipW - 4));
  top = Math.max(overlayTop + 4, Math.min(top, view.height + overlayTop - tipH - 4));

  $tip.css({ left, top });
}

// ---- Animation loop ---------------------------------------------------------

/**
 * Restarts the rAF loop if it has been paused due to idle state.
 * Call this from any event handler that causes a visual change while the
 * simulation is settled (hover, selection, zoom, filter toggle).
 */
function wakeGraph() {
  if (gs && !gs.rafId) scheduleFrame();
}

function scheduleFrame() {
  if (!gs) return;
  gs.rafId = requestAnimationFrame(() => {
    if (!gs) return;
    // Tick only while the simulation is active or a node is being dragged.
    // Panning also keeps the loop running so the canvas tracks the cursor.
    const simActive = gs.alpha > ALPHA_MIN || gs.dragging || gs.panning;
    if (simActive) tick();
    render();
    if (simActive) {
      scheduleFrame();
    } else {
      // Simulation idle and no interaction in progress - stop burning frames.
      // wakeGraph() restarts the loop whenever a visual change is needed.
      gs.rafId = null;
    }
  });
}

// ---- Input handling ---------------------------------------------------------

// A press that is released within this many CSS pixels of where it went down
// is a click. Further than that it was a drag or a pan.
const CLICK_SLOP = 5;

/**
 * Whether a press and its release were close enough together to count as a
 * click (or a tap), as opposed to a drag.
 * @param {{x: number, y: number}} down - Where the pointer went down.
 * @param {{x: number, y: number}} up - Where it is now.
 * @returns {boolean}
 */
export function isTap(down, up) {
  return Math.hypot(up.x - down.x, up.y - down.y) <= CLICK_SLOP;
}

/**
 * Converts a pointer position on screen to world coordinates.
 * @param {{clientX: number, clientY: number}} e
 * @returns {{ x: number, y: number }}
 */
function mouseToWorld(e) {
  const rect = gs.canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  return {
    x: (sx - gs.view.width / 2 - gs.camera.x) / gs.camera.scale,
    y: (sy - gs.view.height / 2 - gs.camera.y) / gs.camera.scale,
  };
}

/**
 * Returns the node at world position (wx, wy), or null if none.
 * @param {number} wx
 * @param {number} wy
 * @returns {object|null}
 */
function nodeAtWorld(wx, wy) {
  // Iterate in reverse so topmost-drawn nodes get hit first.
  for (let i = gs.nodes.length - 1; i >= 0; i--) {
    const n = gs.nodes[i];
    const dx = n.x - wx;
    const dy = n.y - wy;
    if (dx * dx + dy * dy <= (n.radius + 4) * (n.radius + 4)) return n;
  }
  return null;
}

/**
 * Changes the zoom so that the point under a screen position stays under it.
 * @param {number} clientX
 * @param {number} clientY
 * @param {number} scale - The new zoom, before clamping.
 */
function zoomAt(clientX, clientY, scale) {
  const newScale = Math.max(0.2, Math.min(4, scale));
  const rect = gs.canvas.getBoundingClientRect();
  const mx = clientX - rect.left - gs.view.width / 2;
  const my = clientY - rect.top - gs.view.height / 2;
  gs.camera.x = mx - (mx - gs.camera.x) * (newScale / gs.camera.scale);
  gs.camera.y = my - (my - gs.camera.y) * (newScale / gs.camera.scale);
  gs.camera.scale = newScale;
}

/**
 * Binds all canvas and overlay event listeners, storing them for cleanup.
 *
 * Pointer events, so a mouse, a pen and a finger all work: press a node and
 * move to drag it, press the background and move to pan, press and release in
 * place to select. Two fingers zoom and pan.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {jQuery} $overlay
 * @param {string|null} characterName
 */
function bindEvents(canvas, $overlay, characterName) {
  // Pointers that went down on the canvas and are still down.
  const pointers = new Map();
  // While two fingers are down: their distance and midpoint at the last move.
  let pinch = null;

  const pinchState = () => {
    const [a, b] = [...pointers.values()];
    return {
      distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
    };
  };

  // The release of a drag is followed by a click event, which lands on the
  // backdrop when the pointer was let go outside the card and would close the
  // graph. The flag makes the backdrop handler skip that one click.
  const endedDrag = () => {
    gs._endedDrag = true;
    setTimeout(() => {
      if (gs) gs._endedDrag = false;
    }, 0);
  };

  // ---- Pointer down: start a drag, a pan or a pinch ----
  const onPointerDown = (e) => {
    if (!gs) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size >= 2) {
      // A second finger turns whatever the first was doing into a pinch.
      if (gs.dragging) {
        gs.dragging.fixed = false;
        gs.dragging = null;
      }
      gs.panning = false;
      gs.press = null;
      pinch = pointers.size === 2 ? pinchState() : pinch;
      return;
    }

    gs.press = { x: e.clientX, y: e.clientY, moved: false };
    const world = mouseToWorld(e);
    const node = nodeAtWorld(world.x, world.y);

    if (node) {
      // Drag node.
      gs.dragging = node;
      gs.dragging.offsetX = node.x - world.x;
      gs.dragging.offsetY = node.y - world.y;
      node.fixed = true;
    } else {
      // Pan.
      gs.panning = true;
      gs.panStart = { x: e.clientX, y: e.clientY };
      gs.cameraAtPanStart = { ...gs.camera };
    }
    canvas.style.cursor = 'grabbing';
    wakeGraph();
  };

  // ---- Pointer move: hover, drag, pan, pinch ----
  // Bound on document so drag and pan continue when the pointer leaves the canvas.
  const onPointerMove = (e) => {
    if (!gs) return;
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pinch) {
      if (pointers.size !== 2) return;
      const now = pinchState();
      gs.camera.x += now.x - pinch.x;
      gs.camera.y += now.y - pinch.y;
      zoomAt(now.x, now.y, gs.camera.scale * (now.distance / pinch.distance));
      pinch = now;
      wakeGraph();
      return;
    }

    if (gs.press && !isTap(gs.press, { x: e.clientX, y: e.clientY })) gs.press.moved = true;

    const world = mouseToWorld(e);
    gs.mouseWorld = world;

    if (gs.dragging) {
      // A press that has not moved yet is still a click: the node stays put.
      if (!gs.press?.moved) return;
      const node = gs.dragging;
      node.x = world.x + gs.dragging.offsetX;
      node.y = world.y + gs.dragging.offsetY;
      node.vx = 0;
      node.vy = 0;
      gs.alpha = Math.max(gs.alpha, 0.1); // briefly reheat so graph settles
      return;
    }

    if (gs.panning) {
      const dx = e.clientX - gs.panStart.x;
      const dy = e.clientY - gs.panStart.y;
      gs.camera.x = gs.cameraAtPanStart.x + dx;
      gs.camera.y = gs.cameraAtPanStart.y + dy;
      return;
    }

    // A finger does not hover. What it taps is selected instead.
    if (e.pointerType === 'touch') return;

    // Hover detection: only when cursor is actually over the canvas.
    const rect = canvas.getBoundingClientRect();
    const overCanvas =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    const node = overCanvas ? nodeAtWorld(world.x, world.y) : null;
    if (node !== gs.hovered) {
      gs.hovered = node;
      canvas.style.cursor = node ? 'pointer' : 'grab';
      // Hover changed while sim is idle - need one render to show highlight.
      wakeGraph();
    }
  };

  // ---- Pointer up: end drag or pan, and select on a click ----
  // Bound on document so releasing outside the canvas still clears drag/pan state.
  const onPointerUp = (e) => {
    if (!gs) return;
    if (!pointers.delete(e.pointerId)) return;

    if (pinch) {
      // The finger that stays down does nothing more until it is lifted too.
      if (pointers.size < 2) pinch = null;
      endedDrag();
      return;
    }

    const press = gs.press;
    gs.press = null;
    // In place and not interrupted: a click on a node selects it (again:
    // deselects), a click on the background deselects.
    const clicked = Boolean(press) && !press.moved && e.type === 'pointerup';

    if (gs.dragging) {
      const node = gs.dragging;
      node.fixed = false;
      gs.dragging = null;
      canvas.style.cursor = e.pointerType === 'touch' ? 'grab' : 'pointer';
      if (clicked) gs.selected = node === gs.selected ? null : node;
      endedDrag();
    } else if (gs.panning) {
      gs.panning = false;
      canvas.style.cursor = 'grab';
      if (clicked) gs.selected = null;
      endedDrag();
    }
    wakeGraph();
  };

  // ---- Scroll: zoom ----
  const onWheel = (e) => {
    if (!gs) return;
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, gs.camera.scale * (e.deltaY < 0 ? 1.1 : 0.91));
    wakeGraph();
  };

  // ---- Keyboard: Escape to close ----
  // In the capture phase, and the event goes no further: SillyTavern listens
  // for Escape on the document as well, and would close the Extensions
  // drawer behind this dialog or stop a reply that is being generated.
  const onKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    closeGraph();
  };

  // ---- Resize: the window, a rotated phone, a moved browser zoom ----
  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!gs) return;
          gs.view = fitCanvas(canvas);
          // Resizing the bitmap wipes it. Draw now, not a frame later.
          render();
        })
      : null;
  resizeObserver?.observe(canvas.parentElement);

  canvas.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKeyDown, true);

  // Store for cleanup.
  gs._cleanup = () => {
    canvas.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('pointercancel', onPointerUp);
    canvas.removeEventListener('wheel', onWheel);
    document.removeEventListener('keydown', onKeyDown, true);
    resizeObserver?.disconnect();
  };

  // ---- Overlay UI buttons ----
  $overlay.find('#sm_graph_close').on('click', closeGraph);

  $overlay.find('#sm_graph_reset').on('click', () => {
    if (!gs) return;
    initPositions(gs.nodes, gs.edges);
    gs.camera = { x: 0, y: 0, scale: 1 };
    gs.alpha = 1.0;
    wakeGraph();
    // Re-fit after the simulation has had a moment to settle.
    setTimeout(() => {
      if (gs) {
        for (let i = 0; i < 120; i++) tick();
        fitCameraToNodes();
      }
    }, 50);
  });

  $overlay.find('#sm_graph_show_session').on('change', function () {
    if (!gs) return;
    gs.opts.showSession = this.checked;
    rebuildGraph(characterName);
  });

  $overlay.find('#sm_graph_show_retired').on('change', function () {
    if (!gs) return;
    gs.opts.showRetired = this.checked;
    rebuildGraph(characterName);
  });

  // Click outside the card to close - but not if a drag just ended.
  $overlay.on('click', (e) => {
    if (gs?._endedDrag) return;
    if (e.target === $overlay[0]) closeGraph();
  });
}

/**
 * Rebuilds the graph data in place (after toggling a filter) without closing the overlay.
 * @param {string|null} characterName
 */
function rebuildGraph(characterName) {
  const { nodes, edges } = buildGraph(characterName, gs.opts);
  gs.nodes = nodes;
  gs.edges = edges;
  gs.nodeById = new Map(nodes.map((n) => [n.id, n]));
  initPositions(nodes, edges);
  gs.alpha = 1.0;
  gs.selected = null;
  gs.hovered = null;
  wakeGraph();
}

// ---- Lifecycle helpers ------------------------------------------------------

/**
 * Sets the camera scale and pan so all nodes fit within the canvas with padding.
 * Called once after the initial layout pre-run so the graph is never tiny or
 * clipped regardless of screen size.
 */
function fitCameraToNodes() {
  const { nodes, view } = gs;
  if (nodes.length === 0) return;

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.radius);
    minY = Math.min(minY, n.y - n.radius);
    maxX = Math.max(maxX, n.x + n.radius);
    maxY = Math.max(maxY, n.y + n.radius);
  }

  const pad = 60;
  const contentW = maxX - minX + pad * 2;
  const contentH = maxY - minY + pad * 2;
  const scale = Math.min(
    view.width / contentW,
    view.height / contentH,
    2, // don't over-zoom for very sparse graphs
  );

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  gs.camera.scale = scale;
  gs.camera.x = -cx * scale;
  gs.camera.y = -cy * scale;
}

/**
 * Closes and fully tears down the graph overlay.
 */
function closeGraph() {
  if (!gs) return;
  cancelAnimationFrame(gs.rafId);
  gs._cleanup?.();
  const overlay = document.getElementById('sm_graph_overlay');
  if (overlay?.open) overlay.close();
  overlay?.remove();
  gs = null;
}

/**
 * Sizes the canvas bitmap to its wrapper: one bitmap pixel per device pixel.
 * @param {HTMLCanvasElement} canvas
 * @returns {{width: number, height: number, dpr: number}} The drawing area in CSS pixels and the
 *   device pixel ratio.
 */
function fitCanvas(canvas) {
  const wrap = canvas.parentElement;
  const width = wrap.clientWidth || 800;
  const height = wrap.clientHeight || 500;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  return { width, height, dpr };
}

// ---- DOM builder ------------------------------------------------------------

/**
 * Returns the HTML string for the graph overlay.
 * @param {string|null} characterName
 * @returns {string}
 */
function buildOverlayHTML(characterName) {
  const title = characterName ? `Memory Graph - ${characterName}` : 'Memory Graph';

  const entityLegend = Object.entries(ENTITY_COLORS)
    .filter(([k]) => k !== 'unknown')
    .map(
      ([k, c]) =>
        `<span class="sm_graph_legend_item"><span class="sm_graph_legend_swatch" style="background:${c}"></span>${k}</span>`,
    )
    .join('');

  const memLegend = Object.entries(MEMORY_COLORS)
    .map(
      ([k, c]) =>
        `<span class="sm_graph_legend_item"><span class="sm_graph_legend_swatch sm_graph_legend_swatch_small" style="background:${c}"></span>${k}</span>`,
    )
    .join('');

  return `<dialog id="sm_graph_overlay">
  <div id="sm_graph_card">
    <div id="sm_graph_toolbar">
      <span id="sm_graph_title">${$('<div>').text(title).html()}</span>
      <div id="sm_graph_controls">
        <label class="sm_graph_toggle"><input type="checkbox" id="sm_graph_show_session" checked> Session</label>
        <label class="sm_graph_toggle"><input type="checkbox" id="sm_graph_show_retired"> Retired</label>
        <button id="sm_graph_reset" class="menu_button" title="Reset layout">Reset</button>
        <button id="sm_graph_close" class="menu_button" title="Close (Esc)">&#x2715; Close</button>
      </div>
    </div>
    <div id="sm_graph_canvas_wrap">
      <canvas id="sm_graph_canvas"></canvas>
      <div id="sm_graph_tooltip"></div>
    </div>
    <div id="sm_graph_legend">
      <span class="sm_graph_legend_group"><strong>Entities:</strong> ${entityLegend}
        <span class="sm_graph_legend_item sm_graph_legend_edge_link">&#x2015; link</span>
      </span>
      <span class="sm_graph_legend_group"><strong>Memories:</strong> ${memLegend}
        <span class="sm_graph_legend_item sm_graph_legend_edge_supersedes">&#x2192; supersedes</span>
      </span>
    </div>
  </div>
</dialog>`;
}
