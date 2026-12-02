import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, TextareaState } from "gpui-base";
import { appHome, checking, closeOverlay, pickFolder, props, readTextFile, settings, shared, setShared, theme, window, writeTextFile } from "herdr";
import * as apps from "./apps.js";
import { button, icon, input, row, toggle } from "./ui.js";

const FILE = "external-apps.json";
const DIR = "quick-actions.scriptDir", TIMEOUT = "quick-actions.timeoutMin";
const DEFAULT_DIR = "~/.config/herdr-app/data/quick-actions/scripts";
const sections = { apps: ["External Apps", "layers"], quick: ["Quick Actions", "terminal"] };
const osNames = { macos: "macOS", linux: "Linux", windows: "Windows" };
const message = err => String(err?.message ?? err);
const effectiveTimeout = () => Number(shared(TIMEOUT)) > 0 ? Number(shared(TIMEOUT)) : 30;

export default class PowerToolsSettings extends View {
  init(_p, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    this.section = p.section === "quick" ? "quick" : "apps";
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.platform = window()?.platform ?? "macos";
    this.timeout = InputState.new({ value: String(effectiveTimeout()) });
    this.timeoutBase = shared(TIMEOUT);
    this.timeout.on("submit", (_e, cx) => this.saveTimeout(cx));
    this.doc = apps.readApps(null);
    if (!checking()) this.load(cx);
  }

