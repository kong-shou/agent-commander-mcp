import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactValue,
  compactWake,
  compactWorkerStatus,
  truncateTail,
} from "../adapters/compact.mjs";
import {
  compactDeepSeekCommands,
  compactDeepSeekModels,
  compactDeepSeekWorkspaces,
  formatModelEntry,
  formatModelRef,
  formatModelString,
  resolveModelSpec,
} from "../adapters/deepseek.mjs";

test("compactValue removes null/undefined/empty string/empty array, keeps false and 0", () => {
  const input = {
    ok: false,
    exitCode: 0,
    count: 0,
    available: false,
    name: "",
    gone: null,
    missing: undefined,
    emptyArr: [],
    nested: { a: null, b: "", c: [], d: false, e: 0, f: "x", g: [1, null, "", [], false, 0] },
    list: [{ a: null }, false, 0, "", null, [], "ok"],
  };
  const out = compactValue(input);
  assert.deepEqual(out, {
    ok: false,
    exitCode: 0,
    count: 0,
    available: false,
    nested: { d: false, e: 0, f: "x", g: [1, false, 0] },
    list: [{}, false, 0, "ok"],
  });
  // input untouched
  assert.equal(input.gone, null);
  assert.equal(input.nested.c.length, 0);
});

test("truncateTail keeps tail within default/verbose limits", () => {
  assert.equal(truncateTail("abc", 10), "abc");
  const long = "x".repeat(5000) + "TAIL";
  assert.equal(truncateTail(long, 1200).length, 1200);
  assert.equal(truncateTail(long, 1200).slice(-4), "TAIL");
  assert.equal(truncateTail(long, 4000).length, 4000);
});

test("compactWorkerStatus trims web noise unless truthy/verbose and truncates tails", () => {
  const raw = {
    worker: "gemini-web",
    state: "idle",
    title: "t",
    url: "u",
    textboxReady: true,
    hasDraft: false,
    stopBtn: false,
    busyNodes: 0,
    hasPendingPermission: false,
    hasToolLimit: false,
    hasError: false,
    lastBridgeOp: null,
    canSend: false,
    lowQuota: false,
    responseCount: 0,
    lastResponseTail: "a".repeat(3000),
    stdoutTail: "b".repeat(3000),
    promptPreview: "should disappear",
  };
  const def = compactWorkerStatus("gemini-web", raw, false);
  assert.equal(def.hasDraft, undefined);
  assert.equal(def.stopBtn, undefined);
  assert.equal(def.busyNodes, undefined);
  assert.equal(def.hasPendingPermission, undefined);
  assert.equal(def.hasToolLimit, undefined);
  assert.equal(def.hasError, undefined);
  assert.equal(def.lastBridgeOp, undefined);
  assert.equal(def.canSend, undefined);
  assert.equal(def.promptPreview, undefined);
  assert.equal(def.responseCount, 0);
  assert.equal(def.textboxReady, true);
  assert.equal(def.lastResponseTail.length, 1200);
  assert.equal(def.stdoutTail.length, 1200);

  const truthy = compactWorkerStatus(
    "gemini-web",
    { ...raw, stopBtn: true, busyNodes: 2, hasError: true, canSend: true, lastBridgeOp: "drive-x · 运行中" },
    false
  );
  assert.equal(truthy.stopBtn, true);
  assert.equal(truthy.busyNodes, 2);
  assert.equal(truthy.hasError, true);
  assert.equal(truthy.canSend, true);
  assert.equal(truthy.lastBridgeOp, "drive-x · 运行中");

  const verbose = compactWorkerStatus("gemini-web", raw, true);
  assert.equal(verbose.hasDraft, false);
  assert.equal(verbose.stopBtn, false);
  assert.equal(verbose.canSend, false);
  assert.equal(verbose.lastResponseTail.length, 3000);
  assert.equal(verbose.promptPreview, undefined);
});

