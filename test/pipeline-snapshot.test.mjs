import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  collectSnapshot,
  injectSnapshotIntoHtml,
} from "../scripts/generate-pipeline-snapshot.mjs";

const FIXED_NOW = "2026-12-30T10:00:00.000Z";
const SNAPSHOT_OPEN = '<script id="live-snapshot-data" type="application/json">';

function makeFixtureRepo(t, { version = "9.9.9", testFiles = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-snapshot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", version }),
    "utf8"
  );
  const testDir = path.join(dir, "test");
  fs.mkdirSync(testDir, { recursive: true });
  const files = testFiles || {
    "a.test.mjs": 'test("a", () => {});\ntest("b", () => {});\n',
    "b.test.mjs": 'test("c", () => {});\n',
  };
  for (const [name, src] of Object.entries(files)) {
    fs.writeFileSync(path.join(testDir, name), src, "utf8");
  }
  return { dir, testDir };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test("collectSnapshot probes bridge, doubao, dedicated Gemini Chrome 9333 (never main Chrome/DevToolsActivePort) and tests", async (t) => {
  const { dir } = makeFixtureRepo(t, { version: "1.2.3" });
  const decoyPortFile = path.join(dir, "DevToolsActivePort");
  fs.writeFileSync(decoyPortFile, "9222\n/devtools/browser/main-chrome-decoy\n", "utf8");
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url === "http://127.0.0.1:8788/health") {
      return jsonResponse({ ok: true, name: "dsh-commander-bridge", version: "1.1.3", port: 8788 });
    }
    if (url === "http://127.0.0.1:8788/workspaces") {
      return jsonResponse({ ok: true, workspaces: [{ id: "w1" }, { id: "w2" }, { id: "w3" }] });
    }
    if (url === "http://127.0.0.1:9223/json/list") {
      return jsonResponse([
        { type: "page", url: "doubao://doubao-background/", title: "bg" },
        { type: "page", url: "doubao://doubao-launcher/home", title: "launcher" },
        { type: "page", url: "https://preheat.local/", title: "" },
        { type: "page", url: "chrome://drive-iframe/", title: "" },
        { type: "page", url: "devtools://devtools/bundled/inspector.html", title: "" },
        { type: "page", url: "about:blank", title: "" },
        { type: "page", url: "https://www.doubao.com/chat/42", title: "豆包网页" },
        { type: "page", url: "chrome://doubao-chat/chat/workspace/777", title: "豆包" },
      ]);
    }
    if (url === "http://127.0.0.1:9333/json/version") {
      return jsonResponse({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/fixture" });
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const snapshot = await collectSnapshot({
    rootDir: dir,
    fetch: fakeFetch,
    now: () => new Date(FIXED_NOW),
    env: { CHROME_DEVTOOLS_ACTIVE_PORT: decoyPortFile },
    testCount: 321,
  });

  assert.equal(snapshot.version, "1.2.3");
  assert.equal(snapshot.generatedAt, FIXED_NOW);
  assert.deepEqual(snapshot.bridge, {
    status: "online",
    online: true,
    version: "1.1.3",
    port: 8788,
    workspaces: 3,
  });
  assert.equal(snapshot.doubao.status, "online");
  assert.equal(snapshot.doubao.online, true);
  assert.equal(snapshot.doubao.reachable, true);
  assert.equal(snapshot.doubao.chatOpen, true);
  assert.equal(snapshot.doubao.title, "豆包");
  assert.equal(snapshot.doubao.url, "chrome://doubao-chat/chat/workspace/777");
  assert.equal(snapshot.doubao.pages, 2);
  assert.deepEqual(snapshot.geminiWeb, {
    status: "online",
    online: true,
    port: 9333,
  });
  assert.deepEqual(snapshot.tests, { files: 2, count: 321 });
  assert.deepEqual(calls.sort(), [
    "http://127.0.0.1:8788/health",
    "http://127.0.0.1:8788/workspaces",
    "http://127.0.0.1:9223/json/list",
    "http://127.0.0.1:9333/json/version",
  ]);
  assert.equal(calls.some((url) => url.includes(":9222/")), false);
});

test("collectSnapshot degrades safely when all probes are offline", async (t) => {
  const { dir } = makeFixtureRepo(t, { version: "1.0.0" });
  const snapshot = await collectSnapshot({
    rootDir: dir,
    fetch: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1");
    },
    now: () => new Date(FIXED_NOW),
  });

  assert.equal(snapshot.version, "1.0.0");
  assert.equal(snapshot.generatedAt, FIXED_NOW);
  assert.deepEqual(snapshot.bridge, {
    status: "offline",
    online: false,
    version: null,
    port: 8788,
    workspaces: 0,
  });
  assert.deepEqual(snapshot.doubao, {
    status: "offline",
    online: false,
    reachable: false,
    chatOpen: false,
    title: null,
    url: null,
    pages: 0,
  });
  assert.deepEqual(snapshot.geminiWeb, {
    status: "offline",
    online: false,
    port: 9333,
  });
  assert.deepEqual(snapshot.tests, { files: 2, count: 3 });
});

test("collectSnapshot caps hung probes with a short timeout", async (t) => {
  const { dir } = makeFixtureRepo(t);
  const started = performance.now();
  const snapshot = await collectSnapshot({
    rootDir: dir,
    fetch: () => new Promise(() => {}),
    now: () => new Date(FIXED_NOW),
    timeoutMs: 25,
  });
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 1000, `hung probe took too long: ${elapsed}ms`);
  assert.equal(snapshot.bridge.status, "offline");
  assert.equal(snapshot.doubao.status, "offline");
  assert.equal(snapshot.geminiWeb.status, "offline");
});

test("collectSnapshot reports partial online state: workspaces failure and no chat page", async (t) => {
  const { dir } = makeFixtureRepo(t);
  const fakeFetch = async (url) => {
    if (url.endsWith("/health")) {
      return jsonResponse({ ok: true, version: "1.1.3", port: 8788 });
    }
    if (url.endsWith("/workspaces")) {
      return jsonResponse({ ok: false, error: "boom" }, 500);
    }
    if (url === "http://127.0.0.1:9223/json/list") {
      return jsonResponse([
        { type: "page", url: "doubao://doubao-background/", title: "bg" },
        { type: "page", url: "about:blank", title: "" },
      ]);
    }
    if (url === "http://127.0.0.1:9333/json/version") {
      return jsonResponse({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/fixture" });
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const snapshot = await collectSnapshot({
    rootDir: dir,
    fetch: fakeFetch,
    now: () => new Date(FIXED_NOW),
  });

  assert.equal(snapshot.bridge.status, "online");
  assert.equal(snapshot.bridge.online, true);
  assert.equal(snapshot.bridge.workspaces, 0);
  assert.equal(snapshot.doubao.status, "no-chat");
  assert.equal(snapshot.doubao.online, false);
  assert.equal(snapshot.doubao.reachable, true);
  assert.equal(snapshot.doubao.chatOpen, false);
  assert.equal(snapshot.doubao.pages, 0);
  assert.equal(snapshot.geminiWeb.status, "online");
});

test("injectSnapshotIntoHtml replaces placeholder JSON and preserves the rest of the HTML", () => {
  const html = [
    "<!doctype html>",
    "<html><head><title>Pipeline</title></head><body>",
    `${SNAPSHOT_OPEN}{"version":"old","nested":{"x":1}}</script>`,
    "<main>keep me</main>",
    "</body></html>",
  ].join("\n");
  const snapshot = {
    version: "1.5.0",
    generatedAt: FIXED_NOW,
    bridge: { status: "online", version: "1.1.3", port: 8788, workspaces: 2 },
  };

  const updated = injectSnapshotIntoHtml(html, snapshot);
  assert.equal(updated.includes("<main>keep me</main>"), true);
  const match = updated.match(
    /<script id="live-snapshot-data" type="application\/json">([\s\S]*?)<\/script>/
  );
  assert.ok(match, "snapshot script tag should remain present");
  assert.deepEqual(JSON.parse(match[1]), snapshot);
  assert.equal(updated.includes('"old"'), false);

  const reversedAttrs = '<script type="application/json" id="live-snapshot-data">x</script>';
  const updatedReversed = injectSnapshotIntoHtml(reversedAttrs, snapshot);
  const reversedMatch = updatedReversed.match(/>([\s\S]*?)<\/script>/);
  assert.deepEqual(JSON.parse(reversedMatch[1]), snapshot);
});

test("injectSnapshotIntoHtml escapes </script> and line separators safely", () => {
  const snapshot = {
    version: "1.5.0",
    payload: "</script><script>alert('xss')</script></SCRIPT>",
    separator: "a\u2028b\u2029c",
  };
  const html = `<html><body>${SNAPSHOT_OPEN}{}</script><p>after</p></body></html>`;
  const updated = injectSnapshotIntoHtml(html, snapshot);
  const match = updated.match(
    /<script id="live-snapshot-data" type="application\/json">([\s\S]*?)<\/script>/
  );
  assert.ok(match, "snapshot script tag should remain present");
  const content = match[1];

  assert.equal(/<\/script/i.test(content), false);
  assert.equal(content.includes("\u2028"), false);
  assert.equal(content.includes("\u2029"), false);
  assert.equal(content.includes("\\u003c/script>"), true);
  assert.equal((updated.match(/<\/script>/gi) || []).length, 1);
  assert.deepEqual(JSON.parse(content), snapshot);
  assert.equal(updated.includes("<p>after</p>"), true);
});

test("injectSnapshotIntoHtml throws when the snapshot script tag is missing", () => {
  assert.throws(
    () => injectSnapshotIntoHtml("<html><body>no script</body></html>", { version: "1.5.0" }),
    /live-snapshot-data/
  );
  assert.throws(
    () =>
      injectSnapshotIntoHtml(
        '<script id="other" type="application/json">{"x":1}</script>',
        { version: "1.5.0" }
      ),
    /live-snapshot-data/
  );
});
