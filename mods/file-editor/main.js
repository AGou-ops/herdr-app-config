// A text editor that opens as a pane beside the terminals: the files of a tab as a strip of
// tabs, long lines wrapped (or not, a file at a time), find and replace, Markdown shortcuts and a
// rendered preview, the find bar's matches lit in it too.
//
// One editor a tab. The Files panel (`file-explorer`) and the Search panel (`project-search`)
// split it in with props { tab } and ask for a file through shared state; the editor that
// belongs to that tab takes the request:
//   file-editor.open   { tab, path, on, at, select?, temporary? }   path is absolute; on: the machine, null
//                      for here; select: { line (from 1), start, end (in that line) }, what a
//                      search found there, to show selected
//   file-editor.moved  { from, to, on, at }     a file or a folder was renamed or moved
// And it says which file it shows, for the panel to mark it in the tree:
//   file-editor.shown  { [tab]: { path, on } }  no entry: the tab's editor shows no file
//
// Only whole files are edited: one cut short for its size is shown read-only. A file on another
// machine is saved through a shell script there (remote.js). Nothing is saved until asked
// (`save`), and a save is refused when the file changed since it was read: the editor then asks.
// What is open, and every unsaved text, is kept in this copy's localStorage as it is typed, so
// closing the pane, a reload of the mod or a restart loses nothing.
//
// A file git has is held against the last commit: a strip beside the text marks where its
// lines were added, changed or deleted (diff.js), and next-change and prev-change go there.
//
// The editing itself is Herdr's `Editor`: undo, several cursors (Alt-click, Cmd-Alt-Up/Down),
// indenting, bracket pairs, folding. What this mod adds is in edit.js, and reaches it as key
// commands (keys.json, section `mod:file-editor`): save, find, replace, find-next, find-prev,
// escape, preview, wrap, close, close-all, close-others, close-right, toggle-pin,
// bold, italic, code, strike, link, bullets, numbers, tasks, comment,
// line-up, line-down, duplicate, next-same, next-change, prev-change, search-project.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, TextareaState, Textarea, TextView, v_virtual_list, VirtualListScrollHandle, Scrollbar } from "gpui-base";
import { props, shared, setShared, readTextFile, writeTextFile, exec, theme, settings, nextCommand, notify, keys, checking, panes, focused, layout, run, openOverlay, closeOverlay, window as app } from "herdr";
import * as edit from "./edit.js";
import * as diff from "./diff.js";
import * as remote from "./remote.js";
import * as fieldKeys from "./fieldkeys.js";
import * as previews from "./preview.js";

const MOD = "file-editor";
// The pane's name while it shows no file.
const TITLE = "File Editor";
const OPEN = "file-editor.open", MOVED = "file-editor.moved", SHOWN = "file-editor.shown";
const TAB_ACTION = "file-editor.tab-action";
const TAB_ACTIONS = {
  "close": "Close",
  "close-others": "Close Others",
  "close-right": "Close to the Right",
  "close-all": "Close All",
};
// The Search panel (`project-search`), and what it reads in shared state (its header).
const SEARCH = "project-search", ASK = "project-search.toggle-ask";
// A request older than this was left by a window that closed before it was taken.
const FRESH = 10000;
// More text than this is shown cut short, and read-only.
const MOST = 400000;
// How often the file shown is read again, to notice a change made elsewhere (an agent, git),
// and how often the timer asks whether that is due: coming back to Herdr reads at the next tick.
const LOOK_EVERY = 5000, LOOK_TICK = 1000;
// How long after the last key the unsaved text is put in localStorage.
const STASH_AFTER = 800;
// How long after a key the marks of what changed are worked out again, and the least time
// between two looks at what the last commit has.
const MARK_AFTER = 200, HEAD_EVERY = 2000;
// The strip of marks: its width, and the least height of a mark.
const RULER = 8, MARK = 4;
// The text's size: the terminals' (as Herdr's own Files preview has it since 0.1.17), else SIZE.
// And how tall a row of it is for that size (GPUI's line height, the golden ratio, on whole
// pixels of the zoomed window).
const SIZE = 13;
const textSize = () => Number(settings()?.font_size) || SIZE;
const rowHeight = (zoom, size) => Math.round(size * 1.618034 * zoom) / zoom;
const NO_MARKS = { marks: [], lines: 1 };
// Going to a change: how many lines around it are brought into sight with it, and how long
// the editor is given to scroll between two moves of the cursor.
const AROUND = 3, MOVE_AFTER = 40;
// How long a place asked for is gone to again, when the file turns out to have changed on disk.
const GOAL_FOR = 3000;
const STORE = "state";
const REFOCUS = 300, REFOCUS_SOON = 60;
const CSV_WIDTH = 150, CSV_MIN_WIDTH = 64, CSV_MAX_WIDTH = 800, CSV_GUTTER = 52;
const CSV_ROW = 27, CSV_EDIT_ROW = 76;
const csvWidth = width => Math.max(CSV_MIN_WIDTH, Math.min(CSV_MAX_WIDTH, width));
const linkModifier = e => (app()?.platform === "macos" ? e.modifiers?.platform : e.modifiers?.control)
  && !e.modifiers?.alt && !e.modifiers?.shift;
function openWeb(url, cx) {
  try { cx.open_url(url); }
  catch { notify({ title: "This is not a valid web link", level: "info" }); }
}
// At most this many of the find bar's matches are lit in the preview: each is a call in render().
const LIT_MOST = 300;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html", markdown: "md", mdx: "md" };


