// State and geometry for dragging a tab out of the bar, and for dragging a
// split pane back onto the bar. The bar never draws the drag: a full-window,
// frame-less overlay copy of this mod does (props `tabDragLayer`), and every
// copy reads the same `shared` value.
//
// A tab dropped on the pane area parks its terminal and keeps it again in a
// split of the pane under the pointer. A pane dropped on the bar parks its
// terminal and keeps it again as a tab. The terminal itself keeps running.
import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  closeOverlay,
  layout,
  notify,
  panes,
  run,
  setShared,
  shared,
  spaces,
} from "herdr";

export const DRAG_KEY = "tab-drag.state";
export const LONG_PRESS_MS = 320;
export const TAB_GAP = 3;
const MOVE_WAIT_MS = 3000;
// At most two columns and two rows: a split pane must span the full width to
// be split left/right, and the full height to be split up/down.
const FULL = 0.85;

const find = (node, id) => {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
};

const alpha = (color, suffix) =>
  typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? `${color}${suffix}` : color;

export function activeDrag() {
  const st = shared(DRAG_KEY);
  return st?.active ? st : null;
}

export function startDrag(st) {
  setShared(DRAG_KEY, {
    ...st,
    active: true,
    targetPane: null,
    side: null,
    allowed: false,
    deny: null,
    barTargetId: null,
    barInsertX: null,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  });
}

export function patchDrag(patch) {
  const st = activeDrag();
  if (!st) return null;
  const next = { ...st, ...patch, updatedAt: Date.now() };
  setShared(DRAG_KEY, next);
  return next;
}

export function abortDrag() {
  const st = activeDrag();
  setShared(DRAG_KEY, null);
  if (st?.overlay) closeOverlay(st.overlay);
}

// Moves a tab to slot `targetId` (+ the target's right half when `after`).
// Returns tab.move's 1-based index, or null when the move is a no-op.
export function moveIndex(tabs, id, targetId, after) {
  const from = tabs.findIndex((tab) => tab.id === id);
  const to = tabs.findIndex((tab) => tab.id === targetId);
  if (from < 0 || to < 0 || from === to) return null;
  let index = to + (after ? 1 : 0);
  if (from < index) index -= 1;
  return index === from ? null : index + 1;
}

export function commitDrag(cx, keepOverlay = false) {
  const st = activeDrag();
  if (!st) return false;
  setShared(DRAG_KEY, null);

  // A pane dragged back onto the bar becomes a tab again.
  if (st.kind === "pane") {
    const overBar = st.overBar === true ||
      (st.point?.y ?? Infinity) <= (st.bar?.y ?? 0) + (st.bar?.height ?? 0) + 2;
    if (overBar) {
      runWork(cx, st, keepOverlay, async (cx) => {
        await unsplitPane(cx, st);
      }, "Pane not moved");
      return true;
    }
    if (st.swapPane) {
      if (st.overlay) closeOverlay(st.overlay);
      run("pane.swap", { pane: st.pane, target: st.swapPane });
      return true;
    }
    if (st.overlay) closeOverlay(st.overlay);
    return true;
  }

  // Back on the bar: reorder, as a press-drag-release always did.
  if (st.barTargetId) {
    if (st.barTargetId !== st.id) {
      const tabs = spaces().find((space) => space.id === st.space)?.tabs ?? [];
      const index = moveIndex(tabs, st.id, st.barTargetId, st.barAfter);
      if (index !== null) run("tab.move", { id: st.id, index });
    }
    if (st.overlay) closeOverlay(st.overlay);
    return true;
  }
  if (!st.targetPane) {
    if (st.overlay) closeOverlay(st.overlay);
    return true;
  }

  if (st.tabActive) {
    if (st.overlay) closeOverlay(st.overlay);
    notify({
      title: "Tab not split",
      body: st.reason ?? "The shown tab is already in this view.",
      level: "info",
    });
    return true;
  }
  if (st.paneCount !== 1 || !st.terminal) {
    if (st.overlay) closeOverlay(st.overlay);
    notify({
      title: "Tab not split",
      body: st.reason ?? (st.paneCount > 1
        ? `Only single-pane tabs can be moved into a split; this tab has ${st.paneCount} panes.`
        : "This tab's only pane is a mod, not a terminal."),
      level: "warning",
    });
    return true;
  }
  if (!st.allowed) {
    if (st.overlay) closeOverlay(st.overlay);
    notify({
      title: "Can't split here",
      body: st.deny ?? "This split is full.",
      level: "info",
    });
    return true;
  }

  runWork(cx, st, keepOverlay, async (cx) => {
    await moveIntoSplit(cx, st);
  }, "Tab not split");
  return true;
}

