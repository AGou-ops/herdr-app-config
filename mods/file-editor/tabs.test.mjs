import test from "node:test";
import assert from "node:assert/strict";
import { tabLabels } from "./edit.js";
import { view } from "../../../../docs/tests/mod-view.mjs";

test("tab labels add just enough of each path, including the machine for identical paths", () => {
  const paths = ["/x/a/src/index.js", "/x/b/src/index.js", "/lib/index.js", "/lib/index.js", "/x/unique.md"];
  const docs = paths.map((path, id) => ({ path, id, name: path.split("/").pop(), on: id === 3 ? "host" : null }));
  const labels = tabLabels(docs);
  assert.deepEqual([...labels.values()], ["a/src/index.js", "b/src/index.js", "this computer: lib/index.js", "host: lib/index.js"]);
  assert.equal(tabLabels([docs[0], docs[4]]).size, 0);
});

// Hold the disk reads so another open can arrive while the first file is loading.
function editorTabs() {
  const storage = new Map();
  const editor = view(new URL("./main.js", import.meta.url), {
    localStorage: { setItem: (k, v) => storage.set(k, v), getItem: k => storage.get(k) },
    previews: { format: () => null, binary: () => false, discard() {} },
  });
  const cx = { notify() {}, spawn() {}, timer: { after() {} } };
  Object.assign(editor, { docs: [], serial: 0, find: {}, look() {}, head() {}, focus() {} });
  const open = (path, temporary = false, on = null) => {
    editor.load({ path, temporary, on }, cx);
    return editor.doc();
  };
  return { editor, cx, open, storage };
}

test("single clicks reuse the preview's position and a permanent open keeps the same file tab", () => {
  const { editor, open } = editorTabs();
  const first = open("first", true);
  const permanent = open("permanent");
  assert.equal(open("permanent", true), permanent);
  assert.equal(permanent.temporary, false);
  const second = open("first", true, "remote");
  assert.deepEqual([...editor.docs], [second, permanent]);
  assert.equal(editor.docs.includes(first), false);
  assert.equal(open("first", false, "remote"), second);
  assert.equal(second.temporary, false);
  assert.equal(second.pinned, false);
  const third = open("third", true);
  assert.deepEqual([...editor.docs], [second, permanent, third]);
});

test("editing keeps a preview even after undo or when the next click beats the change callback", () => {
  const { editor, cx, open } = editorTabs();
  const first = open("first", true);
  let value = "typed";
  first.base = first.text = "";
  first.state = { value: () => value };
  editor.changed(first, cx);
  assert.equal(first.temporary, false);
  value = "";
  editor.changed(first, cx);
  assert.equal(first.dirty, false);
  const next = open("next", true);
  next.state = { value: () => "pending edit" };
  const last = open("last", true);
  assert.deepEqual([...editor.docs], [first, next, last]);
  assert.equal(next.text, "pending edit");
  assert.equal(next.temporary, false);
});

test("restoring a preview keeps older tabs and drafts permanent, and pinning keeps the preview", () => {
  const { editor, open, cx, storage } = editorTabs();
  storage.set("state", JSON.stringify({ open: [
    { path: "legacy" }, { path: "draft", draft: "edited", base: "", temporary: true },
    { path: "preview", temporary: true },
  ] }));
  editor.restore(cx);
  const [legacy, draft, preview] = editor.docs;
  assert.equal(legacy.temporary, false);
  assert.equal(draft.temporary, false);
  assert.equal(draft.dirty, true);
  assert.equal(preview.temporary, true);
  editor.tabAction("toggle-pin", preview, cx);
  editor.tabAction("toggle-pin", preview, cx);
  assert.equal(preview.temporary, false);
  open("another", true);
  const kept = JSON.parse(storage.get("state")).open;
  assert.deepEqual(kept.filter(file => file.temporary).map(file => file.path), ["another"]);
  assert.equal(kept.find(file => file.path === "draft").draft, "edited");
  assert.equal(kept.length, 4);
});