const base = path => path.slice(path.lastIndexOf("/") + 1);
const same = (a, b) => Boolean(a && b) && a.start === b.start && a.end === b.end;
const idOf = (path, on) => `${on ?? ""}\n${path}`;
// A theme color at `alpha` (two hex digits), when it is a plain #rrggbb.
const tint = (color, alpha) => (/^#[0-9a-f]{6}$/i.test(color ?? "") ? color + alpha : color);
// The editor's indent for a text (edit.indent()).
const indentOf = d => edit.indent(d.text, d.name);

// "cmd-shift-z" as a Mac shows it: "⇧⌘Z".
const SIGN = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const KEY = { up: "↑", down: "↓", left: "←", right: "→", enter: "↩", escape: "Esc" };
function keyLabel(chord) {
  const parts = chord.split("-"), key = parts.pop() || "-";
  return ["ctrl", "alt", "shift", "cmd"].filter(m => parts.includes(m)).map(m => SIGN[m]).join("") + (KEY[key] ?? (key.length === 1 ? key.toUpperCase() : key));
}
// What a control says when pointed at: what it does, and the key bound to it.
function hint(text, command) {
  const bound = keys().find(k => k.action === `${MOD}.${command}` && !k.keys.includes(" "));
  return bound ? `${text} (${keyLabel(bound.keys)})` : text;
}

export default class FileEditor extends View {
  init(_props, cx) {
    const menu = props()?.tabMenu;
    if (menu) {
      this.menu = menu;
      this.menuAt = 0;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this.tab = props()?.tab ?? null;
    this.editor = `${Date.now()}-${Math.random()}`;
    this.docs = []; // the open files, in the strip's order (see load())
    this.active = null; // the id of the one shown
    this.closing = null;
    this.serial = 0;
    this.seen = { open: 0, moved: Date.now() };
    // The pane's own place for the keyboard, for when no text can take it (the preview, no
    // file): the keys in `mod:file-editor` count only while the keyboard is in this pane.
    this.handle = cx.focus_handle();
    // Keys that need to win inside native text fields: see fieldkeys.js.
    fieldKeys.bind(MOD, cx);
    this.find = { open: false, replacing: false, cs: false, regex: false, matches: [], at: -1, error: null, focused: null };
    this.query = InputState.new({ placeholder: "Find" });
    this.to = InputState.new({ placeholder: "Replace" });
    this.query.on("change", (_e, cx) => { this.search(true); cx.notify(); });
    this.query.on("submit", (e, cx) => { if (e.secondary) this.goTo(cx); else this.step(e.shift ? -1 : 1); cx.notify(); });
    this.to.on("submit", (_e, cx) => { this.replaceOne(); cx.notify(); });
    for (const [name, input] of [["query", this.query], ["to", this.to]]) {
      input.on("focus", (_e, cx) => { this.find.focused = name; cx.notify(); });
      input.on("blur", (_e, cx) => { if (this.find.focused === name) this.find.focused = null; cx.notify(); });
    }
    this.restore(cx);
    cx.spawn(async cx => {
      for (;;) { const command = await nextCommand(); this.command(command, cx); cx.notify(); }
    });
    // A file on another machine is read again when its tab is shown, not on a timer.
    if (!checking()) {
      previews.prune();
      cx.timer.every(LOOK_TICK, cx => this.poll(cx));
    }
  }

  // The timed look at the file shown. Not while Herdr is not the active app; the first tick
  // with Herdr active again looks at once, since the file may have been changed in another
  // app. Only the timer waits: a save, a request and a tab shown look by themselves.
  // `app` is Herdr's `window()`, null in a check.
  poll(cx) {
    if (app()?.active === false) { this.away = true; return; }
    const now = Date.now();
    if (!this.away && now - (this.lookedAt ?? 0) < LOOK_EVERY) return;
    this.away = false; this.lookedAt = now;
    const d = this.doc();
    if (d && !d.on) { this.look(d, cx); this.head(d, cx); }
  }

  // The pane is going (or the app): what was typed is kept for the next time.
  async close() {
    if (this.menu) return;
    this.store();
    if (this.tab) this.say(null);
    await Promise.all(this.docs.map(d => previews.discard(d.media?.dir)));
  }

  doc() {
    return this.docs.find(d => d.id === this.active) ?? null;
  }

  // The file shown, when it can be changed now.
  editable() {
    const d = this.doc();
    return d && d.state && !d.readonly && !d.preview ? d : null;
  }

  // What is open and what is unsaved, in localStorage.
  store() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        active: this.active,
        open: this.docs.map(d => {
          const cell = this.csvReplacement(d);
          const draft = cell ? d.text.slice(0, cell.range.start) + cell.insert + d.text.slice(cell.range.end) : d.text;
          return { path: d.path, on: d.on, preview: d.preview, wrap: d.wrap, pinned: d.pinned, temporary: d.temporary,
            ...(d.csvWidths ? { csvWidths: d.csvWidths } : {}),
            ...(d.dirty || Boolean(cell) ? { draft, base: d.base } : {}) };
        }),
      }));
    } catch (e) { console.log(`${MOD}: could not keep the open files: ${e}`); }
  }

  // Soon: once for a burst of typing.
  stash(cx) {
    if (this.stashing) return;
    this.stashing = true;
    cx.timer.after(STASH_AFTER, () => { this.stashing = false; this.store(); });
  }

  restore(cx) {
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(STORE) ?? "null"); } catch { kept = null; }
    for (const o of kept?.open ?? []) {
      if (typeof o?.path === "string") this.load(o, cx, false);
    }
    if (this.docs.some(d => d.id === kept?.active)) this.active = kept.active;
    if (previews.binary(this.doc()?.kind)) this.refreshPreview(this.doc(), cx);
  }

  // Opens `path`, or shows it when it is open already. `kept`: what was unsaved the last time
  // ({ draft, base: the file's text the draft began from }).
  load(o, cx, show = true) {
    const id = idOf(o.path, o.on);
    let d = this.docs.find(d => d.id === id);
    // Herdr focuses the pane after the click that asked for the file, which can take the
    // keyboard from the text again: so it is taken once more, a moment later.
    if (show) cx.timer.after(REFOCUS, () => { if (this.active === id && !this.find.focused) this.focus(); });
    // What a search found is gone to a moment later: once the text is drawn, and after
    // Herdr has focused the pane, which takes the keyboard (and so the selection) from it.
    const reveal = d => { if (show && o.select) cx.timer.after(REFOCUS_SOON, cx => { if (this.active === d.id) this.reveal(d, o.select, cx); }); };
    if (show && (this.doc()?.id !== id || o.select)) this.finishCsv(this.doc(), cx);
    if (d) {
      if (show) {
        if (!o.temporary) d.temporary = false;
        this.show(d, cx);
        reveal(d);
      }
      return;
    }
    const draft = typeof o.draft === "string" ? o.draft : null;
    d = {
      id, n: ++this.serial, path: o.path, on: o.on ?? null, name: base(o.path), kind: previews.format(o.path),
      state: null, // Herdr's editor for it, once read
      base: o.base ?? null, // the file's text as last read or saved: what a save must still find there. null: no file
      text: draft ?? "", prev: draft ?? "", // preserve a restored draft even before the file is read
      dirty: draft !== null && draft !== (o.base ?? null), readonly: null, // or why, as the pane says it
      preview: Boolean(o.preview), error: null,
      info: null, stats: null, media: null, mediaError: null, page: 1, csvPage: 0, csvColumnPage: 0,
      csvWidths: o.csvWidths && typeof o.csvWidths === "object" ? o.csvWidths : null,
      wrap: o.wrap !== false, // long lines wrapped (the default), or scrolled sideways
      pinned: Boolean(o.pinned),
      temporary: o.temporary === true && !o.pinned && draft === null,
      place: null, picked: "", // the preview's last selection: its range in the text, and what it says
      notice: null, // "changed": on disk under unsaved text (`disk` has it); "gone": deleted on disk
      disk: null, saving: false, looking: false,
      head: null, oid: null, // the file as the last commit has it, and git's name for that. null: git has none
      diff: NO_MARKS, drawn: "", // the lines that differ from `head` (diff.js), and the same as drawn
      stale: false, marking: false, cost: 0, heading: false, headAt: 0,
    };
    d.markdown = d.kind === "markdown";
    d.preview = Boolean(d.kind && !previews.binary(d.kind) && d.preview);
    const previous = d.temporary && this.docs.find(file => file.temporary);
    // A native text change can already be visible before its change callback runs.
    if (previous?.state && !previous.readonly) this.changed(previous, cx);
    if (previous?.temporary && !previous.dirty && !previous.saving) {
      this.docs.splice(this.docs.indexOf(previous), 1, d);
      if (this.closing?.back === previous) this.closing.back = d;
      this.releaseDoc(previous);
    } else {
      this.docs.push(d);
    }
    this.labels = null;
    if (show || !this.active) { this.active = id; this.found(); }
    if (show) this.store();
    if (previews.binary(d.kind)) {
      if (show || this.active === id) this.refreshPreview(d, cx);
      return;
    }
    this.measure(d, cx);
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(d.path, { on: d.on });
        if (!this.docs.includes(d)) return;
        if (text === null && draft === null) { d.error = "This file is no longer there"; return; }
        if (text?.includes("\0")) { d.error = "A binary file: there is no text to show"; return; }
        const long = (text?.length ?? 0) > MOST;
        // From another machine the text comes decoded leniently: bytes that are not UTF-8 would
        // be saved back as something else.
        d.readonly = long ? "Read-only: the file is too large to edit here"
          : d.on && text?.includes("\ufffd") ? "Read-only: the file is not plain UTF-8 text" : null;
        const shown = draft ?? (long ? text.slice(0, MOST) + "\n… (cut short)" : text);
        d.base = draft !== null ? o.base ?? null : text;
        d.text = d.prev = shown;
        if (!long || draft !== null) this.textStats(d, draft ?? text);
        d.dirty = draft !== null && draft !== d.base;
        // The file moved on while the unsaved text waited.
        if (draft !== null && text !== d.base) { if (text === null) { d.base = null; d.notice = "gone"; } else { d.notice = "changed"; d.disk = text; } }
        const t = theme(), ext = d.name.includes(".") ? d.name.split(".").pop().toLowerCase() : "txt";
        const indent = indentOf(d);
        d.state = EditorState.new({
          language: LANG[ext] ?? ext, value: shown, readonly: Boolean(d.readonly), soft_wrap: d.wrap,
          font_family: settings().font_family, font_size: textSize(), tab_size: indent.size, hard_tabs: indent.hard,
          // Markdown's own as code's: headings and list marks as keywords, code as strings,
          // quotes as comments, links as functions; bold and italic as types and constants.
          syntax: {
            keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6,
            heading: t.ansi5, list: t.ansi5, code: t.ansi2, quote: t.dim, link: t.ansi4, strong: t.ansi3, emphasis: t.ansi6,
          },
        });
        d.state.on("change", (_e, cx) => this.changed(d, cx));
        d.state.on("submit", (e, cx) => this.entered(d, e, cx));
        d.state.on("focus", (_e, cx) => { this.look(d, cx); this.head(d, cx); });
        if (this.active === d.id) this.found();
        if (show && this.active === d.id) this.focus();
        reveal(d);
        this.head(d, cx);
        if (d.preview && this.doc() === d) this.refreshPreview(d, cx);
      } catch (e) {
        d.error = "This file can't be shown (too large, or unreadable)";
        console.log(`${MOD}: ${d.path}: ${e}`);
      } finally {
        cx.notify();
      }
    });
  }

  // The keyboard comes here: to the text, or to the pane itself when there is none to type in.
  focus() {
    const d = this.doc();
    if (d?.csvEdit) d.csvEdit.state.focus();
    else if (d?.state && !d.preview) d.state.focus();
    else this.handle.focus();
  }

  // The text changed, by typing or by a command.
  changed(d, cx) {
    if (!this.docs.includes(d)) return;
    const text = d.state.value();
    if (text === d.text) return;
    d.prev = d.text;
    d.text = text;
    const dirty = !d.readonly && text !== d.base;
    if (dirty) d.temporary = false;
    const searching = this.find.open && d.id === this.active;
    if (searching) this.search(false);
    if (dirty !== d.dirty || searching) { d.dirty = dirty; cx.notify(); }
    if (!d.counting) {
      d.counting = true;
      cx.timer.after(140, cx => {
        d.counting = false;
        if (!this.docs.includes(d)) return;
        this.textStats(d);
        cx.notify();
      });
    }
    if (!d.readonly) this.stash(cx);
    this.remark(d, cx);
  }

  // Enter was pressed: its line break is in already. In Markdown, a list goes on.
  entered(d, e, cx) {
    if (!d.markdown || d.readonly || e?.shift || e?.secondary) return;
    const sel = d.state.selected_range();
    if (sel.start !== sel.end) return;
    this.apply(d, edit.continued(d.prev, d.text, sel.start));
    cx.notify();
  }

  // One change to the text, and where the selection goes after it (edit.js).
  apply(d, r) {
    if (!r || !d?.state) return false;
    if (r.range) { d.state.set_selected_range(r.range); d.state.replace(r.insert); }
    if (r.select) d.state.set_selected_range(r.select);
    return true;
  }

  // Reads the file again: a change made elsewhere is shown at once when nothing is unsaved
  // here, and asked about when something is.
  look(d, cx) {
    if (!d) return;
    if (previews.binary(d.kind)) return this.refreshPreview(d, cx);
    this.measure(d, cx);
    if (d.preview && this.doc() === d) this.refreshPreview(d, cx);
    if (!d.state || d.looking || d.saving || d.csvEdit || d.notice === "changed") return;
    const path = d.path;
    d.looking = true;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(path, { on: d.on });
        if (!this.docs.includes(d) || d.path !== path || d.saving || d.csvEdit) return;
        if (text === null) {
          if (d.base !== null && !d.readonly) { d.base = null; d.dirty = true; d.temporary = false; d.notice = "gone"; this.store(); cx.notify(); }
          return;
        }
        if (text === d.base || text.includes("\0") || text.length > MOST) return;
        if (d.dirty && d.text !== text) { d.notice = "changed"; d.disk = text; }
        else {
          this.take(d, text, cx);
          // The place just asked for is another one in the new text.
          if (d.goal && Date.now() - d.goal.at < GOAL_FOR && this.active === d.id) this.reveal(d, d.goal.select, cx);
        }
        cx.notify();
      } catch { /* unreadable for now: the next look tries again */ }
      finally { d.looking = false; }
    });
  }

  measure(d, cx) {
    const { path, on } = d;
    if (d.measuring === path) return;
    d.measuring = path;
    cx.spawn(async cx => {
      try {
        const info = await previews.stamp(path, on);
        if (!this.docs.includes(d) || d.path !== path || (d.info?.key === info?.key && !d.infoError)) return;
        d.info = info; d.infoError = false;
        cx.notify();
      } catch {
        if (this.docs.includes(d) && d.path === path && !d.info && !d.infoError) {
          d.infoError = true;
          cx.notify();
        }
      } finally {
        if (d.measuring === path) d.measuring = null;
      }
    });
  }

  // Text previews use the draft. Raster and PDF data is refreshed when the file changes.
  refreshPreview(d, cx, force = false) {
    const { kind, path, on, text } = d, binary = previews.binary(kind);
    if (!this.docs.includes(d) || (!binary && (!d.preview || !d.state))) return;
    if (kind === "csv") { this.loadCsv(d); return; }
    if (kind === "markdown") {
      if (d.markdownSource !== text) {
        d.markdownSource = text;
        d.markdownLinks = edit.markdownLinks(text);
      }
      return;
    }
    if (!binary && kind !== "svg" && kind !== "html") return;
    if (d.previewJob) {
      if ((force && kind !== "image") || path !== d.previewJob.path || kind !== d.previewJob.kind || (!binary && text !== d.previewJob.text)) d.previewAgain = true;
      return;
    }
    if (!binary && !force && d.media?.text === text && d.media.path === path) return;
    const job = d.previewJob = { text, path, kind }, old = d.media;
    const current = () => d.previewJob === job && this.docs.includes(d) && d.path === path && d.kind === kind && (binary || d.text === text);
    if (force) d.mediaError = null;
    if (kind === "image") cx.timer.after(on ? 45000 : 20000, cx => {
      if (d.previewJob !== job) return;
      const wasCurrent = current();
      d.previewJob = null;
      if (wasCurrent) {
        d.mediaError = "Image preview timed out";
        d.imageFailed = { path, key: job.key };
      }
      if (d.previewAgain) { d.previewAgain = false; this.refreshPreview(d, cx, true); }
      cx.notify();
    });
    cx.spawn(async cx => {
      let result;
      try {
        if (binary) {
          const info = await previews.stamp(path, on);
          if (!current()) return;
          d.info = info;
          job.key = info?.key ?? null;
          if (kind === "image" && !force && d.imageFailed?.path === path && d.imageFailed.key === job.key) return;
          result = await previews.readMedia(path, on, kind, info, force ? null : old, d.page);
        } else {
          if (d.readonly) throw new Error(d.readonly);
          result = await previews.readTextPreview(kind, path, on, text);
        }
        if (!current()) {
          if (result.dir !== old?.dir) await previews.discard(result.dir);
          else if (result.file !== old?.file) await previews.removePage(result.file);
          return;
        }
        d.media = binary ? result : { ...result, text, path };
        d.mediaError = null;
        d.imageFailed = null;
        if (result.page) d.page = result.page;
        if (old?.dir && old.dir !== result.dir) await previews.discard(old.dir);
        else if (old?.file && old.file !== result.file) await previews.removePage(old.file);
      } catch (e) {
        if (current()) {
          d.mediaError = String(e.message ?? e);
          if (kind === "image") d.imageFailed = { path, key: job.key };
        }
      } finally {
        if (d.previewJob === job) {
          d.previewJob = null;
          if (d.previewAgain) { d.previewAgain = false; this.refreshPreview(d, cx, true); }
          cx.notify();
        }
      }
    });
  }

  textStats(d, text = d.text) {
    d.stats = previews.textInfo(text);
    if (d.kind === "svg") d.stats.dimensions = previews.svgDimensions(text);
    if (d.kind === "csv") this.loadCsv(d);
    if (d.kind === "html" || d.kind === "svg") d.sourceLinks = edit.sourceUrls(text);
  }

  loadCsv(d) {
    if (d.readonly || (d.csv?.text === d.text && d.csv.page === d.csvPage && d.csv.columnPage === d.csvColumnPage)) return;
    d.csvScroll ??= VirtualListScrollHandle.new();
    let result = previews.csv(d.text, d.csvPage, d.csvColumnPage);
    const lastRowPage = Math.max(0, Math.ceil(result.rowCount / previews.CSV_ROWS) - 1);
    const lastColumnPage = Math.max(0, Math.ceil(result.columns / previews.CSV_COLS) - 1);
    if (d.csvPage > lastRowPage || d.csvColumnPage > lastColumnPage) {
      d.csvPage = Math.min(d.csvPage, lastRowPage);
      d.csvColumnPage = Math.min(d.csvColumnPage, lastColumnPage);
      result = previews.csv(d.text, d.csvPage, d.csvColumnPage);
    }
    for (const row of result.rows) for (const cell of row.cells) {
      cell.link = Boolean(edit.firstUrl(cell.display));
      cell.label = cell.display.replace(/\r\n|\r|\n/g, " ↵ ");
    }
    d.csv = { ...result, text: d.text, page: d.csvPage, columnPage: d.csvColumnPage };
  }

  startCsv(d, rowIndex, column, cx) {
    if (this.doc() !== d || !d.preview || d.readonly || d.csv?.unclosed || this.closing) return;
    if (d.csvEdit?.rowIndex === rowIndex && d.csvEdit.column === column) return;
    this.finishCsv(d, cx);
    const result = d.csv, row = result.rows[rowIndex], cell = row?.cells[column - result.columnPage * previews.CSV_COLS];
    if (!row || column >= result.columns) return;
    const value = cell ? previews.csvValue(d.text.slice(cell.start, cell.end)) : "";
    const state = TextareaState.new({ value, rows: 2 });
    const editing = d.csvEdit = { state, row, cell, rowIndex, column, separator: result.separator, text: d.text, initial: state.value(), changed: false };
    state.on("change", (_e, cx) => {
      if (d.csvEdit !== editing) return;
      const changed = state.value() !== editing.initial;
      if (changed) d.temporary = false;
      if (changed !== editing.changed) { editing.changed = changed; cx.notify(); }
      this.stash(cx);
    });
    cx.timer.after(REFOCUS_SOON, () => { if (d.csvEdit === editing && this.doc() === d) state.focus(); });
  }

  csvReplacement(d) {
    const e = d?.csvEdit;
    if (!e || e.text !== d.text) return null;
    const value = e.state.value();
    return value === e.initial ? null : previews.csvEdit(d.text, e.row, e.cell, e.column, e.separator, value);
  }

  finishCsv(d, cx, cancel = false) {
    if (!d?.csvEdit) return;
    const replacement = cancel ? null : this.csvReplacement(d);
    const { state } = d.csvEdit;
    d.csvEdit = null;
    if (this.doc() === d) this.handle.focus();
    state.release();
    if (this.apply(d, replacement)) {
      this.changed(d, cx);
      if (d.kind === "csv") this.loadCsv(d);
    }
    this.store();
    if (cancel) this.look(d, cx);
  }

  previewPage(d, step, cx) {
    if (!d || d.previewJob) return;
    if (d.kind === "pdf" && d.media) {
      d.page = Math.max(1, Math.min(d.media.pages, d.media.page + step));
      if (d.page !== d.media.page) this.refreshPreview(d, cx);
    }
    if (d.kind === "csv" && d.preview && d.csv) {
      this.finishCsv(d, cx);
      d.csvPage = Math.max(0, Math.min(Math.ceil(d.csv.rowCount / previews.CSV_ROWS) - 1, d.csvPage + step));
      this.loadCsv(d);
    }
  }

  csvColumns(d, step, cx) {
    this.finishCsv(d, cx);
    const last = Math.max(0, Math.ceil(d.csv.columns / previews.CSV_COLS) - 1);
    d.csvColumnPage = Math.max(0, Math.min(last, d.csvColumnPage + step));
    this.loadCsv(d);
  }

  // The file's text, as it is on disk, becomes the editor's.
  take(d, text, cx) {
    const sel = d.state.selected_range();
    d.base = d.text = d.prev = text;
    this.textStats(d);
    d.dirty = false; d.notice = null; d.disk = null;
    d.state.set_value(text);
    const indent = indentOf(d);
    d.state.set_tab_size(indent.size, indent.hard);
    d.place = null;
    const at = Math.min(sel.start, text.length);
    d.state.set_selected_range({ start: at, end: at });
    if (this.find.open && d.id === this.active) this.search(false);
    this.mark(d);
    this.store();
    if (d.preview && this.doc() === d) this.refreshPreview(d, cx);
  }

  // Reads the file as the last commit has it, when that is not what was read before: the
  // lines that differ from it are marked. A file git doesn't have, in a repository or outside
  // one, has no marks. Only whole files: one cut short would differ in its end.
  head(d, cx) {
    if (!d?.state || d.readonly || d.heading || Date.now() - d.headAt < HEAD_EVERY) return;
    d.heading = true; d.headAt = Date.now();
    const path = d.path, here = () => this.docs.includes(d) && d.path === path;
    const git = (...args) => exec("git", args, { cwd: path.slice(0, path.lastIndexOf("/")) || "/", on: d.on, timeout: 10000 });
    cx.spawn(async cx => {
      try {
        const at = await git("rev-parse", "--verify", "--quiet", `HEAD:./${d.name}`);
        const oid = at.code === 0 ? at.stdout.trim() : null;
        if (!here() || oid === d.oid) return;
        let text = null;
        if (oid) {
          const blob = await git("cat-file", "blob", oid);
          if (!here() || blob.code !== 0) return;
          if (!blob.stdout.includes("\0") && blob.stdout.length <= MOST) text = blob.stdout;
        }
        d.oid = oid; d.head = text;
        if (this.mark(d)) cx.notify();
      } catch { /* no git, or the machine is away: the next look tries again */ }
      finally { d.heading = false; }
    });
  }

  // Works the marks out again. True when they are no longer the ones drawn.
  mark(d) {
    const began = Date.now();
    d.stale = false;
    d.diff = d.head === null ? NO_MARKS : diff.compare(d.head, d.text);
    d.cost = Date.now() - began;
    const now = JSON.stringify(d.diff), differs = now !== d.drawn;
    d.drawn = now;
    return differs;
  }

  // Soon, and once for a burst of typing: the longer the last time took, the later.
  remark(d, cx) {
    d.stale = true;
    if (d.marking || d.head === null) return;
    d.marking = true;
    cx.timer.after(Math.max(MARK_AFTER, d.cost * 10), cx => {
      d.marking = false;
      if (d.stale && this.docs.includes(d) && this.mark(d)) cx.notify();
    });
  }

  // To the next change (`by` 1) or the one before (-1), from the cursor and going round, or
  // to `mark`. Its lines are selected, which is what shows them: the keyboard goes to the text.
  //
  // The editor scrolls only as far as the first line selected needs, which coming from above
  // is the pane's last row: the change itself would stay out of sight. And of two moves made
  // at once it follows the last only. So the cursor goes there in three moves, a frame or
  // two apart: under the change, above it, then the change. Whichever side it comes from,
  // the change's first lines end up in sight, with a few of the lines around them.
  change(by, mark, cx) {
    const d = this.doc();
    if (!d?.state || d.preview) return;
    if (d.stale) this.mark(d);
    const m = mark ?? diff.next(d.diff.marks, edit.position(d.text, d.state.selected_range().start).line - 1, by);
    if (!m) return;
    const text = d.text, lines = d.diff.lines;
    const at = line => { const o = diff.range(text, { line: Math.max(0, Math.min(lines - 1, line)), count: 0 }).start; return { start: o, end: o }; };
    this.travel(d, [at(m.line + m.count + AROUND), at(m.line - AROUND), diff.range(text, m)], cx);
  }

  // The cursor goes through `moves` (selections of the text as it is now), a frame or two
  // apart, and the keyboard goes to the text: see change().
  travel(d, moves, cx) {
    const text = d.text;
    const turn = this.turn = (this.turn ?? 0) + 1;
    const move = (i, cx) => {
      // Not when another jump began meanwhile, or the text is no longer what was measured.
      if (turn !== this.turn || this.doc() !== d || d.text !== text) return;
      d.state.set_selected_range(moves[i]);
      if (i + 1 < moves.length) cx.timer.after(MOVE_AFTER, cx => move(i + 1, cx));
    };
    move(0, cx);
    d.state.focus();
  }

  // Shows what a search found: `select` is { line (from 1), start, end (in that line) }. Its
  // text is selected, which is what shows it, and brought into sight as a change is. The line
  // is counted in the editor's text: with unsaved typing above it, it is the wrong one.
  //
  // A file in preview goes back to its text: the rendered page can light the match, but can't
  // be scrolled to it, and the match may be anywhere in the file.
  reveal(d, select, cx) {
    const line = Math.floor(Number(select?.line)) - 1;
    if (!d?.state || !(line >= 0)) return;
    d.goal = { select, at: d.goal?.select === select ? d.goal.at : Date.now() };
    const text = d.text, whole = diff.range(text, { line, count: 1 });
    const within = n => Math.max(whole.start, Math.min(whole.end, whole.start + (Number(n) || 0)));
    const range = { start: within(select.start), end: within(select.end) };
    if (d.preview) { this.unpreview(d, range, cx); cx.notify(); return; }
    this.bring(d, range, cx);
  }

  // `range` of the text is selected and brought into sight, a few lines around it, and the
  // keyboard goes to the text: as a change is gone to (change()).
  bring(d, range, cx) {
    const text = d.text, end = text.length;
    const sel = { start: Math.min(range.start, end), end: Math.min(range.end, end) };
    const line = edit.position(text, sel.start).line - 1;
    const at = n => { const o = diff.range(text, { line: Math.max(0, n), count: 0 }).start; return { start: o, end: o }; };
    this.travel(d, [at(line + AROUND), at(line - AROUND), sel], cx);
  }

  save(d, cx) {
    this.finishCsv(d, cx);
    if (!d?.state || d.readonly || d.saving || !d.dirty) return;
    const text = d.state.value();
    d.saving = true;
    cx.spawn(async cx => {
      try {
        if (d.on) await remote.write(d.path, d.on, text, d.base); else await writeTextFile(d.path, text, d.base);
        d.base = text;
        d.dirty = d.state.value() !== text;
        d.notice = null; d.disk = null;
        this.measure(d, cx);
        this.store();
      } catch (e) {
        // Refused: the file is not what was read. See what it is now, and ask.
        const disk = await readTextFile(d.path, { on: d.on }).catch(() => undefined);
        if (disk === null) { d.base = null; d.notice = "gone"; }
        else if (typeof disk === "string" && disk !== d.base) { d.notice = "changed"; d.disk = disk; }
        else notify({ title: `Couldn't save “${d.name}”`, body: String(e?.message ?? e), level: "error" });
      } finally {
        d.saving = false;
        if (!d.dirty && this.closing?.files.includes(d)) this.advanceClose();
        cx.notify();
      }
    });
  }

  // Clean tabs close together. Ask about each remaining file before closing it.
  closeFiles(files, preferred, bulk) {
    if (!files.length) return;
    const active = this.doc();
    this.closing = { files, bulk, back: files.includes(active) ? preferred : active };
    this.advanceClose();
  }

  advanceClose(discard = null) {
    const closing = this.closing;
    const drop = new Set(closing.files.filter(d => !d.saving && (!d.dirty || d === discard)));
    const active = this.doc();
    if (drop.has(active)) {
      const at = this.docs.indexOf(active);
      const next = closing.back ?? this.docs.slice(at + 1).find(d => !drop.has(d))
        ?? this.docs.slice(0, at).reverse().find(d => !drop.has(d));
      this.active = next?.id ?? null;
    }
    this.docs = this.docs.filter(d => !drop.has(d));
    this.labels = null;
    closing.files = closing.files.filter(d => !drop.has(d));
    for (const d of drop) this.releaseDoc(d);
    if (closing.files.length) this.active = closing.files[0].id;
    else this.closing = null;
    if (this.doc() !== active) {
      this.found(); this.focus();
      const next = this.doc();
      if (next) next.needsLook = true;
    }
    this.store();
  }

  releaseDoc(d) {
    d.state?.release();
    d.csvScroll?.release();
    previews.discard(d.media?.dir);
  }

  cancelClose() {
    this.closing = null;
    this.focus();
  }

  closeTargets(action, d) {
    if (action === "close") return d ? [d] : [];
    if (action === "close-all") return this.docs.filter(o => !o.pinned);
    if (action === "close-others") return this.docs.filter(o => !o.pinned && o !== d);
    if (action === "close-right") return this.docs.slice(this.docs.indexOf(d) + 1).filter(o => !o.pinned);
    return [];
  }

  tabAction(action, d, cx) {
    if (!d) return;
    if (action === "toggle-pin") {
      d.temporary = false;
      d.pinned = !d.pinned;
      this.docs.splice(this.docs.indexOf(d), 1);
      const at = this.docs.findIndex(o => !o.pinned);
      this.docs.splice(at < 0 ? this.docs.length : at, 0, d);
      if (d.pinned && this.closing?.bulk && this.closing.files.includes(d)) {
        this.closing.files = this.closing.files.filter(o => o !== d);
        this.advanceClose();
        return;
      }
      this.store();
      return;
    }
    this.finishCsv(this.doc(), cx);
    this.closeFiles(this.closeTargets(action, d), action === "close-others" || action === "close-right" ? d : null, action !== "close");
  }

  // Back from the preview to the text, at `range` when there is one: selected and in sight. The
  // editor is not drawn yet, so that waits a moment (it also has to be drawn to scroll).
  unpreview(d, range, cx) {
    if (!d?.preview) return;
    this.finishCsv(d, cx);
    d.preview = false; d.place = null;
    this.store();
    this.focus();
    if (range) cx.timer.after(REFOCUS_SOON, cx => { if (this.doc() === d && !d.preview && d.state) this.bring(d, range, cx); });
  }

  // Where finding goes on from: the text's selection, or in the preview the place there (the
  // reader's last selection, or the match the find bar is at). The preview doesn't move the
  // text's selection: going back to the text goes to that place (command("preview")).
  cursor(d) {
    return d.preview && d.place ? d.place : d.state.selected_range();
  }

  // The current match `m` becomes where the reader is.
  at(d, m) {
    if (d.preview) d.place = { start: m.start, end: m.end };
    else d.state.set_selected_range(m);
  }

  // Finds the query again in the file shown. `reveal`: go to the first match from the cursor on.
  search(reveal) {
    const f = this.find, d = this.doc();
    const r = d?.state ? edit.find(d.text, this.query.value(), f) : { matches: [] };
    f.matches = r.matches; f.error = r.error ?? null;
    const sel = d?.state ? this.cursor(d) : { start: 0, end: 0 };
    f.at = f.matches.findIndex(m => same(m, sel));
    if (reveal && f.matches.length && d) {
      const from = f.at >= 0 ? f.at : f.matches.findIndex(m => m.start >= sel.start);
      f.at = from < 0 ? 0 : from;
      this.at(d, f.matches[f.at]);
    }
  }

  // Another file is shown: the find bar's matches are of it.
  found() {
    if (this.find.open) this.search(false);
  }

  // To the next match (`by` 1) or the one before (-1), from the cursor, going round. In the
  // preview the match is lit, and the page stays where it is: it can't be scrolled to it.
  step(by) {
    const f = this.find, d = this.doc(), n = f.matches.length;
    if (!d?.state || !n) return;
    const sel = this.cursor(d);
    let at = f.matches.findIndex(m => same(m, sel));
    if (at >= 0) at = (at + by + n) % n;
    else if (by > 0) { at = f.matches.findIndex(m => m.start >= sel.start); if (at < 0) at = 0; }
    else { at = n - 1; while (at > 0 && f.matches[at].end > sel.start) at--; if (f.matches[at].end > sel.start) at = n - 1; }
    f.at = at;
    this.at(d, f.matches[at]);
  }

  // The keyboard goes to the text, with the current match selected: there it shows. From the
  // preview too, which can't be scrolled to it.
  goTo(cx) {
    const f = this.find, d = this.doc();
    if (!d?.state) return;
    const m = f.at >= 0 ? f.matches[f.at] : null;
    if (d.preview) return this.unpreview(d, m, cx);
    if (m) d.state.set_selected_range(m);
    d.state.focus();
  }

  // Replaces the match selected and goes to the next; with none selected, only goes to one.
  replaceOne() {
    const f = this.find, d = this.editable();
    if (!d || !f.matches.length) return;
    const sel = d.state.selected_range(), m = f.matches.find(m => same(m, sel));
    if (!m) return this.step(1);
    const insert = edit.replacement(d.text.slice(m.start, m.end), this.query.value(), f, this.to.value());
    const at = m.start + insert.length;
    this.apply(d, { range: m, insert, select: { start: at, end: at } });
    this.search(false);
    this.step(1);
  }

  replaceAll() {
    const d = this.editable();
    if (!d) return;
    const r = edit.replaceAll(d.text, this.query.value(), this.find, this.to.value());
    if (!r.count) return;
    const at = Math.min(d.state.selected_range().start, r.text.length);
    this.apply(d, { range: { start: 0, end: d.text.length }, insert: r.text, select: { start: at, end: at } });
    this.search(false);
    notify({ title: `Replaced ${r.count} ${r.count === 1 ? "match" : "matches"}`, body: `in ${d.name}` });
  }

  openFind(replacing) {
    const f = this.find, d = this.doc();
    f.open = true;
    if (replacing && !d?.preview) f.replacing = true;
    // What is selected, on one line, is what is looked for: in the preview, what its selection says.
    const sel = d?.state && !d.preview ? d.state.selected_range() : null;
    const picked = d?.preview ? d.picked ?? "" : sel && sel.end > sel.start ? d.text.slice(sel.start, sel.end) : "";
    if (picked && !picked.includes("\n")) this.query.set_value(picked);
    this.query.set_selected_range({ start: 0, end: this.query.value().length });
    this.query.focus();
    this.search(false);
  }

  closeFind() {
    this.find.open = false;
    this.find.replacing = false;
    this.focus();
  }

  revealInFiles(d) {
    if (!d || focused()?.tab !== this.tab) return;
    const find = (node) => {
      if (node?.content?.mod === "file-explorer") return [node];
      for (const child of node?.children ?? []) {
        const path = find(child);
        if (path) return [node, ...path];
      }
    };
    const path = find(layout());
    if (!path) return notify({ title: "This layout has no File Explorer panel" });
    setShared("file-explorer.reveal", { tab: this.tab, path: d.path, on: d.on, at: Date.now() });
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (node.type === "stack") run("layout.select", { stack: node.id, child: path[i + 1].id });
      if (node.hidden) run("layout.show", { id: node.id });
    }
  }

  // A key command (keys.json), or a button here.
  command(name, cx) {
    const d = this.doc();
    if (name === "focus") return this.focus();
    if (name === "reveal") return this.revealInFiles(d);
    if (name === "save") return this.save(d, cx);
    if ((name === "find" || name === "replace") && d?.state) {
      if (d.preview && !d.markdown) this.unpreview(d, null, cx);
      return this.openFind(name === "replace");
    }
    if (name === "open-browser" && d?.kind === "html") {
      const { path, on } = d;
      return cx.spawn(async cx => {
        try { cx.open_url(await previews.openBrowser(path, on)); }
        catch (e) { notify({ title: "Couldn't open the HTML file", body: String(e.message ?? e), level: "error" }); }
      });
    }
    if (name === "open-link" && d?.state && !d.preview) {
      const url = edit.urlAt(d.text, d.state.selected_range());
      if (url) openWeb(url, cx);
      else notify({ title: "No web link at the cursor", level: "info" });
      return;
    }
    if (name === "refresh-preview" && d) return this.refreshPreview(d, cx, true);
    if (name === "page-next" || name === "page-prev") return this.previewPage(d, name === "page-next" ? 1 : -1, cx);
    if (name === "find-next") return this.step(1);
    if (name === "find-prev") return this.step(-1);
    if (name === "escape") {
      if (d?.csvEdit) this.finishCsv(d, cx, true);
      else if (d && this.closing?.files[0] === d) this.cancelClose();
      else if (this.find.open) this.closeFind();
      return;
    }
    if (name === "toggle-pin" || Object.hasOwn(TAB_ACTIONS, name)) return this.tabAction(name, d, cx);
    if (name === "next-change") return this.change(1, null, cx);
    if (name === "prev-change") return this.change(-1, null, cx);
    if (name === "search-project") {
      // What is selected, on one line, is what is looked for: as in the find bar.
      const sel = d?.state && !d.preview ? d.state.selected_range() : null;
      const picked = sel && sel.end > sel.start ? d.text.slice(sel.start, sel.end) : "";
      setShared(ASK, { ...(picked && !picked.includes("\n") ? { query: picked } : {}), at: Date.now() });
      return void run(`${SEARCH}.toggle`);
    }
    if (name === "preview") {
      if (!d?.kind || !d.state) return;
      // Back to the text where the reader was in the page: what they selected last there.
      if (d.preview) return this.unpreview(d, d.place, cx);
      d.preview = true; d.place = null; d.picked = "";
      this.find.replacing = false;
      if (!d.markdown) this.find.open = false;
      this.refreshPreview(d, cx, d.kind === "html");
      this.store();
      return this.focus();
    }
    if (name === "wrap") {
      if (!d?.state) return;
      d.wrap = !d.wrap;
      d.state.set_soft_wrap(d.wrap);
      this.store();
      return this.focus();
    }
    // The rest changes the text: not while a find field has the keyboard.
    const e = this.editable();
    if (!e || this.find.focused) return;
    const text = e.text, sel = e.state.selected_range();
    const r = name === "bold" ? edit.wrap(text, sel, "**") : name === "italic" ? edit.wrap(text, sel, "_")
      : name === "code" ? edit.wrap(text, sel, "`") : name === "strike" ? edit.wrap(text, sel, "~~")
      : name === "link" ? edit.link(text, sel)
      : name === "bullets" ? edit.list(text, sel, "bullet") : name === "numbers" ? edit.list(text, sel, "number") : name === "tasks" ? edit.list(text, sel, "task")
      : name === "comment" ? edit.comment(text, sel, edit.commentOf(e.name))
      : name === "line-up" ? edit.move(text, sel, -1) : name === "line-down" ? edit.move(text, sel, 1)
      : name === "duplicate" ? edit.duplicate(text, sel)
      : name === "next-same" ? edit.nextSame(text, sel) : null;
    this.apply(e, r);
  }

  // What the Files panel left in shared state, for this tab's editor.
  requests(cx) {
    if (shared(TAB_ACTION)?.editor === this.editor) {
      cx.spawn(async cx => {
        await null;
        const action = shared(TAB_ACTION);
        if (action?.editor !== this.editor) return;
        setShared(TAB_ACTION, null);
        this.tabAction(action.name, this.docs.find(d => d.n === action.tab), cx);
        cx.notify();
      });
    }
    const o = shared(OPEN);
    if (o && o.tab === this.tab && o.at !== this.seen.open && typeof o.path === "string") {
      this.seen.open = o.at;
      // Begun in the draw: it waits one step, or what it starts (a timer, a draw) is refused.
      cx.spawn(async cx => {
        await null;
        if (shared(OPEN)?.at === o.at) setShared(OPEN, null);
        if (Date.now() - o.at < FRESH) this.load({ path: o.path, on: o.on ?? null, select: o.select ?? null, temporary: o.temporary === true }, cx);
        cx.notify();
      });
    }
    const m = shared(MOVED);
    if (m && m.at > this.seen.moved && typeof m.from === "string" && typeof m.to === "string") {
      this.seen.moved = m.at;
      let any = false;
      for (const d of this.docs) {
        if ((d.on ?? null) !== (m.on ?? null) || !(d.path === m.from || d.path.startsWith(m.from + "/"))) continue;
        const was = d.id;
        this.labels = null;
        d.path = m.to + d.path.slice(m.from.length); d.name = base(d.path); d.id = idOf(d.path, d.on);
        const kind = previews.format(d.path);
        if (previews.binary(kind) === previews.binary(d.kind)) {
          if (d.csvEdit && kind !== d.kind) {
            const editing = d.csvEdit;
            cx.spawn(async cx => {
              await null;
              if (this.docs.includes(d) && d.csvEdit === editing) this.finishCsv(d, cx);
              cx.notify();
            });
          }
          d.kind = kind; d.markdown = kind === "markdown";
          if (!kind) d.preview = false;
        }
        d.needsLook = true;
        if (this.active === was) this.active = d.id;
        if (d.notice === "gone") d.notice = null;
        // Under its new name git may have another file, or none.
        d.head = d.oid = null; d.headAt = 0; this.mark(d);
        any = true;
      }
      if (any) cx.spawn(async () => this.store());
    }
  }

  // Leaves the file shown in shared state, where the Files panel reads it. Only when it is
  // another one than the last told: setting shared state draws every mod again, this one too.
  tell(cx) {
    const now = this.doc()?.id ?? "";
    if (!this.tab || now === this.told) return;
    this.told = now;
    cx.spawn(async () => { const d = this.doc(); this.told = d?.id ?? ""; this.say(d); await null; this.name(d); });
  }

  // The pane is named after the file it shows (its header says so), and TITLE with none: a mod
  // pane's own title is its folder's name. A name someone gave it is left alone: one that is
  // none of TITLE, the last this copy gave and an open file's. Herdr keeps the name with the tab,
  // so after a restart it is one of those.
  name(d) {
    const me = panes().find(p => p.mod === MOD && p.tab === this.tab);
    if (!me) return;
    const want = d?.name ?? TITLE, has = me.name ?? "";
    const ours = !has || has === TITLE || has === this.named || this.docs.some(o => o.name === has);
    if (!ours) return;
    this.named = want;
    if (has !== want) run("pane.rename", { pane: me.pane, name: want });
  }

  say(d) {
    const all = { ...shared(SHOWN) };
    if (d) all[this.tab] = { path: d.path, on: d.on }; else delete all[this.tab];
    setShared(SHOWN, all);
  }

  // Shows the open file `o`: a tab of the strip clicked, or a mouse's back or forward button.
  show(o, cx) {
    if (this.doc() !== o) this.finishCsv(this.doc(), cx);
    this.active = o.id;
    this.found();
    this.focus(); this.look(o, cx); this.head(o, cx); this.store();
  }

  // The tab before (`by` -1) or after (1) the one shown, not going round.
  cycle(by, cx) {
    const at = this.docs.findIndex(d => d.id === this.active), o = this.docs[at + by];
    if (at >= 0 && o) this.show(o, cx);
  }

  openTabMenu(d) {
    const enabled = Object.keys(TAB_ACTIONS).filter(action => this.closeTargets(action, d).length > 0);
    openOverlay({ mod: MOD, kind: "popup", width: 184, height: 154,
      props: { tabMenu: { editor: this.editor, tab: d.n, pinned: d.pinned, enabled } } });
  }

  renderTabMenu() {
    const t = theme();
    const { editor, tab, pinned, enabled } = this.menu;
    const items = Object.entries(TAB_ACTIONS);
    items.splice(1, 0, ["toggle-pin", pinned ? "Unpin" : "Pin"]);
    const available = name => name === "toggle-pin" || enabled.includes(name);
    const choose = name => {
      if (!available(name)) return;
      closeOverlay(props().overlay);
      setShared(TAB_ACTION, { editor, tab, name });
    };
    return v_flex().id("fe-tab-menu").w_full().p(5).bg(t.popover).text_size(12.5).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") choose(items[this.menuAt][0]);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "up" || e.key === "down") {
          const by = e.key === "up" ? -1 : 1;
          do { this.menuAt = (this.menuAt + by + items.length) % items.length; }
          while (!available(items[this.menuAt][0]));
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .children(items.map(([name, label], i) => h_flex().id(`fe-menu-${name}`).h(28).px(9).items_center().rounded(5)
        .text_color(available(name) ? t.foreground : t.dim)
        .when(i === this.menuAt, el => el.bg(t.selected))
        .when(available(name), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => choose(name)))
        .child(label)));
  }

  button(t, id, label, tip, action, o = {}) {
    return h_flex().id(id).h(24).min_w(24).px(7).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(o.on ? t.foreground : t.muted)
      .when(Boolean(o.on), el => el.bg(t.selected))
      .when(Boolean(o.bold), el => el.font_semibold())
      .when(Boolean(o.italic), el => el.italic())
      .when(Boolean(o.off), el => el.opacity(0.4))
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { if (!o.off) action(cx); cx.notify(); })
      .child(label);
  }

  strip(t, d) {
    const labels = this.labels ??= edit.tabLabels(this.docs);
    return h_flex().id("fe-strip").h(36).flex_none().pl(6).pr(8).gap(2).items_center().border_b(1).border_color(t.border).bg(t.background)
      // On the click, not the press: the press gives the keyboard to the pane itself.
      .on_click(() => this.focus())
      .child(h_flex().id("fe-tabs").flex_1().min_w(0).h_full().gap(2).items_center().overflow_x_scroll()
        .children(this.docs.map(o => {
          const on = o.id === this.active;
          const dirty = o.dirty || o.csvEdit?.changed;
          return h_flex().id(`fe-tab-${o.n}`).h(26).flex_none().max_w(220).pl(9).pr(4).gap(6).items_center().rounded(7).cursor_pointer()
            .text_size(12.5).text_color(on ? t.foreground : t.muted)
            .when(on, el => el.bg(t.selected))
            .when(!on, el => el.hover(s => s.bg(t.hover)))
            .tooltip(`${o.pinned ? "Pinned · " : ""}${o.on ? `${o.on}: ${o.path}` : o.path}`)
            .on_click((e, cx) => { if (e.click_count === 2) o.temporary = false; this.show(o, cx); cx.notify(); })
            .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openTabMenu(o); })
            .when(o.pinned, el => el.child(svg("mods/workspace-chrome/pin.svg").size(12).flex_none().text_color(t.accent)))
            // Herdr bundles Geist Mono's italic face. Its default UI font only has an upright face.
            .child(div().min_w(0).truncate().when(o.temporary, el => el.font_family("Geist Mono").italic()).child(labels.get(o.id) ?? o.name))
            .child(h_flex().id(`fe-shut-${o.n}`).size(18).flex_none().items_center().justify_center().rounded(5)
              .text_size(dirty ? 9 : 13).text_color(dirty ? t.foreground : t.dim)
              .hover(s => s.bg(t.raised).text_color(t.foreground))
              .tooltip(hint(dirty ? "Unsaved · close" : "Close", "close"))
              .on_click((_e, cx) => { cx.stop_propagation(); this.tabAction("close", o, cx); cx.notify(); })
              .child(dirty ? "●" : "×"));
        })))
      .when(Boolean(d?.state), el => el
        .when(!d.preview, el => el.child(this.button(t, "fe-wrap", "Wrap", hint(d.wrap ? "Long lines wrap: scroll them sideways instead" : "Long lines scroll sideways: wrap them instead", "wrap"), cx => this.command("wrap", cx), { on: d.wrap })))
        .when(Boolean(d.kind), el => el.child(this.button(t, "fe-preview", d.preview ? "Edit" : "Preview", hint(d.preview ? "Back to the text" : "Show it rendered", "preview"), cx => this.command("preview", cx), { on: d.preview })))
        .when(d.diff.marks.length > 0 && !d.preview, el => el.child(this.button(t, "fe-changes", `±${d.diff.marks.length}`,
          hint(`${d.diff.marks.length === 1 ? "1 change" : `${d.diff.marks.length} changes`} since the last commit: go to the next`, "next-change"), cx => this.command("next-change", cx))))
        .child(this.button(t, "fe-find", "Find", hint("Find in this file", "find"), cx => this.command("find", cx), { on: this.find.open }))
        .when(!d.readonly, el => {
          const dirty = d.dirty || d.csvEdit?.changed;
          return el.child(this.button(t, "fe-save", d.saving ? "Saving…" : "Save", hint(dirty ? "Save" : "Nothing to save", "save"), cx => this.command("save", cx), { off: !dirty }));
        }))
      .when(d?.kind === "html", el => el.child(this.button(t, "fe-browser", "Open in Browser",
        "Open the saved HTML file and its project assets in your browser", cx => this.command("open-browser", cx))))
      .when(d?.kind === "image" && Boolean(d?.media) && !d?.mediaError, el => el.child(this.button(t, "fe-reload-image", "Reload",
        "Reload this image", cx => this.refreshPreview(d, cx, true), { off: Boolean(d.previewJob) })));
  }

  // Markdown's own row: what the shortcuts do, as buttons.
  tools(t) {
    const b = (name, label, tip, o) => this.button(t, `fe-md-${name}`, label, hint(tip, name), cx => { this.command(name, cx); this.focus(); }, o);
    return h_flex().id("fe-tools").h(32).flex_none().px(6).gap(1).items_center().border_b(1).border_color(t.border).overflow_hidden()
      .child(b("bold", "B", "Bold", { bold: true }))
      .child(b("italic", "I", "Italic", { italic: true }))
      .child(b("strike", "S", "Strikethrough"))
      .child(b("code", "</>", "Code"))
      .child(b("link", "Link", "Link"))
      .child(div().w(1).h(14).mx(5).flex_none().bg(t.border))
      .child(b("bullets", "• List", "Bulleted list"))
      .child(b("numbers", "1. List", "Numbered list"))
      .child(b("tasks", "☐ Tasks", "Task list: again ticks them"));
  }

  finder(t, d) {
    const f = this.find, n = f.matches.length, has = Boolean(this.query.value());
    const count = f.error ? "Not a pattern" : !has ? "" : !n ? "No results" : f.at >= 0 ? `${f.at + 1} of ${n}` : `${n} found`;
    const field = (state, name) => Input.new(state).h(26).flex_1().min_w(60).px(8).rounded(6).border_1()
      .border_color(name === "query" && (f.error || (has && !n)) ? t.blocked : f.focused === name ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
    const can = !d.readonly && !d.preview;
    // Where the match is: the text shows a selection only while it has the keyboard, and here
    // the field has it. So the bar says the line, and shows the match in it.
    const m = f.at >= 0 ? f.matches[f.at] : null;
    const at = m ? edit.position(d.text, m.start) : null;
    const lineEnd = m ? (d.text.indexOf("\n", m.end) < 0 ? d.text.length : d.text.indexOf("\n", m.end)) : 0;
    const part = m ? {
      before: d.text.slice(Math.max(m.start - at.column + 1, m.start - 32), m.start).trimStart(),
      hit: d.text.slice(m.start, Math.min(m.end, m.start + 80)).split("\n")[0],
      after: d.text.slice(m.end, Math.max(m.end, Math.min(lineEnd, m.end + 80))),
    } : null;
    return v_flex().id("fe-find-bar").flex_none().px(8).py(6).gap(6).border_b(1).border_color(t.border).bg(t.surface)
      .child(h_flex().gap(4).items_center()
        .child(this.button(t, "fe-find-more", f.replacing ? "▾" : "▸", hint("Replace", "replace"), () => { f.replacing = !f.replacing; }, { off: !can }))
        .child(field(this.query, "query"))
        .child(div().w(74).flex_none().text_right().text_size(11.5).text_color(f.error || (has && !n) ? t.blocked : t.dim).child(count))
        .child(this.button(t, "fe-find-cs", "Aa", "Match case", () => { f.cs = !f.cs; this.search(true); }, { on: f.cs }))
        .child(this.button(t, "fe-find-re", ".*", "Regular expression", () => { f.regex = !f.regex; this.search(true); }, { on: f.regex }))
        .child(this.button(t, "fe-find-prev", "↑", hint("Previous match", "find-prev"), () => this.step(-1), { off: !n }))
        .child(this.button(t, "fe-find-next", "↓", hint("Next match", "find-next"), () => this.step(1), { off: !n }))
        .child(this.button(t, "fe-find-shut", "×", hint("Close", "escape"), () => this.closeFind())))
      .when(Boolean(part), el => el.child(h_flex().id("fe-find-line").ml(26).pl(4).pr(4).h(22).gap(10).items_center().rounded(5).cursor_pointer().text_size(11.5)
        .hover(s => s.bg(t.hover))
        .tooltip(d.preview ? "Go to this line in the text, with the keyboard there (⌘↩)" : "Go to this line, with the keyboard in the text (⌘↩)")
        .on_click((_e, cx) => { this.goTo(cx); cx.notify(); })
        .child(div().flex_none().text_color(t.accent).child(`Go to line ${at.line}`))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_color(t.muted)
          .child(div().flex_none().child(part.before))
          .child(div().flex_none().px(1).rounded(3).bg(t.selection).text_color(t.foreground).child(part.hit))
          .child(div().flex_1().min_w(0).truncate().child(part.after)))))
      .when(f.replacing && can, el => el.child(h_flex().gap(4).items_center().pl(28)
        .child(field(this.to, "to"))
        .child(this.button(t, "fe-find-one", "Replace", "Replace this match, and go to the next (↩)", () => this.replaceOne(), { off: !n }))
        .child(this.button(t, "fe-find-all", "Replace all", "Replace every match", () => this.replaceAll(), { off: !n }))));
  }

  // The strip beside the text: the file from top to bottom, with a mark where its lines differ
  // from the last commit. It is a map and not a margin: Herdr's editor gives a mod nothing to
  // draw beside a line, and doesn't say how far it is scrolled. So the strip is as tall as the
  // file's lines would be, and no taller than the pane: a short file's marks are level with
  // their lines (until a long line wraps above them), a long file's show where to scroll to.
  // A click goes to the lines.
  ruler(t, d) {
    const lines = Math.max(1, d.diff.lines), color = { added: t.ansi2, changed: t.ansi4, deleted: t.ansi1 };
    return div().w(RULER).flex_none().border_l(1).border_color(t.border)
      .child(div().id(`fe-ruler-${d.n}`).relative().w_full().h(lines * rowHeight(settings().zoom || 1, textSize())).max_h("100%").overflow_hidden()
        .children(d.diff.marks.map((m, i) => {
          // What reaches the last line hangs from the bottom, so its least height stays inside.
          const last = m.line + Math.max(1, m.count) >= lines;
          return div().id(`fe-mark-${d.n}-${i}`).absolute().left(0).w_full().min_h(MARK).cursor_pointer()
            .when(last, el => el.bottom(0))
            .when(!last, el => el.top(`${(m.line / lines) * 100}%`))
            .h(`${(m.count / lines) * 100}%`)
            .tooltip(diff.say(m))
            .on_click((_e, cx) => { this.change(0, m, cx); cx.notify(); })
            .child(div().ml(2).w(4).h_full().min_h(MARK).rounded(1).bg(color[m.kind]));
        })));
  }

  // The rendered Markdown. HTML in it is shown as text. What the reader selects is kept (`place`,
  // in the text), for going back to the text there. While the find bar has a query its matches
  // are lit, the one it is at in the theme's yellow: no more than LIT_MOST of them, and found
  // by search(), never here.
  page(t, d) {
    const links = d.markdownSource === d.text ? d.markdownLinks : null;
    let view = TextView.markdown(`fe-md-${d.n}`, links?.text ?? d.text).raw_html(false).selectable(true)
      .on_selection_change(s => {
        if (!this.docs.includes(d)) return;
        d.place = s?.range ? { start: links?.source(s.range.start) ?? s.range.start, end: links?.source(s.range.end) ?? s.range.end } : null;
        d.picked = s?.text ?? "";
      });
    const f = this.find;
    if (!f.open || f.error || !this.query.value()) return view;
    const n = Math.min(f.matches.length, LIT_MOST);
    const light = (m, color) => {
      const start = links?.start(m.start) ?? m.start, end = links?.end(m.end) ?? m.end;
      if (end > start) view = view.highlight_range(start, end, color);
    };
    for (let i = 0; i < n; i++) if (i !== f.at) light(f.matches[i], t.selection);
    const m = f.matches[f.at];
    if (m) light(m, tint(t.ansi3, "66"));
    return view;
  }

  pager(t, d, label, before, after) {
    return h_flex().h(32).flex_none().gap(8).items_center().justify_center()
      .border_b(1).border_color(t.border).bg(t.surface).text_size(12).text_color(t.muted)
      .child(this.button(t, "fe-prev-page", "‹", "Previous page", cx => this.previewPage(d, -1, cx), { off: !before }))
      .child(label)
      .child(this.button(t, "fe-next-page", "›", "Next page", cx => this.previewPage(d, 1, cx), { off: !after }));
  }

  csvTable(t, d, empty) {
    if (d.readonly) return empty(d.readonly);
    const result = d.csv;
    if (!result?.rowCount) return empty("This CSV file is empty");
    const firstCol = result.columnPage * previews.CSV_COLS;
    const cols = Math.min(result.columns - firstCol, previews.CSV_COLS);
    const id = `fe-csv-${d.n}-${result.page}-${result.columnPage}`, first = result.page * previews.CSV_ROWS;
    const widths = Array.from({ length: cols }, (_, i) => {
      const width = d.csvWidths?.[firstCol + i];
      return Number.isFinite(width) ? csvWidth(width) : CSV_WIDTH;
    });
    const editing = d.csvEdit;
    const sizes = editing ? result.rows.map((_, i) => i === editing.rowIndex ? CSV_EDIT_ROW : CSV_ROW) : null;
    const cell = width => div().w(width).h_full().flex_none().flex().items_center().px(8).border_r(1).border_color(t.border);
    const label = (value, color) => div().min_w(0).truncate().text_color(color).child(value);
    const gutter = value => cell(CSV_GUTTER).child(label(value, t.dim));
    const row = (record, index) => h_flex().h(editing?.rowIndex === index ? CSV_EDIT_ROW : CSV_ROW)
      .items_center().border_b(1).border_color(t.border).bg(index % 2 ? t.surface : t.background)
      .child(gutter(String(first + index + 1)))
      .children(widths.map((width, i) => {
        const value = record.cells[i];
        if (editing?.rowIndex === index && editing.column === firstCol + i) {
          return cell(width).px(3).child(Textarea.new(editing.state).w_full().h(CSV_EDIT_ROW - 8).p(4).rounded(4)
            .bg(t.background).border(1).border_color(t.accent).text_size(12));
        }
        return cell(width).child(label(value?.label ?? "", value?.link ? t.accent : t.foreground));
      }));
    const header = h_flex().h(CSV_ROW).flex_none().items_center().border_b(1).border_color(t.border).bg(t.raised)
      .child(gutter("#")).children(widths.map((width, i) => {
        const col = firstCol + i;
        return cell(width).relative().child(label(String(col + 1), t.dim))
          .child(div().id(`fe-csv-grip-${col}`).absolute().right(0).top(0).bottom(0).w(8).cursor_col_resize()
            .when(this.csvDrag?.doc === d && this.csvDrag.col === col, el => el.bg(t.accent))
            .hover(s => s.bg(t.accent)).tooltip("Drag to resize column")
            .on_mouse_down("left", (e, cx) => {
              cx.stop_propagation();
              if (e.click_count === 2) {
                if (d.csvWidths) delete d.csvWidths[col];
                this.csvDrag = null;
                this.store();
              } else this.csvDrag = { doc: d, col, x: e.position.x, width };
              cx.notify();
            }));
      }));
    const hitCell = (e, cx) => {
      if (!e.local_position || (!linkModifier(e) && e.click_count !== 2)) return;
      const zoom = settings().zoom || 1;
      let x = e.local_position.x / zoom - CSV_GUTTER;
      if (x < 0) return;
      let y = e.local_position.y / zoom + d.csvScroll.offset().y;
      let index = 0;
      while (index < result.rows.length && y >= (sizes?.[index] ?? CSV_ROW)) {
        y -= sizes?.[index] ?? CSV_ROW;
        index++;
      }
      if (y < 0 || index >= result.rows.length) return;
      let col = 0;
      while (col < cols && x >= widths[col]) x -= widths[col++];
      if (col >= cols || (editing?.rowIndex === index && editing.column === firstCol + col)) return;
      if (linkModifier(e)) {
        const field = result.rows[index].cells[col];
        const url = field && edit.firstUrl(previews.csvValue(d.text.slice(field.start, field.end)));
        if (url) { cx.stop_propagation(); openWeb(url, cx); }
      } else {
        cx.stop_propagation();
        this.startCsv(d, index, firstCol + col, cx);
        cx.notify();
      }
    };
    return v_flex().id(`fe-csv-${d.n}`).flex_1().min_h(0)
      .on_window_mouse_move((e, cx) => {
        const drag = this.csvDrag;
        if (drag?.doc !== d) return;
        if (e.pressed_button !== "left") { this.csvDrag = null; this.store(); cx.notify(); return; }
        const width = csvWidth(Math.round(drag.width + (e.position.x - drag.x) / (settings().zoom || 1)));
        if (width === (d.csvWidths?.[drag.col] ?? CSV_WIDTH)) return;
        (d.csvWidths ??= {})[drag.col] = width;
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.csvDrag?.doc !== d) return;
        this.csvDrag = null;
        this.store();
        cx.notify();
      })
      .child(this.pager(t, d, `Rows ${first + 1}–${first + result.rows.length} of ${result.rowCount}`,
        first > 0, first + result.rows.length < result.rowCount))
      .when(result.columns > previews.CSV_COLS, el => el.child(h_flex().h(30).flex_none().gap(6).items_center().justify_center()
        .text_size(11).text_color(t.muted).border_b(1).border_color(t.border)
        .child(this.button(t, "fe-prev-col", "‹", "Previous columns", cx => this.csvColumns(d, -1, cx), { off: !firstCol }))
        .child(`Columns ${firstCol + 1}–${firstCol + cols} of ${result.columns}`)
        .child(this.button(t, "fe-next-col", "›", "Next columns", cx => this.csvColumns(d, 1, cx), { off: firstCol + cols >= result.columns }))))
      .when(result.clipped || result.unclosed, el => el.child(div().px(8).py(4).flex_none().text_size(11).text_color(t.muted)
        .child([result.clipped ? "Long cells shortened in the grid" : "", result.unclosed ? "Fix the unclosed quote in source to edit cells" : ""].filter(Boolean).join(" · "))))
      .child(div().id(`fe-csv-scroll-${d.n}`).flex_1().min_h(0).min_w(0).overflow_x_scrollbar()
        .child(v_flex().w(CSV_GUTTER + widths.reduce((sum, width) => sum + width, 0)).h_full().min_h(0)
          .child(header)
          .child(v_flex().id(`${id}-body`).relative().flex_1().min_h(0).on_mouse_down("left", hitCell)
            .child(v_virtual_list(id, result.rows.length, sizes ?? CSV_ROW,
              i => String(first + i),
              range => result.rows.slice(range.start, range.end).map((record, i) => row(record, i + range.start)))
              .track_scroll(d.csvScroll).flex_1().min_h(0))
            .child(Scrollbar.vertical(id).absolute().inset_0()))))
      .child(h_flex().h(29).flex_none().items_center().px(8).gap(6).border_t(1).border_color(t.border).text_size(11).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(editing ? "Editing cell · changes are saved with the file" : "Double-click a cell to edit · drag a column edge to resize"))
        .when(Boolean(editing), el => el
          .child(this.button(t, "fe-csv-cancel", "Cancel", "Discard typing in this cell", cx => this.finishCsv(d, cx, true)))
          .child(this.button(t, "fe-csv-apply", "Apply cell", "Apply to the unsaved CSV draft", cx => this.finishCsv(d, cx), { on: true }))));
  }

  previewContent(t, d, empty) {
    if (d.kind === "csv") return this.csvTable(t, d, empty);
    const media = d.media;
    const message = d.mediaError ?? "Loading preview…";
    if (!media || d.mediaError) return v_flex().flex_1().min_h(0)
      .child(empty(message))
      .when(!d.previewJob && Boolean(d.mediaError), el => el.child(h_flex().justify_center().pb(16)
        .child(this.button(t, "fe-retry", "Retry", "Try the preview again", cx => this.refreshPreview(d, cx, true)))));
    const shown = image(media.asset);
    const viewport = this.mediaSize ?? { width: 360, height: 360 };
    const width = media.displayWidth || media.width || 300, height = media.displayHeight || media.height || 150;
    const scale = Math.min((viewport.width - 24) / width, (viewport.height - 24) / height);
    const htmlWidth = Math.min(1080, Math.max(20, viewport.width - 26));
    const isHtml = d.kind === "html";
    const body = div().id("fe-media-frame").flex_1().min_h(0).min_w(0)
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        this.mediaSize = { width: size.width / zoom, height: size.height / zoom };
        cx.notify();
      })
      .when(isHtml, el => el.overflow_y_scrollbar().px(10).py(10)
        .child(shown.w(htmlWidth).h(htmlWidth * height / width)))
      .when(!isHtml, el => el.flex().items_center().justify_center().overflow_hidden()
        .child(shown.w(Math.max(1, width * scale)).h(Math.max(1, height * scale))));
    return v_flex().flex_1().min_h(0)
      .when(d.kind === "pdf", el => el.child(this.pager(t, d, `Page ${media.page} of ${media.pages}`,
        !d.previewJob && media.page > 1, !d.previewJob && media.page < media.pages)))
      .when(d.kind === "html", el => el.child(h_flex().h(32).flex_none().px(8).items_center()
        .border_b(1).border_color(t.border).bg(t.surface)
        .child(this.button(t, "fe-refresh", d.previewJob ? "Rendering…" : "Refresh", "Refresh this HTML snapshot",
          cx => this.refreshPreview(d, cx, true), { off: Boolean(d.previewJob) }))))
      .when(Boolean(d.sourceLinks?.length), el => el.child(h_flex().id(`fe-source-links-${d.n}`).h(30).flex_none().min_w(0).gap(8).px(8)
        .items_center().overflow_x_scroll().border_b(1).border_color(t.border).text_size(11)
        .child(div().flex_none().text_color(t.muted).child("Source links"))
        .children(d.sourceLinks.map((url, i) => div().id(`fe-source-link-${d.n}-${i}`).max_w(240).flex_none().truncate()
          .text_color(t.accent).cursor_pointer().tooltip(url)
          .on_click((_e, cx) => openWeb(d.kind === "html" ? url.replace(/&amp;/gi, "&") : url, cx)).child(url)))))
      .child(body);
  }

  statusBar(t, d) {
    const info = d.info, media = d.media, stats = d.stats;
    const items = [];
    if (info) items.push([previews.fileSize(info.size), `${info.size.toLocaleString()} bytes on disk`]);
    else if (d.infoError || d.error || d.mediaError || d.notice === "gone") items.push(["Size unavailable"]);
    if (stats) {
      items.push([`${stats.lines.toLocaleString()} ${stats.lines === 1 ? "line" : "lines"}`],
        [`${stats.chars.toLocaleString()} ${stats.chars === 1 ? "char" : "chars"}`]);
      if (stats.eol) items.push([stats.eol, "Line endings"]);
    }
    const dimensions = d.kind === "svg" ? stats?.dimensions : media;
    if (d.kind === "pdf" && media) items.push([`${media.pages.toLocaleString()} ${media.pages === 1 ? "page" : "pages"}`]);
    if ((d.kind === "image" || d.kind === "svg") && dimensions?.width && dimensions.height) {
      items.push([`${dimensions.width} × ${dimensions.height}${dimensions.viewBox ? " viewBox" : " px"}`]);
    }
    if (d.kind === "csv" && d.csv) items.push([`${d.csv.rowCount.toLocaleString()} rows × ${d.csv.columns.toLocaleString()} cols`]);
    if (d.dirty || d.csvEdit?.changed) items.push(["Unsaved"]);
    else if (d.readonly) items.push(["Read-only"]);
    if (d.on) items.push(["SSH", "Remote file"]);
    return h_flex().id("fe-status").h(24).flex_none().min_w(0).px(10).gap(12).items_center().overflow_x_scroll()
      .border_t(1).border_color(t.border).bg(t.surface).text_color(t.muted).text_size(11)
      .children(items.map(([label, description], i) => div().id(`fe-stat-${i}`).flex_none().whitespace_nowrap()
        .when(Boolean(description), el => el.tooltip(description)).child(label)));
  }

  // A line that asks about a disk change or a pending close.
  notice(t, d, closing = false) {
    const act = (id, label, action, primary) => h_flex().id(id).h(24).px(10).flex_none().items_center().rounded(6).cursor_pointer()
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(12).hover(s => s.opacity(0.88)).on_click((_e, cx) => { action(cx); cx.notify(); }).child(label);
    const row = (text, ...actions) => h_flex().id(closing ? "fe-close-notice" : "fe-notice").flex_none().min_h(38).px(12).py(6).gap(8).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(text)).children(actions);
    if (closing) {
      const cancel = act("fe-n-cancel", "Cancel", () => this.cancelClose());
      if (d.saving) return row(`Saving “${d.name}”…`, cancel);
      if (!d.dirty) return row(`Close “${d.name}”?`, cancel, act("fe-n-close", "Close", () => this.advanceClose(), true));
      const discard = act("fe-n-discard", "Discard", () => this.advanceClose(d));
      if (!d.state || d.readonly || d.notice === "changed") return row(`“${d.name}” has unsaved changes.`, cancel, discard);
      return row(`“${d.name}” has unsaved changes.`, cancel, discard, act("fe-n-save", "Save", cx => this.save(d, cx), true));
    }
    if (d.notice === "changed") return row("This file changed on disk while it was being edited here.",
      act("fe-n-theirs", "Load the file", cx => {
        this.take(d, d.disk, cx);
        if (!d.dirty && this.closing?.files.includes(d)) this.advanceClose();
      }),
      // What is on disk now is what a save may replace.
      act("fe-n-mine", "Keep my text", () => { d.base = d.disk; d.disk = null; d.notice = null; d.dirty = d.text !== d.base; this.store(); this.focus(); }, true));
    if (d.notice === "gone") return row("This file is no longer on disk: it was moved or deleted. Saving writes it again.",
      act("fe-n-ok", "OK", () => { d.notice = null; this.focus(); }));
    return null;
  }

  // The pane became the focused one (its header was clicked, `pane.focus`): Herdr gives a mod
  // pane no keyboard by that, so it is taken here. A moment later, and not from a find field,
  // which a click may just have given it.
  arrived(cx) {
    const me = panes().find(p => p.mod === MOD && p.tab === this.tab);
    const focused = Boolean(me?.focused);
    if (focused && !this.wasFocused) cx.timer.after(REFOCUS_SOON, () => { if (!this.find.focused) this.focus(); });
    this.wasFocused = focused;
  }

  // A key went down in the text and no binding took it: it is about to be typed. Over a
  // selection, a character that opens a pair wraps the selection instead (edit.js).
  typed(e, cx) {
    const m = e.modifiers ?? {}, ch = e.key_char;
    if (!ch || ch.length !== 1 || m.control || m.alt || m.platform || m.function) return;
    const d = this.editable();
    if (!d || this.find.focused) return;
    if (!this.apply(d, edit.surround(d.text, d.state.selected_range(), ch, d.markdown))) return;
    cx.stop_propagation();
    cx.notify();
  }

  // Herdr does the native hit test and places the caret, including on wrapped
  // lines. Read it after the mouse dispatch instead of guessing from pixels.
  sourceLink(d, e, cx) {
    const press = this.linkPress;
    this.linkPress = null;
    if (press?.doc !== d || !linkModifier(e) || Math.hypot(e.position.x - press.x, e.position.y - press.y) > 5) return;
    cx.spawn(async cx => {
      await null;
      if (this.doc() !== d || d.preview || !d.state) return;
      const selection = d.state.selected_range();
      if (selection.start !== selection.end) return; // a drag is not a link click
      const url = edit.urlAt(d.text, selection);
      if (url) openWeb(url, cx);
    });
  }

  render(cx) {
    if (this.menu) return this.renderTabMenu();
    fieldKeys.watch(MOD, cx);
    this.requests(cx);
    this.arrived(cx);
    this.tell(cx);
    const t = theme(), d = this.doc();
    if (this.csvDrag && (this.csvDrag.doc !== d || d.kind !== "csv" || !d.preview)) this.csvDrag = null;
    if (d?.needsLook) {
      d.needsLook = false;
      cx.spawn(async cx => { await null; this.look(d, cx); this.head(d, cx); });
    }
    const empty = text => v_flex().id("fe-empty").flex_1().min_h(0).items_center().justify_center().p(24).text_size(13).text_color(t.dim)
      .on_mouse_down("left", () => this.handle.focus()).child(text);
    return v_flex().id("file-editor").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      // A mouse's side buttons go through the strip's tabs.
      .on_mouse_down("back", (_e, cx) => { this.cycle(-1, cx); cx.notify(); })
      .on_mouse_down("forward", (_e, cx) => { this.cycle(1, cx); cx.notify(); })
      .child(this.strip(t, d))
      .when(Boolean(d?.state && d.markdown && !d.preview && !d.readonly), el => el.child(this.tools(t)))
      .when(Boolean(d?.state && this.find.open), el => el.child(this.finder(t, d)))
      .when(Boolean(d?.state && d.notice), el => el.child(this.notice(t, d)))
      .when(Boolean(d && this.closing?.files[0] === d), el => el.child(this.notice(t, d, true)))
      .when(Boolean(d?.state && d.readonly), el => el.child(div().flex_none().px(12).py(5).border_b(1).border_color(t.border).text_size(11.5).text_color(t.dim).child(d.readonly)))
      .child(!d ? empty("Click a file in the Files panel to open it here")
        : previews.binary(d.kind) || (d.preview && d.state && d.kind !== "markdown") ? this.previewContent(t, d, empty)
        : !d.state ? empty(d.error ?? "Loading…")
        : d.preview ? div().id(`fe-view-${d.n}`).flex_1().min_h(0).overflow_y_scrollbar().px(28).py(20)
            .on_mouse_down("left", () => this.handle.focus())
            .child(div().w_full().max_w(820).child(this.page(t, d)))
        : h_flex().flex_1().min_h(0).items_stretch()
            .child(v_flex().id(`fe-text-${d.n}`).flex_1().min_w(0).min_h(0).on_key_down((e, cx) => this.typed(e, cx))
              .on_mouse_down("left", e => {
                this.linkPress = linkModifier(e) && e.click_count === 1 ? { doc: d, x: e.position.x, y: e.position.y } : null;
              })
              .on_mouse_up("left", (e, cx) => this.sourceLink(d, e, cx))
              .child(Editor.new(d.state).font_family(settings().font_family).text_size(textSize()).flex_1().min_h(0)))
            .when(d.head !== null, el => el.child(this.ruler(t, d))))
      .when(Boolean(d), el => el.child(this.statusBar(t, d)));
  }
}