  load(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${appHome()}/${FILE}`);
        this.doc = apps.readApps(text);
        this.expected = text;
        this.form = null;
        this.error = "";
        this.reset = false;
      } catch (e) { this.doc = null; this.error = message(e); }
      this.busy = false;
      cx.notify();
    });
  }

  save(cx, next) {
    if (this.busy || !this.doc) return;
    const doc = { ...next };
    if (!doc.disabledApps?.length) delete doc.disabledApps;
    const text = JSON.stringify(doc, null, 2) + "\n";
    try { apps.readApps(text); }
    catch (e) { this.error = message(e); cx.notify(); return; }
    this.busy = true;
    cx.spawn(async cx => {
      try {
        await writeTextFile(`${appHome()}/${FILE}`, text, this.expected);
        this.doc = doc;
        this.expected = text;
        this.form = null;
        this.reset = false;
        this.error = "";
      } catch (e) {
        this.error = `Could not save ${FILE}. ${message(e)}. Reload to read the current file.`;
      }
      this.busy = false;
      cx.notify();
    });
    cx.notify();
  }

  edit(entry, cx) {
    const spec = entry?.launch?.[this.platform];
    const field = (value, placeholder) => InputState.new({ value: value ?? "", placeholder });
    this.form = {
      original: entry, file: !entry || entry.targets.includes("file"), folder: !entry || entry.targets.includes("folder"),
      bundle: Boolean(spec?.bundle),
      id: field(entry?.id, "zed"), label: field(entry?.label, "Zed"),
      program: field(spec?.bundle ?? spec?.command, "Executable or bundle identifier"),
      extensions: field(entry?.extensions?.join(", "), ".md, .txt"),
      args: TextareaState.new({ value: (spec?.args ?? ["{path}"]).join("\n") }),
      at: TextareaState.new({ value: (spec?.at ?? []).join("\n") }),
    };
    this.reset = false;
    this.error = "";
    this.form.label.focus();
    cx.notify();
  }

  finish(cx) {
    const f = this.form;
    const values = {};
    for (const k of ["label", "id", "program", "args", "at", "extensions"]) values[k] = f[k].value();
    const entry = apps.launcher(f.original, this.platform, { ...values, bundle: f.bundle, file: f.file, folder: f.folder });
    this.save(cx, apps.saveLauncher(this.doc, f.original, entry));
  }

  formView(t) {
    const f = this.form;
    const field = (label, key, multi = false) => v_flex().gap(4).child(div().text_size(12).text_color(t.muted).child(label)).child(input(t, f[key], multi));
    const flag = (id, label) => h_flex().items_center().gap(6)
      .child(toggle(t, id, label, f[id], cx => { f[id] = !f[id]; cx.notify(); })).child(label);
    return v_flex().gap(10).text_size(13)
      .child(div().font_semibold().text_size(16).child(f.original ? "Edit launcher" : "Add a custom launcher"))
      .child(h_flex().gap(10).child(div().flex_1().min_w(0).child(field("Menu name", "label")))
        .child(div().flex_1().min_w(0).child(field("Unique ID", "id"))))
      .child(h_flex().gap(16).child(flag("file", "Files")).child(flag("folder", "Folders")))
      .child(field("File extensions (optional)", "extensions"))
      .when(this.platform === "macos", el => el.child(flag("bundle", "Use a macOS app bundle")))
      .child(field(f.bundle ? "Bundle identifier" : `Command on ${osNames[this.platform]}`, "program"))
      .when(!f.bundle, el => el.child(field("Arguments · one per line", "args", true))
        .child(field("Search match arguments · optional, one per line", "at", true))
        .child(div().text_size(12).text_color(t.dim).child("Use {path} and {repo} for paths, and {line} and {column} for search matches.")))
      .child(h_flex().gap(8)
        .child(button(t, "save-launcher", "Save launcher", this.busy ? null : cx => this.finish(cx), null, true))
        .child(button(t, "cancel-launcher", "Cancel", this.busy ? null : cx => { this.form = null; this.error = ""; cx.notify(); })));
  }

  appRow(t, entry, i, on) {
    const id = apps.appId(entry), label = apps.appLabel(entry);
    const action = fn => this.busy ? null : fn;
    const controls = h_flex().gap(3).items_center();
    if (on) {
      controls.child(button(t, id + "-up", "Move up", action(i > 0 && (cx => this.save(cx, apps.move(this.doc, i, -1)))), "up"))
        .child(button(t, id + "-down", "Move down", action(i < this.doc.apps.length - 1 && (cx => this.save(cx, apps.move(this.doc, i, 1)))), "down"));
    }
    if (typeof entry !== "string") controls.child(button(t, id + "-edit", "Edit launcher", action(cx => this.edit(entry, cx)), "square-pen"));
    controls.child(toggle(t, id + "-toggle", (on ? "Disable " : "Enable ") + label, on, cx => this.save(cx, apps.toggle(this.doc, entry, !on))));
    return row(t, label, typeof entry === "string" ? "Built-in preset" : entry.launch[this.platform]?.command ?? entry.launch[this.platform]?.bundle ?? "Configured for another platform", controls);
  }

  external(t) {
    if (this.form) return this.formView(t);
    if (!this.doc) return div().text_size(13).child(`Check ${FILE} and reload it to edit the menu.`);
    const act = fn => this.busy ? null : fn;
    const disabled = apps.inactive(this.doc);
    return v_flex().gap(4)
      .child(div().text_size(13).text_color(t.dim).child("Choose which apps appear in the Open in menus in Files, Search and Spaces."))
      .children(this.doc.apps.map((entry, i) => this.appRow(t, entry, i, true)))
      .when(disabled.length > 0, el => el.child(div().pt(14).text_size(12).font_semibold().text_color(t.dim).child("AVAILABLE TO ENABLE"))
        .children(disabled.map((entry, i) => this.appRow(t, entry, i, false))))
      .child(h_flex().pt(12).gap(8).flex_wrap()
        .child(button(t, "add-launcher", "Add launcher…", act(cx => this.edit(null, cx))))
        .child(button(t, "restore-defaults", "Restore defaults…", act(cx => { this.reset = true; cx.notify(); }))))
      .when(this.reset, el => el.child(row(t, "Restore the three built-in apps?", "This removes custom launchers from this configuration.",
        h_flex().gap(5).child(button(t, "reset-confirm", "Restore", act(cx => this.save(cx, { ...this.doc, apps: [...apps.presetIds], disabledApps: [] }))))
          .child(button(t, "reset-cancel", "Cancel", act(cx => { this.reset = false; cx.notify(); }))))));
  }

  saveTimeout(cx) {
    const value = Number(this.timeout.value());
    if (!Number.isFinite(value) || value <= 0) this.quickError = "Enter a timeout greater than zero minutes.";
    else if (shared(TIMEOUT) !== this.timeoutBase) {
      this.timeoutBase = shared(TIMEOUT);
      this.timeout.set_value(String(effectiveTimeout()));
      this.quickError = "The timeout changed elsewhere. The current value is shown.";
    } else {
      setShared(TIMEOUT, value);
      this.timeoutBase = value;
      this.quickError = "";
    }
    cx.notify();
  }

  quick(t) {
    const dir = shared(DIR);
    return v_flex().child(row(t, "Agent-written scripts", dir || DEFAULT_DIR,
      h_flex().gap(5).child(button(t, "pick-dir", "Choose folder…", cx => {
        cx.spawn(async cx => {
          try {
            const path = await pickFolder({ prompt: "Folder for agent-written scripts" });
            if (path) setShared(DIR, path);
            this.quickError = "";
          } catch (e) { this.quickError = message(e); }
          cx.notify();
        });
      })).when(Boolean(dir), el => el.child(button(t, "default-dir", "Reset", () => setShared(DIR, null))))))
      .child(row(t, "Background job timeout", "Minutes before Quick Actions stops a new background job. Default is 30.",
        h_flex().gap(6).items_center().child(div().w(66).child(input(t, this.timeout)))
          .child(button(t, "save-timeout", "Apply", cx => this.saveTimeout(cx)))))
      .when(Boolean(this.quickError), el => el.child(div().pt(8).text_size(13).text_color(t.blocked).child(this.quickError)));
  }

  render() {
    const t = theme();
    const nav = v_flex().w(this.compact ? 48 : 206).h_full().flex_none().p(8).gap(3).border_r(1).border_color(t.border)
      .when(!this.compact, el => el.child(div().px(8).pt(8).pb(12).text_size(16).font_semibold().whitespace_nowrap().child("Power Tools Settings")));
    for (const [id, [label, glyph]] of Object.entries(sections)) {
      const on = id === this.section;
      nav.child(h_flex().id("section-" + id).h(32).px(8).gap(9).rounded(7).items_center().cursor_pointer()
        .when(on, el => el.bg(t.raised)).hover(s => s.bg(t.raised)).tooltip(label)
        .on_click((_e, cx) => { this.section = id; this.handle.focus(); cx.notify(); })
        .child(icon(glyph, 15).text_color(on ? t.accent : t.dim))
        .when(!this.compact, el => el.child(div().text_size(13.5).text_color(on ? t.foreground : t.muted).child(label))));
    }
    const body = v_flex().px(this.compact ? 12 : 24).py(20).gap(14)
      .child(h_flex().items_center().child(div().flex_1().text_size(21).font_semibold().child(sections[this.section][0]))
        .child(button(t, "close-settings", "Close settings", () => closeOverlay(this.overlay), "x")));
    if (this.section === "quick") body.child(this.quick(t));
    else {
      if (this.error) body.child(row(t, "External apps could not be saved or loaded", this.error,
        button(t, "reload-apps", "Reload", cx => this.load(cx))));
      body.child(this.external(t));
    }
    return h_flex().id("powertools-settings").w_full().h(620).min_h(0).bg(t.popover).text_color(t.foreground).track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); closeOverlay(this.overlay); } })
      .on_size_change((size, cx) => {
        const compact = size.width / (settings()?.zoom || 1) < 560;
        if (compact !== this.compact) { this.compact = compact; cx.notify(); }
      })
      .child(nav).child(div().id("body-" + this.section + (this.form ? "-form" : "")).flex_1().min_w(0).h_full().overflow_y_scrollbar().child(body));
  }
}
