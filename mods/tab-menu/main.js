// A tab's context menu. The shipped `menu` mod's tab items plus "Unsplit all
// panes": every pane but the focused one gets its own tab, still running.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay, panes, props, run, spaces, theme } from "herdr";

function icon(command) {
  if (command === "tab.rename") return "mods/workspace-chrome/square-pen.svg";
  if (command === "tab.new" || command === "new-tab") return "mods/workspace-chrome/plus.svg";
  if (command === "unsplit-all") return "mods/workspace-chrome/layers.svg";
  return "mods/workspace-chrome/x.svg";
}

// Same append-last behavior as the tab bar's + menu.
function newTab(spaceId) {
  const space = spaces().find((s) => s.id === spaceId);
  if (!space) return;
  run("tab.new", { space: spaceId, focus: false });
  run("tab.select", { index: space.tabs.length + 1 });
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

// A parked terminal needs its core park acknowledged before keep takes again.
async function keepWithRetry(cx, terminal) {
  for (let attempt = 0; attempt < 20; attempt++) {
    run("terminal.keep", { terminal, place: "tab" });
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

// Keep one pane in the tab; every other terminal pane becomes a tab of its own.
async function unsplitAll(cx, tabId) {
  const initial = panes().filter((pane) => pane.tab === tabId);
  if (initial.length < 2) return;
  const stay = initial.find((pane) => pane.focused) ?? initial[0];
  let moved = 0;
  let skipped = 0;
  for (const pane of initial) {
    if (pane === stay) continue;
    if (!pane.terminal) { skipped++; continue; }
    if (!panes().some((p) => p.pane === pane.pane)) continue;
    run("terminal.park", { terminal: pane.terminal });
    if (!(await waitFor(cx, () => !panes().some((p) => p.terminal === pane.terminal), 3000))) {
      skipped++;
      continue;
    }
    if (!(await keepWithRetry(cx, pane.terminal))) {
      skipped++;
      run("terminal.keep", { terminal: pane.terminal, place: "tab" });
      continue;
    }
    moved++;
  }
  run("tab.select", { id: tabId });
  if (!moved)
    notify({
      title: "Unsplit",
      body: skipped ? "Only mod panes were found; they can't become tabs." : "Nothing to unsplit.",
      level: "info",
    });
  else if (skipped)
    notify({
      title: "Unsplit",
      body: `${moved} pane${moved === 1 ? "" : "s"} moved to tabs; ${skipped} could not move.`,
      level: "info",
    });
}

export default class TabMenu extends View {
  init(_props, cx) {
    this.at = 0;
    this.working = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  items() {
    const target = props()?.target ?? {};
    const id = target.id;
    const space = spaces().find((s) => s.tabs?.some((tab) => tab.id === id));
    const tabs = space?.tabs ?? [];
    const index = tabs.findIndex((tab) => tab.id === id);
    const count = panes().filter((pane) => pane.tab === id).length;
    const left = index > 0 ? tabs.slice(0, index) : [];
    const right = index >= 0 ? tabs.slice(index + 1) : [];
    return [
      ["Rename", "tab.rename", { id }],
      ["New tab", "new-tab", { space: target.space ?? space?.id }],
      ...(count > 1 ? [["Unsplit all panes", "unsplit-all", { id }]] : []),
      ...(left.length
        ? [["Close tabs to the left", "close-tabs", { id, side: "left", ids: left.map((tab) => tab.id) }]]
        : []),
      ...(right.length
        ? [["Close tabs to the right", "close-tabs", { id, side: "right", ids: right.map((tab) => tab.id) }]]
        : []),
      ["Close", "close-tabs", { id, side: "tab", ids: [id] }],
    ];
  }

  choose(i, cx) {
    if (this.working) return;
    const it = this.items()[i];
    if (!it) return;
    if (it[1] === "unsplit-all") {
      // The menu stays up and owned until every pane has made its tab, so the
      // task survives even if the user dismisses the popup.
      this.working = true;
      cx.notify();
      cx.spawn(async (cx) => {
        await unsplitAll(cx, it[2].id);
        closeOverlay(props().overlay);
      }, { owner: null });
      return;
    }
    if (it[1] === "new-tab") {
      closeOverlay(props().overlay);
      newTab(it[2].space);
      return;
    }
    if (it[1] === "close-tabs") {
      const target = props()?.target ?? {};
      const space = spaces().find((s) => s.tabs?.some((tab) => tab.id === target.id));
      const tabs = space?.tabs ?? [];
      const ids = it[2].ids ?? [];
      const names = ids.map((tabId) => tabs.find((tab) => tab.id === tabId)?.name ?? tabId);
      const side = it[2].side;
      const title = side === "tab"
        ? `Close “${names[0] ?? "tab"}”?`
        : `Close ${ids.length} tab${ids.length === 1 ? "" : "s"} to the ${side}?`;
      const detail = side === "tab"
        ? (tabs.length === 1
          ? "Its terminals will end, and its space will close."
          : "Its terminals will end.")
        : `Close: ${names.join(", ")}. Their terminals will end.`;
      closeOverlay(props().overlay);
      openOverlay({
        mod: "tab-close-confirm",
        kind: "dialog",
        width: 460,
        height: 240,
        props: { title, detail, tabs: ids },
      });
      return;
    }
    closeOverlay(props().overlay);
    run(it[1], it[2]);
  }

  render() {
    const t = theme();
    if (this.working) {
      return v_flex()
        .id("tab-menu")
        .w_full()
        .p(12)
        .gap(8)
        .items_center()
        .bg(t.popover)
        .text_size(12.8)
        .text_color(t.foreground)
        .child(svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.accent).spin(900))
        .child("Unsplitting panes…");
    }
    const list = this.items();
    return v_flex()
      .id("tab-menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(it[1] === "tab.close" && i > 0, (el) =>
              el.child(div().mx(7).my(4).h(1).bg(t.border)),
            )
            .child(
              h_flex()
                .id(`tmi-${i}`)
                .h(31)
                .px(8)
                .gap(9)
                .rounded(7)
                .items_center()
                .text_color(t.foreground)
                .when(i === this.at, (el) => el.bg(t.selected))
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.choose(i, cx))
                .child(svg(icon(it[1])).size(14).flex_none().text_color(t.muted))
                .child(div().flex_1().child(it[0])),
            ),
        ),
      );
  }
}
