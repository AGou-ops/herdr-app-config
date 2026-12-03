// Modified from Herdr's `tabs` mod (version 0.1.18, Apache-2.0): see NOTICE at the repository root.
// Changes marked "names:" include tab aliases and the Power Tools toolbar controls.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { appHome, checking, exec, readTextFile, writeTextFile, spaces, panes, focused, nextCommand, run, notify, openOverlay, theme, window, shared, layout, settings, props, closeOverlay } from "herdr";
// names: made-up tab names while shared `names.hidden` is on.
import * as alias from "./alias.js";
import {
  DRAG_KEY, LONG_PRESS_MS, TAB_GAP, abortDrag, activeDrag, barDrop, barTargetAt,
  commitDrag, computeDrop, dragGhost, dropPreview, insertLine, paneSwapTarget,
  patchDrag, startDrag, swapPreview,
} from "./drag.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    // The drag's overlay copy only draws; it keeps no bar state.
    if (props()?.tabDragLayer === true) {
      this.size = null;
      this.isLayer = true;
      return;
    }
    this.press = null;
    this.pressTimer = null;
    this.pointerPos = null;
    this.barX = null;
    this.barY = null;
    this.barW = 0;
    this.barH = 42;
    this.tabWidths = {};
    this.lights = 10;
    this.scroll = ScrollHandle.new();
    // A reload in the middle of a drag: the overlay must not outlive it.
    const stale = activeDrag();
    if (stale?.overlay) { closeOverlay(stale.overlay); patchDrag({ active: false }); }
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // names: Hide Names can also be installed without File Editor.
    if (!checking()) cx.spawn(async cx => {
      this.hasEditor = await readTextFile(`${appHome()}/mods/file-editor/mod.json`).then(text => text != null, () => false);
      if (this.hasEditor) cx.notify();
      for (;;) {
        const command = await nextCommand();
        if (command === "toggle-git") this.togglePanel("git");
        else if (this.hasEditor && (command === "toggle-editor" || command === "open-editor")) this.editorAction(focused()?.tab, command);
      }
    });
  }

  // ── Long-press tab drag ───────────────────────────────────────────────────

  // A press only becomes a drag after LONG_PRESS_MS, so a click stays a click.
  pressTab(tab, event, cx) {
    cx.stop_propagation();
    if (event.click_count === 2) {
      this.clearPress();
      run("tab.rename", { id: tab.id });
      return;
    }
    this.clearPress();
    const point = event.position ?? { x: 0, y: 0 };
    this.pointerPos = point;
    this.press = { id: tab.id, point };
    this.pressTimer = cx.timer.after(LONG_PRESS_MS, (timerCx) => {
      this.pressTimer = null;
      if (this.press) this.activateDrag(this.press, timerCx);
    });
  }

  clearPress() {
    this.pressTimer?.cancel();
    this.pressTimer = null;
    this.press = null;
  }

  activateDrag(press, cx) {
    const space = spaces().find((s) => s.active);
    const tab = space?.tabs.find((t) => t.id === press.id);
    if (!space || !tab) { this.clearPress(); return; }
    const tabPanes = panes().filter((pane) => pane.tab === tab.id);
    const lead = tabPanes.find((pane) => pane.program?.agent) ?? tabPanes[0];
    const point = this.pointerPos ?? press.point;
    const bar = this.barRect();
    const scroll = this.scroll.offset?.().x ?? 0;
    const st = {
      id: tab.id,
      space: space.id,
      name: this.tabName(tab, lead),
      icon: lead?.program?.icon ?? null,
      iconTint: lead?.program?.tint ?? true,
      paneCount: tabPanes.length,
      terminal: tabPanes.length === 1 ? tabPanes[0].terminal : null,
      tabActive: tab.active,
      point,
      bar,
      tabs: space.tabs.map((t) => ({ id: t.id, width: this.tabWidths[t.id] ?? 120 })),
      contentX: bar.x + this.lights - scroll,
      gap: TAB_GAP,
    };
    st.splittable = !st.tabActive && st.paneCount === 1 && Boolean(st.terminal);
    if (st.tabActive) st.reason = "This tab is already shown";
    else if (st.paneCount !== 1) st.reason = "Only one-pane tabs can split";
    else if (!st.terminal) st.reason = "This pane is a mod, not a terminal";
    startDrag(st);
    this.press = null;
    this.openLayer(cx);
    cx.notify();
  }

  openLayer(cx) {
    if (activeDrag()?.overlay) return;
    const id = openOverlay({
      mod: "tab-drag",
      kind: "window",
      frame: "none",
      at: { x: 0, y: 0 },
      width: 1,
      height: 1,
      props: { tabDragLayer: true },
    });
    patchDrag({ overlay: id });
  }

  barRect() {
    const sidebar = find(layout(), "sidebar");
    const x = this.barX ?? (sidebar && !sidebar.hidden ? (sidebar.size?.px ?? 0) + 1 : 0);
    return { x, y: this.barY ?? 0, width: this.barW || 600, height: this.barH || 42 };
  }

  // Every window-level move keeps the bar's geometry fresh, and cancels a drag
  // whose release happened outside the window (the next move has no button).
  trackPointer(event, cx) {
    const point = event.position;
    this.pointerPos = point;
    if (event.local_position) {
      this.barX = point.x - event.local_position.x;
      this.barY = point.y - event.local_position.y;
    }
    if (event.pressed_button !== "left" && (this.press || activeDrag())) {
      // Give the overlay window a moment to open: its first move can arrive
      // without the held button. A release outside the window arrives later.
      const st = activeDrag();
      if (!st || Date.now() - st.startedAt > 700) this.cancelDrag(cx);
    }
  }

  cancelDrag(cx) {
    this.clearPress();
    if (activeDrag()) abortDrag();
    cx.notify();
  }

  // Release over the bar: reorder or select, as before.
  releaseTab(tab, _event, cx) {
    cx.stop_propagation();
    if (activeDrag()) {
      commitDrag(cx);
      this.clearPress();
      cx.notify();
      return;
    }
    const press = this.press;
    this.clearPress();
    if (!press) return;
    const space = spaces().find((s) => s.active);
    if (space && press.id !== tab.id) {
      const index = space.tabs.findIndex((t) => t.id === tab.id);
      if (index >= 0) run("tab.move", { id: press.id, index: index + 1 });
    } else if (press.id === tab.id) {
      run("tab.select", { id: tab.id });
    }
  }

  // The window-level observer catches a release over the overlay or anywhere
  // else; commitDrag is a no-op when the tab's own handler got there first.
  windowUp(_event, cx) {
    if (activeDrag()) {
      commitDrag(cx);
      this.clearPress();
      cx.notify();
      return;
    }
    this.pressTimer?.cancel();
    this.pressTimer = null;
  }

  tabName(tab, lead) {
    return shared("names.hidden") === true
      ? alias.label(label(tab, lead), lead?.program?.name)
      : label(tab, lead);
  }

  overBar(st, point) {
    return Boolean(st.bar && point && point.y <= st.bar.y + st.bar.height + 2);
  }

  // A pane drag starts in the header, which does not know the bar's width.
  // The bar runs from the sidebar to the window's right edge.
  normalizedPaneState(st, size) {
    if (!st.bar || st.bar.width > 0 || !size) return st;
    return { ...st, bar: { ...st.bar, width: Math.max(0, size.width - st.bar.x) } };
  }

  // ── The overlay's side: ghost, insertion line, split preview ──────────────

  reportSize(size, _cx) {
    const changed = !this.size || this.size.width !== size.width || this.size.height !== size.height;
    this.size = size;
    if (!changed) return;
    const st = activeDrag();
    if (!st) return;
    if (st.layerWidth === size.width && st.layerHeight === size.height) return;
    const patch = { layerWidth: size.width, layerHeight: size.height };
    if (st.kind === "pane") {
      const swap = paneSwapTarget(this.normalizedPaneState(st, size), size);
      patch.overBar = this.overBar(st, st.point);
      patch.swapPane = swap?.pane ?? null;
      patch.swapRect = swap?.rect ?? null;
    } else {
      const drop = computeDrop(st, size);
      Object.assign(patch, {
        targetPane: drop?.pane ?? null,
        side: drop?.side ?? null,
        allowed: drop?.allowed ?? false,
        deny: drop?.deny ?? null,
        dropRect: drop?.rect ?? null,
      });
    }
    patchDrag(patch);
  }

  layerMove(event, _cx) {
    const st = activeDrag();
    if (!st || !this.size) return;
    const point = event.position;
    if (st.kind === "pane") {
      const over = this.overBar(st, point);
      const swap = paneSwapTarget(this.normalizedPaneState({ ...st, point }, this.size), this.size);
      const swapPane = swap?.pane ?? null;
      if (
        st.point?.x === point.x && st.point?.y === point.y &&
        st.overBar === over && st.swapPane === swapPane
      ) return;
      patchDrag({
        point,
        overBar: over,
        swapPane,
        swapRect: swap?.rect ?? null,
      });
      return;
    }
    const barTarget = barTargetAt(st, point);
    const drop = computeDrop(st, this.size);
    const targetId = barTarget?.id ?? null;
    const insertX = barTarget?.insertX ?? null;
    if (
      st.point?.x === point.x && st.point?.y === point.y &&
      st.barTargetId === targetId && st.barInsertX === insertX &&
      st.targetPane === (drop?.pane ?? null) && st.side === (drop?.side ?? null) &&
      st.allowed === Boolean(drop?.allowed) && st.deny === (drop?.deny ?? null)
    ) return;
    patchDrag({
      point,
      barTargetId: targetId,
      barAfter: barTarget?.after ?? false,
      barInsertX: insertX,
      targetPane: drop?.pane ?? null,
      side: drop?.side ?? null,
      allowed: drop?.allowed ?? false,
      deny: drop?.deny ?? null,
      dropRect: drop?.rect ?? null,
    });
  }

  renderLayer() {
    const t = theme();
    const st = activeDrag();
    const root = div().id("tab-drag-layer").size_full().relative()
      .on_mouse_move((event, cx) => this.layerMove(event, cx))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_event, cx) => { commitDrag(cx, true); })
      .on_size_change((size, cx) => this.reportSize(size, cx));
    if (!st) return root;
    const size = this.size;
    if (!size) return root;
    const children = [];
    if (st.kind === "pane") {
      if (st.overBar && st.bar) children.push(barDrop(st, t, size));
      else if (st.swapPane) children.push(swapPreview(st, t));
    } else {
      if (st.dropRect) children.push(dropPreview(st, t));
      if (st.barInsertX != null) children.push(insertLine(st, t));
    }
    children.push(dragGhost(st, t, st.point, size.width, size.height));
    return root.children(children);
  }

  // names: the editor restores its files from localStorage keyed by { tab }.
  editorAction(tab, command) {
    const here = panes().filter(p => p.tab === tab);
    const editor = here.find(p => p.mod === "file-editor");
    if (editor) {
      if (command === "open-editor") return run("pane.focus", { pane: editor.pane });
      // Herdr closes the tab when its last pane closes. Keep its editor session reachable.
      if (here.length === 1) return notify({ title: "File Editor is the only pane", body: "Split the tab to keep it open when closing the editor." });
      return run("pane.close", { pane: editor.pane });
    }
    const beside = here.find(p => p.focused) ?? here[0];
    if (beside) run("pane.split", { pane: beside.pane, direction: "right", mod: "file-editor", props: { tab } });
  }

  // names: the toolbar and the Git shortcut use the same panel switch.
  togglePanel(id) {
    const panel = find(layout(), "panel"), body = find(panel, "panel-body");
    if (!body) return;
    if (id === "git") {
      const enabled = shared("workspace.panels") ?? ["files", "changes"];
      if (!enabled.includes("changes") || find(body, "changes")?.content?.mod !== "git-panel") return;
      id = "changes";
    }
    if (!panel.hidden && body.active === id) run("layout.hide", { id: "panel" });
    else if (id === "search") run("project-search.open");
    else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    return props()?.tabDragLayer === true ? this.renderLayer() : this.renderBar();
  }

  renderBar() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const drag = activeDrag();
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const allPanes = panes();
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      // names: a tab's number and a bare program's name stay; the rest is made up.
      const name = this.tabName(c, lead);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .on_size_change((size, cx) => {
          this.tabWidths[c.id] = size.width;
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
        })
        .border(1).border_color(drag?.id === c.id ? t.accent : c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .opacity(drag?.id === c.id ? 0.35 : 1)
        .transition("opacity", { duration: 140, easing: "ease-out" })
        .on_mouse_down("left", (e, cx) => this.pressTab(c, e, cx))
        .on_mouse_up("left", (e, cx) => this.releaseTab(c, e, cx))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "tab-menu", kind: "popup", width: 220, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    // names: the Power Tools panel has a Search child and Git in the Changes slot.
    const search = find(body, "search")?.content?.mod === "project-search";
    const git = find(body, "changes")?.content?.mod === "git-panel";
    this.syncPanel(space, panel, body, enabled);
    // names: Editor toggles a pane, while Files, Search and Git switch the side panel.
    const toolButton = (id, label, icon, on, click) => h_flex().id(id).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
      .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop).on_click(click).child(svg(icon).size(14)).child(label);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return toolButton(`panel-${id}`, label, icon, on, () => this.togglePanel(id));
    };
    this.lights = lightsPadding;
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_size_change((size, _cx) => { this.barW = size.width; this.barH = size.height; })
      .on_window_mouse_move((event, cx) => this.trackPointer(event, cx))
      .on_window_mouse_up("left", (event, cx) => this.windowUp(event, cx))
      .on_mouse_up("left", (_event, cx) => {
        // Only releases on empty bar reach this: a tab stops propagation.
        if (activeDrag()) commitDrag(cx);
        this.clearPress();
        cx.notify();
      })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(TAB_GAP).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item))
        .child(button("tab-new", "+", () => openOverlay({ mod: "tab-new-menu", kind: "popup", width: 250, height: 512 }))))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(search, el => el.child(panelButton("search", "Search", "mods/workspace-chrome/search.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", git ? "Git" : "Changes", "mods/changes/changes.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tab-drag/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tab-drag/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tab-drag/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
