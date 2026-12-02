import test from "node:test";
import assert from "node:assert/strict";
import * as apps from "./apps.js";
import { config } from "./app-config.js";
import { view, events } from "../../../../docs/tests/mod-view.mjs";

const custom = { id: "studio", label: "Studio", targets: ["file"], extensions: [".js"],
  launch: { linux: { command: "studio", args: ["{path}"] }, macos: { bundle: "app.studio" } } };

test("the menus read the order saved by settings and skip disabled launchers", () => {
  const old = apps.readApps(JSON.stringify({ apps: [custom, "vscode"], keep: 42 }));
  let updated = apps.move(old, 1, -1);
  assert.deepEqual(config(JSON.stringify(updated)).map(a => a.id), ["vscode", "studio"]);
  updated = apps.toggle(updated, custom, false);
  assert.deepEqual(config(JSON.stringify(updated)).map(a => a.id), ["vscode"]);
  const reopened = apps.readApps(JSON.stringify(updated));
  assert.deepEqual(apps.inactive(reopened), [custom, "obsidian", "textedit"]);
  assert.deepEqual(apps.toggle(reopened, custom, true).apps, ["vscode", custom]);
  assert.equal(reopened.keep, 42);
  assert.deepEqual(old.apps, [custom, "vscode"]);
  assert.deepEqual(apps.readApps(null).apps, ["vscode", "obsidian", "textedit"]);
  assert.deepEqual(apps.readApps('{"apps":[]}').apps, []);
});

test("editing the local launcher preserves other platforms and literal argument boundaries", () => {
  const entry = apps.launcher(custom, "macos", { id: "studio", label: "Studio 2", folder: true, file: true,
    extensions: ".js, .md", bundle: false, program: "studio", args: "--project\n{repo}\none argument", at: "{path}:{line}:{column}" });
  assert.deepEqual(entry.launch.linux, custom.launch.linux);
  assert.deepEqual(entry.launch.macos, { command: "studio", args: ["--project", "{repo}", "one argument"], at: ["{path}:{line}:{column}"] });
  const doc = apps.saveLauncher({ apps: [], disabledApps: [custom] }, custom, entry);
  assert.deepEqual(apps.readApps(JSON.stringify(doc)).disabledApps, [entry]);
  assert.deepEqual(doc.apps, []);
  assert.throws(() => apps.readApps(JSON.stringify(apps.saveLauncher(doc, null, entry))), /unique/);
  assert.throws(() => apps.readApps('{"apps":42}'));
  assert.throws(() => apps.readApps('{"apps":["default"]}'));
});

test("conflicting edits and invalid files survive a settings save", async () => {
  let file = null;
  const mod = view(new URL("./main.js", import.meta.url), { apps, appHome: () => "/demo",
    readTextFile: async () => file,
    writeTextFile: async (_path, text, expected) => {
      if (file !== expected) throw Error("File changed");
      file = text;
    } });
  const { cx, settle } = events();
  mod.load(cx); await settle();
  mod.save(cx, { ...mod.doc, apps: ["vscode"] }); await settle();
  assert.deepEqual(JSON.parse(file).apps, ["vscode"]);
  file = '{"apps":["textedit"],"project":"elsewhere"}';
  mod.save(cx, { ...mod.doc, apps: [] }); await settle();
  assert.match(mod.error, /Reload/);
  assert.equal(JSON.parse(file).project, "elsewhere");
  file = "invalid JSON";
  mod.load(cx); await settle();
  assert.equal(mod.doc, null);
  mod.save(cx, { apps: [] }); await settle();
  assert.equal(file, "invalid JSON");
});

test("timeout changes use the runner's key and reject stale or invalid input", () => {
  const state = new Map();
  const mod = view(new URL("./main.js", import.meta.url), {
    shared: k => state.get(k), setShared: (k, v) => state.set(k, v),
  });
  const { cx } = events();
  let input = "0";
  mod.timeout = { value: () => input, set_value: v => { input = v; } };
  mod.saveTimeout(cx);
  assert.equal(state.size, 0);
  input = "4.5"; mod.saveTimeout(cx);
  assert.equal(state.get("quick-actions.timeoutMin"), 4.5);
  state.set("quick-actions.timeoutMin", 12);
  input = "8"; mod.saveTimeout(cx);
  assert.equal(input, "12");
  assert.equal(state.get("quick-actions.timeoutMin"), 12);
});