// Keep the overlay (and the view that owns this task) alive while the move
// runs when the release came from that overlay. The bar's own releases are
// long-lived, so they close at once.
function runWork(cx, st, keepOverlay, work, title) {
  const overlay = st.overlay;
  const body = async (cx) => {
    try {
      await work(cx);
    } catch (error) {
      if (st.terminal) run("terminal.keep", { terminal: st.terminal, place: "tab" });
      notify({ title, body: String(error?.message ?? error), level: "warning" });
    } finally {
      if (keepOverlay && overlay) closeOverlay(overlay);
    }
  };
  if (!keepOverlay && overlay) closeOverlay(overlay);
  cx.spawn(body, { owner: null });
}

// A pane leaves its split: its terminal gets its own tab beside the old one.
async function unsplitPane(cx, st) {
  const pane = panes().find((p) => p.pane === st.pane);
  if (!pane) throw new Error("That pane is gone.");
  if (!pane.terminal) throw new Error("This pane is a mod, not a terminal.");
  const siblings = panes().filter((p) => p.tab === st.tab);
  if (siblings.length < 2) throw new Error("This pane is not in a split.");

  const terminal = pane.terminal;
  const space = spaces().find((s) => s.tabs.some((tab) => tab.id === st.tab));
  const index = space?.tabs.findIndex((tab) => tab.id === st.tab) ?? -1;

  run("terminal.park", { terminal });
  if (!(await waitFor(cx, () => !panes().some((p) => p.terminal === terminal), MOVE_WAIT_MS)))
    throw new Error("The terminal did not leave its pane in time.");
  const placed = await keepWithRetry(cx, terminal, "tab");
  if (!placed) throw new Error("The terminal was not placed in a tab.");
  const newTab = panes().find((p) => p.terminal === terminal)?.tab;
  // Keep puts the tab last; put it right after the tab it left.
  if (space && index >= 0 && newTab) run("tab.move", { id: newTab, index: index + 2 });
}

async function moveIntoSplit(cx, st) {
  if (!panes().some((pane) => pane.terminal === st.terminal))
    throw new Error("That terminal is gone.");

  let target = panes().find((pane) => pane.pane === st.targetPane);
  if (!target) throw new Error("The pane to split is gone.");
  if (target.zoomed) run("pane.zoom", { pane: target.pane });

  run("terminal.park", { terminal: st.terminal });
  const left = await waitFor(
    cx,
    () => !panes().some((pane) => pane.terminal === st.terminal),
    MOVE_WAIT_MS,
  );
  if (!left) throw new Error("The terminal did not leave its tab in time.");
  // park finishes in the background: give core keep back before asking for it.

  // The pane may have moved while the terminal was parked; resolve it again.
  target = panes().find((pane) => pane.pane === st.targetPane);
  if (!target) throw new Error("The pane to split is gone.");

  run("pane.focus", { pane: target.pane });
  const place = st.side === "left" || st.side === "right" ? "right" : "down";
  const pane = await keepWithRetry(cx, st.terminal, place);
  if (!pane) throw new Error("The terminal was not placed in the split.");
  if (st.side === "left" || st.side === "up")
    run("pane.swap", { pane, target: target.pane });
}

// park disables core keep and finishes in the background; a keep sent right
// after the pane disappears can be lost, so ask again.
async function keepWithRetry(cx, terminal, place) {
  for (let attempt = 0; attempt < 20; attempt++) {
    run("terminal.keep", { terminal, place });
    const pane = await waitFor(
      cx,
      () => panes().find((p) => p.terminal === terminal)?.pane ?? null,
      300,
    );
    if (pane) return pane;
    await cx.sleep(200);
  }
  return null;
}

async function waitFor(cx, predicate, timeout) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > end) return null;
    await cx.sleep(60);
  }
}