test("compactWorkerStatus deepseek drops bridge/promptPreview and compacts model", () => {
  const raw = {
    worker: "deepseek",
    state: "idle",
    jobId: "s1",
    sessionId: "s1",
    model: { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" },
    promptPreview: "hi",
    stdoutTail: "z".repeat(2000),
    bridge: { running: false, lastReply: { text: "done" }, error: null, pendingInput: [] },
  };
  const out = compactWorkerStatus("deepseek", raw, false);
  assert.equal(out.bridge, undefined);
  assert.equal(out.promptPreview, undefined);
  assert.equal(out.pendingInput, undefined);
  assert.equal(out.error, undefined);
  assert.equal(out.model, "opencode-go/deepseek-v4.1-flash (high)");
  assert.equal(out.stdoutTail.length, 1200);

  const withError = compactWorkerStatus(
    "deepseek",
    { ...raw, bridge: { error: "boom", pendingInput: [{ text: "x" }] } },
    false
  );
  assert.equal(withError.error, "boom");
  assert.deepEqual(withError.pendingInput, [{ text: "x" }]);
});

test("compactWake returns only armed for success and reason for failure", () => {
  assert.deepEqual(
    compactWake({ armed: true, conversationId: "c1", reason: null, key: "k" }),
    { armed: true }
  );
  assert.deepEqual(
    compactWake({ armed: false, conversationId: null, reason: "conversation_not_detected", key: "k" }),
    { armed: false, reason: "conversation_not_detected" }
  );
  assert.deepEqual(compactWake({ armed: false, reason: null }), {
    armed: false,
    reason: "unavailable",
  });
});

test("deepseek model helpers: provider/model shorthand and formatting", () => {
  assert.deepEqual(resolveModelSpec({ model: "opencode-go/deepseek-v4.1-flash" }), {
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
  });
  assert.deepEqual(resolveModelSpec({ provider: "p", model: "a/b" }), {
    provider: "p",
    model: "a/b",
  });
  assert.deepEqual(resolveModelSpec({ model: "plain" }), { provider: null, model: "plain" });
  assert.equal(
    formatModelString({ provider: "p", model: "m", reasoningEffort: "low" }),
    "p/m (low)"
  );
  assert.equal(formatModelString({ provider: "p", model: "m" }), "p/m");
  assert.equal(formatModelString("p/m"), "p/m");
  assert.equal(formatModelRef({ provider: "p", model: "m", reasoningEffort: "high" }), "p/m");
  assert.equal(formatModelRef("x"), "x");
  assert.equal(
    formatModelEntry({
      id: "deepseek-v4.1-flash",
      reasoning: { efforts: [{ id: "low" }, { id: "high" }] },
    }),
    "deepseek-v4.1-flash [low|high]"
  );
  assert.equal(formatModelEntry({ id: "plain" }), "plain");
});

test("compactDeepSeekWorkspaces/Models/Commands default vs verbose vs limit", () => {
  const wsData = {
    ok: true,
    ready: true,
    workspaces: [
      {
        id: "w1",
        title: "Proj",
        path: "D:\\Proj",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-02",
        sessionIds: ["a", "b", "c", "d"],
      },
      { id: "w2", title: "Other", path: "D:\\Other", sessionIds: [] },
    ],
  };
  const wsDef = compactDeepSeekWorkspaces(wsData, {});
  assert.equal(wsDef.workspaces.length, 2);
  assert.deepEqual(wsDef.workspaces[0], {
    id: "w1",
    title: "Proj",
    path: "D:\\Proj",
    sessions: 4,
    recent: ["a", "b", "c"],
  });
  assert.equal(wsDef.workspaces[0].createdAt, undefined);
  assert.equal(wsDef.workspaces[0].sessionIds, undefined);
  const wsLimited = compactDeepSeekWorkspaces(wsData, { limit: 1 });
  assert.equal(wsLimited.workspaces.length, 1);
  const wsVerbose = compactDeepSeekWorkspaces(wsData, { verbose: true });
  assert.deepEqual(wsVerbose.workspaces[0].sessionIds, ["a", "b", "c", "d"]);
  assert.equal(wsVerbose.workspaces[0].createdAt, "2026-01-01");
  assert.equal(compactDeepSeekWorkspaces(wsData, { verbose: true, limit: 1 }).workspaces.length, 1);

  const modelData = {
    ok: true,
    default: { provider: "p", model: "m0" },
    selected: { provider: "p", model: "m1", reasoningEffort: "high" },
    groups: [
      {
        id: "p",
        name: "Provider P",
        models: [
          {
            id: "m1",
            name: "Model One",
            description: "long description",
            reasoning: { efforts: [{ id: "low" }, { id: "max" }] },
          },
          { id: "m2", description: "second" },
        ],
      },
    ],
  };
  const modelsDef = compactDeepSeekModels(modelData, {});
  assert.deepEqual(modelsDef, {
    ok: true,
    default: "p/m0",
    selected: "p/m1",
    groups: [{ id: "p", models: ["m1 [low|max]", "m2"] }],
  });
  const modelsVerbose = compactDeepSeekModels(modelData, { verbose: true });
  assert.equal(modelsVerbose.groups[0].models[0].description, "long description");
  assert.equal(compactDeepSeekModels(modelData, { limit: 1 }).groups[0].models.length, 1);
  assert.equal(compactDeepSeekModels(modelData, { verbose: true, limit: 1 }).groups[0].models.length, 1);

  const cmdData = {
    ok: true,
    commands: [
      { name: "compact", description: "压缩当前上下文并继续对话 ".repeat(10) },
      { name: "goal", description: "设置目标" },
    ],
    skills: [
      { name: "seedline", desc: "项目追踪 ".repeat(20) },
      { name: "x", description: "y" },
    ],
  };
  const cmdDef = compactDeepSeekCommands(cmdData, {});
  assert.equal(cmdDef.commands.length, 2);
  assert.ok(cmdDef.commands[0].startsWith("/compact: "));
  assert.ok(cmdDef.commands[0].length <= "/compact: ".length + 60);
  assert.equal(cmdDef.commands[1], "/goal: 设置目标");
  assert.ok(cmdDef.skills[0].startsWith("seedline: "));
  assert.ok(cmdDef.skills[0].length <= "seedline: ".length + 60);
  assert.equal(cmdDef.skills[1], "x: y");
  assert.equal(compactDeepSeekCommands(cmdData, { limit: 1 }).commands.length, 1);
  const cmdVerbose = compactDeepSeekCommands(cmdData, { verbose: true });
  assert.equal(cmdVerbose.commands[0].description.length > 60, true);
  assert.equal(compactDeepSeekCommands(cmdData, { verbose: true, limit: 1 }).commands.length, 1);
});
