import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "../../../../docs/tests/mod-view.mjs";

const source = new URL("./stacks.js", import.meta.url);
const dir = "/work/projects/aicontainer";
const project = "aic-aicontainer-demo";
const seed = "aic-seed-sanitizer";
const dependencies = `aic-auth-sync:service_healthy:false,${seed}:service_completed_successfully:false,socket-proxy:service_healthy:false`;
const mixed = "exited(1), running(3)";

function row(service, state, status, dependsOn = "") {
  return { project, service, state, status, dependsOn };
}

const dev = row("devcontainer", "running", "Up 4 minutes", dependencies);
const setup = row(seed, "exited", "Exited (0) 4 minutes ago");
const proxy = row("socket-proxy", "running", "Up 4 minutes (healthy)");
const auth = row("aic-auth-sync", "running", "Up 4 minutes (healthy)");
const ndjson = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

const { readCompose, readComposeContainers, stacksFor } = functionsFrom(source, {}, [
  "readCompose", "readComposeContainers", "stacksFor",
]);

function listing(Status) {
  return JSON.stringify([{ Name: project, Status, ConfigFiles: `${dir}/.devcontainer/compose.yaml` }]);
}

function state(status, containers) {
  return stacksFor(dir, "/home/test", { compose: readCompose(listing(status)), containers })[0].state;
}

test("a successful Compose dependency lets the aic dev container show running", () => {
  assert.equal(state(mixed, readComposeContainers(ndjson(dev, proxy, setup, auth))), "running");
});

test("failed, unreferenced and self-declared one-shots keep a mixed stack partial", () => {
  for (const [dependent, task] of [
    [dev, { ...setup, status: "Exited (1) 4 minutes ago" }],
    [{ ...dev, dependsOn: `${seed}:service_started:false` }, setup],
    [{ ...dev, dependsOn: "" }, { ...setup, dependsOn: dependencies }],
  ]) {
    assert.equal(state(mixed, readComposeContainers(ndjson(dependent, proxy, task, auth))), "partial");
  }
});

test("dependencies from another Compose project do not count", () => {
  const containers = readComposeContainers(ndjson(
    { ...dev, project: "other-project" }, { ...dev, dependsOn: "" }, proxy, setup, auth,
  ));
  assert.equal(state(mixed, containers), "partial");
});

test("unhealthy and restarting containers show partial", () => {
  const unhealthy = { ...proxy, status: "Up 4 minutes (unhealthy)" };
  assert.equal(state("running(3)", readComposeContainers(ndjson(dev, unhealthy, auth))), "partial");
  assert.equal(state(mixed, readComposeContainers(ndjson(dev, unhealthy, setup, auth))), "partial");
  assert.equal(state("exited(1), restarting(1), running(2)", null), "partial");
  assert.equal(state("restarting(1)", null), "partial");
});

test("an all-exited project stays stopped, including completed one-shots", () => {
  const containers = readComposeContainers(ndjson({ ...dev, state: "exited", status: "Exited (0) 4 minutes ago" }, setup));
  assert.equal(state("exited(2)", containers), "stopped");
});

test("missing, incomplete and malformed container data cannot upgrade a mixed stack", () => {
  assert.equal(state(mixed, null), "partial");
  assert.equal(state("running(3)", null), "running");
  assert.equal(state("exited(4)", null), "stopped");
  assert.equal(state(mixed, readComposeContainers("")), "partial");
  assert.equal(state(mixed, readComposeContainers(ndjson(dev, setup))), "partial");
  assert.equal(readComposeContainers(ndjson(dev, proxy, setup, auth) + "{"), null);
});

test("a poll publishes summaries before asking for container details once per machine", async () => {
  const calls = [];
  let summary;
  const exec = async (cmd, args, { on }) => {
    calls.push([on, cmd, args[0]]);
    if (cmd === "ddev") return { code: 0, stdout: '{"raw":[]}' };
    if (args[0] === "compose") {
      const another = { Name: "another", Status: mixed, ConfigFiles: "/work/projects/another/compose.yaml" };
      return { code: 0, stdout: JSON.stringify([...JSON.parse(listing(mixed)), another]) };
    }
    return { code: 0, stdout: ndjson(dev, proxy, setup, auth) };
  };
  const { lists } = functionsFrom(source, { exec }, ["lists"]);
  const result = await lists("test-box", (value) => {
    assert.equal(calls.length, 2);
    summary = value;
  });
  assert.deepEqual(calls, [
    ["test-box", "ddev", "list"], ["test-box", "docker", "compose"], ["test-box", "docker", "ps"],
  ]);
  assert.equal(stacksFor(dir, "/home/test", summary)[0].state, "partial");
  assert.equal(stacksFor(dir, "/home/test", result)[0].state, "running");
});

test("a failed ps falls back to the summary, and stopped projects skip ps", async () => {
  let status = mixed;
  let detailCalls = 0;
  const exec = async (cmd, [command]) => {
    if (cmd === "ddev") return { code: 0, stdout: '{"raw":[]}' };
    if (command === "compose") return { code: 0, stdout: listing(status) };
    detailCalls++;
    return { code: 1, stdout: ndjson(dev, proxy, setup, auth) };
  };
  const { lists } = functionsFrom(source, { exec }, ["lists"]);
  const failed = await lists(null, () => {});
  assert.equal(failed.containers, null);
  assert.equal(stacksFor(dir, "/home/test", failed)[0].state, "partial");
  status = "exited(4)";
  const stopped = await lists(null, () => assert.fail("published an intermediate summary"));
  assert.equal(stacksFor(dir, "/home/test", stopped)[0].state, "stopped");
  assert.equal(detailCalls, 1);
});