// The pane area under the tab bar, in window pixels.
export function mainRect(st, layerHeight) {
  const body = find(layout(), "work-body");
  const padding = body?.padding;
  const horizontal = Array.isArray(padding) ? padding[1] : (padding ?? 8);
  const vertical = Array.isArray(padding) ? padding[0] : (padding ?? 8);
  const gap = body?.gap ?? 8;
  const panel = find(layout(), "panel");
  const panelWidth = panel && !panel.hidden ? (panel.size?.px ?? 0) + gap : 0;
  const status = find(layout(), "status-row")?.size?.px ?? find(layout(), "status")?.size?.px ?? 28;
  const top = st.bar.y + st.bar.height + vertical;
  return {
    left: st.bar.x + horizontal,
    right: st.bar.x + st.bar.width - horizontal - panelWidth,
    top,
    bottom: (st.bar.y + layerHeight) - status - vertical,
  };
}

// Every pane of the shown tab with the bounds its header reported. Header y
// positions give the rows, and a column's next header gives a pane's height.
function measuredPanes(tabId, main) {
  const all = panes().filter((pane) => pane.tab === tabId);
  if (!all.length || all.some((pane) => pane.zoomed)) return null;
  const geometry = shared("pane-geometry") ?? {};
  const items = all.map((pane) => ({ ...pane, ...(geometry[pane.pane] ?? {}) }));
  if (items.some((item) => item.x == null || item.y == null || item.w == null)) return null;

  const columns = [];
  for (const item of items) {
    let column = columns.find((c) => Math.abs(c.x - item.x) <= 14);
    if (!column) {
      column = { x: item.x, width: item.w, items: [] };
      columns.push(column);
    }
    column.items.push(item);
    column.width = Math.max(column.width, item.w);
  }
  for (const column of columns) {
    column.items.sort((a, b) => a.y - b.y);
    for (let i = 0; i < column.items.length; i++) {
      const item = column.items[i];
      const next = column.items[i + 1];
      item.h = Math.max(20, (next ? next.y : main.bottom) - item.y);
      item.w = column.width;
    }
  }
  return items;
}

// The pane under the pointer and the side of it the drag would take.
// `allowed`/`deny` are about this pane's split limits only.
export function computeDrop(st, size) {
  if (!st.bar || !size) return null;
  const main = mainRect(st, size.height);
  const active = spaces().find((space) => space.active);
  const tab = active?.tabs.find((t) => t.active);
  if (!tab) return null;
  const all = panes().filter((pane) => pane.tab === tab.id);
  if (!all.length) return null;

  // Over the bar or beside the pane area: the bar owns that drop.
  if (
    st.point.x < main.left - 4 || st.point.x > main.right + 4 ||
    st.point.y < main.top - 4 || st.point.y > main.bottom + 4
  ) return null;

  const fullWidth = main.right - main.left;
  const fullHeight = main.bottom - main.top;
  const items = measuredPanes(tab.id, main);

  // No measured geometry (a layout without pane headers, or a just-made pane):
  // only a single pane is known to be safe.
  if (!items) {
    if (all.some((pane) => pane.zoomed))
      return { pane: null, side: null, allowed: false, deny: "Unzoom this tab first", rect: null };
    const pane = all.find((p) => p.focused) ?? all[0];
    const side = sideIn(st.point, { x: main.left, y: main.top, w: fullWidth, h: fullHeight });
    const deny = all.length >= 4
      ? "Max 4 panes"
      : all.length > 1 ? "Split layout is not measured yet" : null;
    return {
      pane: pane.pane,
      side,
      allowed: !deny,
      deny,
      rect: halfRect({ x: main.left, y: main.top, w: fullWidth, h: fullHeight }, side),
    };
  }

  // The pointer can sit in a pane gap: snap to the nearest pane.
  let best = null;
  for (const item of items) {
    const dx = st.point.x < item.x ? item.x - st.point.x
      : st.point.x > item.x + item.w ? st.point.x - (item.x + item.w) : 0;
    const dy = st.point.y < item.y ? item.y - st.point.y
      : st.point.y > item.y + item.h ? st.point.y - (item.y + item.h) : 0;
    const distance = dx * dx + dy * dy;
    if (!best || distance < best.distance) best = { item, distance };
  }
  if (!best || best.distance > 48 * 48) return null;

  const item = best.item;
  const side = sideIn(st.point, item);
  const horizontal = side === "left" || side === "right";

  // How many columns and rows this tab has now. A single row is allowed to
  // grow to four side-by-side panes; once it has more than one row the normal
  // 2x2 limit applies.
  const xs = [];
  const ys = [];
  for (const pane of items) {
    if (!xs.some((x) => Math.abs(x - pane.x) <= 14)) xs.push(pane.x);
    if (!ys.some((y) => Math.abs(y - pane.y) <= 14)) ys.push(pane.y);
  }
  const columns = xs.length;
  const rows = ys.length;

  let deny = null;
  if (all.length >= 4) {
    deny = "Max 4 panes";
  } else if (horizontal) {
    if (rows > 1) {
      // With more than one row, a new column must still make the 2x2 grid:
      // the pane has to span the full width of the current columns.
      if (columns > 2 || item.w < fullWidth * FULL) deny = "Horizontal split is full";
    } else if (columns >= 4) {
      // One row may grow to four columns side by side.
      deny = "Horizontal split is full";
    }
  } else {
    // A new row is allowed only while there are at most two columns, and the
    // pane must span the full height so it stacks into the 2x2 grid.
    if (columns > 2 || item.h < fullHeight * FULL) deny = "Vertical split is full";
  }
  return {
    pane: item.pane,
    side,
    allowed: !deny,
    deny,
    rect: halfRect(item, side),
  };
}

