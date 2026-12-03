// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane-names" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.
//
// Modified from Herdr's `pane` mod (version 0.1.18, Apache-2.0): see NOTICE at the repository root.
// While shared `names.hidden` is on, the folder is a made-up one,
// and a terminal's name is its program's (or a made-up one for a pane someone named). A mod
// pane's name stays: it is the file shown, which is content.
// The Power Tools layout also enables plain mouse Back/Forward in terminal frames.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { openOverlay, panes, props, run, setShared, theme, home, layout, shared, spaces } from "herdr";

// The tab bar's drag state: shared with the `tab-drag` mod.
const DRAG_KEY = "tab-drag.state";
// Where each header is: the tab drag uses it to split the pane under the pointer.
const GEOMETRY_KEY = "pane-geometry";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// The top tab bar: the tab-drag mod lives there. Width is filled in by the
// overlay (the bar runs to the window's right edge).
function tabBar() {
  const root = layout();
  const sidebar = findNode(root, "sidebar");
  const tabs = findNode(root, "tabs");
  return {
    x: sidebar && !sidebar.hidden ? (sidebar.size?.px ?? 0) + 1 : 0,
    y: 0,
    width: 0,
    height: tabs?.size?.px ?? 42,
  };
}
// names: a made-up folder and name while shared `names.hidden` is on.
import * as alias from "./alias.js";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

// names: the Power Tools layout opts its terminal frames into workspace history.
function terminalHistoryTarget(bottom) {
  function press(e, cx) {
    const m = e.modifiers;
    if (m.alt || m.control || m.shift || m.platform || m.function) return;
    cx.stop_propagation();
    run(`back-and-forward.${e.button}`);
  }

  // The header spans its pane's width. Herdr clips this transparent hitbox to
  // the frame, even after a split or resize. It only listens for side presses.
  const target = div().absolute().left_0().right_0().h(65536);
  return (bottom ? target.bottom_0() : target.top_0())
    .on_mouse_down("back", press)
    .on_mouse_down("forward", press);
}

export default class Pane extends View {
  init() { this.hovered = false; this.panePress = null; }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  // The header's window bounds are the pane's x, y and width. Height comes from
  // the next header in the same column (see the tab-drag mod).
  reportBounds(event) {
    const pane = props()?.pane;
    const b = event.bounds;
    if (!pane || !b) return;
    const all = shared(GEOMETRY_KEY) ?? {};
    const prev = all[pane];
    if (prev && Math.abs(prev.x - b.x) < 1 && Math.abs(prev.y - b.y) < 1 && Math.abs(prev.w - b.width) < 1) return;
    setShared(GEOMETRY_KEY, { ...all, [pane]: { x: b.x, y: b.y, w: b.width } });
  }

  // A press on the header becomes a drag once it moves: the pane can trade
  // places with another pane or become a tab on the bar.
  headerPress(event, _cx, name) {
    this.panePress = { start: event.position ?? { x: 0, y: 0 }, name };
  }

  headerMove(event, cx) {
    const press = this.panePress;
    if (!press) return;
    if (event.pressed_button !== "left") { this.panePress = null; return; }
    const point = event.position ?? press.start;
    const dx = point.x - press.start.x;
    const dy = point.y - press.start.y;
    if (dx * dx + dy * dy < 36) return;
    this.panePress = null;
    const p = this.me();
    if (p) this.beginMove(p, event, cx, press.name);
  }

  // Drag this pane's terminal to the tab bar to take it out of the split.
  beginMove(p, event, cx, name) {
    if (shared(DRAG_KEY)?.active) return;
    const siblings = panes().filter((pane) => pane.tab === p.tab);
    if (siblings.length < 2 || !p.terminal) return;
    const space = spaces().find((s) => s.tabs?.some((tab) => tab.id === p.tab));
    const bar = tabBar();
    const point = event.position ?? { x: 0, y: 0 };
    const overlay = openOverlay({
      mod: "tab-drag",
      kind: "window",
      frame: "none",
      at: { x: 0, y: 0 },
      width: 1,
      height: 1,
      props: { tabDragLayer: true },
    });
    setShared(DRAG_KEY, {
      active: true,
      kind: "pane",
      pane: p.pane,
      terminal: p.terminal,
      tab: p.tab,
      space: space?.id ?? null,
      name,
      icon: p.program?.icon ?? null,
      iconTint: p.program?.tint ?? true,
      point,
      bar,
      overBar: point.y <= bar.y + bar.height + 2,
      overlay,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });
  }

  moveButton(t, p, name) {
    return div()
      .id(`ph-m-${p.pane}`)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .tooltip("Move to a new tab")
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.beginMove(p, e, cx, name);
      })
      .on_click((_e, cx) => cx.stop_propagation())
      .child(svg("mods/pane-names/to-tab.svg").size(14));
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane-names/${icon}.svg`).size(14));
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const real = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    // names: never the terminal's own title while hidden.
    const hidden = shared("names.hidden") === true;
    const name = !hidden || !p.terminal ? real : p.name ? alias.label(p.name, p.program?.name) : p.program?.name || "shell";
    const where = hidden ? alias.path(p.cwd, home(), spaces().find((s) => s.tabs?.some((c) => c.id === p.tab))?.name) : folder(p.cwd);
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .when(bottom, el => el.border_t(1))
      .when(!bottom, el => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_window_mouse_move((event, cx) => { this.reportBounds(event); this.headerMove(event, cx); })
      .on_mouse_down("left", (event, cx) => { this.reportBounds(event); this.headerPress(event, cx, name); })
      .on_mouse_up("left", () => { this.panePress = null; })
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      // names: mod panes keep their own side-button handlers.
      .when(p.terminal && props()?.terminalHistory === true, el => el.relative().child(terminalHistoryTarget(bottom)))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(where))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .when(panes().filter((x) => x.tab === p.tab).length > 1 && Boolean(p.terminal), e => e.child(this.moveButton(t, p, name)))
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