function sideIn(point, rect) {
  const dx = (point.x - (rect.x + rect.w / 2)) / Math.max(1, rect.w / 2);
  const dy = (point.y - (rect.y + rect.h / 2)) / Math.max(1, rect.h / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? "left" : "right";
  return dy < 0 ? "up" : "down";
}

function halfRect(rect, side) {
  if (side === "left")
    return { left: rect.x, top: rect.y, width: rect.w / 2, height: rect.h };
  if (side === "up")
    return { left: rect.x, top: rect.y, width: rect.w, height: rect.h / 2 };
  if (side === "down")
    return { left: rect.x, top: rect.y + rect.h / 2, width: rect.w, height: rect.h / 2 };
  return { left: rect.x + rect.w / 2, top: rect.y, width: rect.w / 2, height: rect.h };
}

// The pane a dragged pane would trade places with.
export function paneSwapTarget(st, size) {
  if (!st.bar || !size) return null;
  const main = mainRect(st, size.height);
  if (
    st.point.x < main.left - 4 || st.point.x > main.right + 4 ||
    st.point.y < main.top - 4 || st.point.y > main.bottom + 4
  ) return null;
  const items = measuredPanes(st.tab, main);
  if (!items) return null;
  let best = null;
  for (const item of items) {
    if (item.pane === st.pane) continue;
    const dx = st.point.x < item.x ? item.x - st.point.x
      : st.point.x > item.x + item.w ? st.point.x - (item.x + item.w) : 0;
    const dy = st.point.y < item.y ? item.y - st.point.y
      : st.point.y > item.y + item.h ? st.point.y - (item.y + item.h) : 0;
    const distance = dx * dx + dy * dy;
    if (!best || distance < best.distance) best = { item, distance };
  }
  if (!best || best.distance > 48 * 48) return null;
  return {
    pane: best.item.pane,
    rect: { left: best.item.x, top: best.item.y, width: best.item.w, height: best.item.h },
  };
}

export function swapPreview(st, t) {
  if (!st.swapRect) return null;
  const rect = st.swapRect;
  const inset = 4;
  return div()
    .absolute()
    .left(rect.left + inset)
    .top(rect.top + inset)
    .w(Math.max(0, rect.width - inset * 2))
    .h(Math.max(0, rect.height - inset * 2))
    .rounded(10)
    .border(2)
    .border_color(t.accent)
    .bg(alpha(t.accent, "22"))
    .flex()
    .items_center()
    .justify_center()
    .child(
      div()
        .px(12)
        .py(6)
        .rounded(7)
        .bg(alpha(t.background, "d9"))
        .text_color(t.accent)
        .text_size(13)
        .font_weight(600)
        .child("Swap panes"),
    );
}

// Which tab the pointer is over while it is still on the bar, and where the
// insertion line goes. `tabs`/`contentX` are published by the bar.
export function barTargetAt(st, point) {
  if (!st.bar || !Array.isArray(st.tabs)) return null;
  if (point.y > st.bar.y + st.bar.height + 2) return null;
  if (point.y < st.bar.y - 2) return null;
  let x = st.contentX;
  for (const tab of st.tabs) {
    if (point.x < x + tab.width) {
      const after = point.x > x + tab.width / 2;
      return { id: tab.id, after, insertX: x + (after ? tab.width : 0) };
    }
    x += tab.width + st.gap;
  }
  // Past the "+" and the toolbar buttons is not a drop target.
  if (point.x > x + 8) return null;
  const last = st.tabs[st.tabs.length - 1];
  return last ? { id: last.id, after: true, insertX: x - st.gap } : null;
}

export function ghostWidth(st) {
  const name = String(st.name ?? "Tab");
  return Math.min(230, Math.max(104, name.length * 8 + (st.icon ? 48 : 32)));
}

export function insertLine(st, t) {
  return div()
    .absolute()
    .left(st.barInsertX)
    .top(st.bar.y + 6)
    .w(2)
    .h(Math.max(8, st.bar.height - 12))
    .rounded(1)
    .bg(t.accent);
}

export function dropPreview(st, t) {
  if (!st.dropRect) return null;
  const rect = st.dropRect;
  const allowed = st.splittable && st.allowed;
  const color = allowed ? t.accent : t.blocked;
  const hint = !st.splittable
    ? (st.reason ?? "Can't split this tab")
    : (!st.allowed ? (st.deny ?? "Can't place here") : `Split ${st.side}`);
  const inset = 4;
  return div()
    .absolute()
    .left(rect.left + inset)
    .top(rect.top + inset)
    .w(Math.max(0, rect.width - inset * 2))
    .h(Math.max(0, rect.height - inset * 2))
    .rounded(10)
    .border(2)
    .border_color(color)
    .bg(alpha(t.accent, allowed ? "22" : "1a"))
    .flex()
    .items_center()
    .justify_center()
    .child(
      div()
        .px(12)
        .py(6)
        .rounded(7)
        .bg(alpha(t.background, "d9"))
        .text_color(color)
        .text_size(13)
        .font_weight(600)
        .child(hint),
    );
}

// A pane dragged back to the bar: the whole bar is the drop target.
export function barDrop(st, t, size) {
  const right = Math.max(st.bar.x + 80, size.width);
  return div()
    .absolute()
    .left(st.bar.x)
    .top(st.bar.y)
    .w(Math.max(0, right - st.bar.x))
    .h(st.bar.height)
    .rounded(8)
    .border(2)
    .border_color(t.accent)
    .bg(alpha(t.accent, "22"))
    .flex()
    .items_center()
    .justify_center()
    .child(
      div()
        .px(12)
        .py(4)
        .rounded(7)
        .bg(alpha(t.background, "d9"))
        .text_color(t.accent)
        .text_size(13)
        .font_weight(600)
        .child("Drop to make a tab"),
    );
}

function ghostPill(st, t, width) {
  return h_flex()
    .h(30)
    .w(width)
    .px(10)
    .gap(7)
    .flex_none()
    .items_center()
    .rounded(8)
    .border(1)
    .border_color(t.accent)
    .bg(t.raised)
    .text_color(t.foreground)
    .text_size(12.8)
    .shadow_lg()
    .when(st.icon, (el) =>
      el.child(
        st.iconTint
          ? svg(st.icon).size(14).text_color(t.muted)
          : image(st.icon).size(14),
      ),
    )
    .child(div().min_w(0).truncate().child(String(st.name ?? "Tab")));
}

export function dragGhost(st, t, point, width, height) {
  const w = ghostWidth(st);
  const left = Math.min(Math.max(8, point.x + 14), Math.max(8, width - w - 8));
  const top = Math.min(Math.max(8, point.y + 16), Math.max(8, height - 44));
  return div()
    .absolute()
    .left(left)
    .top(top)
    .transition("left", { duration: 60, easing: "ease-out" })
    .transition("top", { duration: 60, easing: "ease-out" })
    .child(ghostPill(st, t, w));
}
