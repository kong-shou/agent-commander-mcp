import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  archiveSessions,
  buildArchiveTree,
  buildFlowSnapshot,
  lookupConversationMetaMap,
  readArchive,
  resolveArchivePath,
  resolveTracePath,
  traceAppend,
  tracePrune,
  traceReadRecent,
  unarchiveSession,
} from "../adapters/commander-trace.mjs";

function createSummariesDb(dir, name, rows) {
  const dbPath = path.join(dir, name);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT
      )
    `);
    const insert = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris) VALUES (?, ?, ?, ?)"
    );
    for (const row of rows) {
      insert.run(
        row.conversation_id,
        row.title ?? null,
        row.preview ?? null,
        row.workspace_uris ?? null
      );
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test("traceAppend/traceReadRecent filter, redact, fail-open and tracePrune trims", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-trace-"));
  const traceFile = path.join(dir, "trace.jsonl");
  const previous = process.env.AGENT_COMMANDER_TRACE;
  process.env.AGENT_COMMANDER_TRACE = traceFile;
  try {
    assert.equal(resolveTracePath(), traceFile);
    const base = Date.now() - 60_000;
    const ts = (offset) => new Date(base + offset).toISOString();
    const e1 = traceAppend({
      kind: "dispatch",
      from: "conv-a",
      to: "deepseek",
      jobKey: "job-1",
      sessionId: "s1",
      conversationId: "conv-a",
      status: "running",
      summary: "派发 deepseek",
      ts: ts(0),
    });
    const e2 = traceAppend({
      kind: "gate",
      from: "commander",
      to: "deepseek",
      jobKey: "job-1",
      conversationId: "conv-a",
      status: "PASS",
      summary: "judge ok",
      ts: ts(1000),
      usage: { in: 3, out: 2, reasoning: 1, apiKey: "sk-leak-usage-111" },
      meta: {
        apiKey: "sk-super-secret-123456",
        nested: { token: "hidden-token-value", note: "Bearer abcdef123456" },
        prompt: "sk-anothersecret999",
      },
    });
    const e3 = traceAppend({
      kind: "submit",
      from: "deepseek",
      to: "conv-b",
      jobKey: "job-2",
      conversationId: "conv-b",
      status: "pending",
      summary: "通知入队",
      delivery: { via: "inbox", state: "pending" },
      ts: ts(2000),
    });
    assert.ok(e1 && e2 && e3);
    assert.match(e1.id, /^trc_/);

    assert.deepEqual(
      traceReadRecent({ limit: 10 }).map((ev) => ev.kind),
      ["submit", "gate", "dispatch"]
    );
    assert.deepEqual(
      traceReadRecent({ limit: 2 }).map((ev) => ev.id),
      [e3.id, e2.id]
    );
    assert.deepEqual(
      traceReadRecent({ kind: "gate" }).map((ev) => ev.id),
      [e2.id]
    );
    assert.equal(traceReadRecent({ worker: "deepseek" }).length, 3);
    assert.deepEqual(
      traceReadRecent({ conversationId: "conv-a" }).map((ev) => ev.id),
      [e2.id, e1.id]
    );
    assert.deepEqual(
      traceReadRecent({ jobKey: "job-2" }).map((ev) => ev.id),
      [e3.id]
    );
    assert.deepEqual(e2.usage, { in: 3, out: 2, reasoning: 1 });
    const rawText = fs.readFileSync(traceFile, "utf8");
    assert.equal(rawText.includes("sk-super-secret-123456"), false);
    assert.equal(rawText.includes("sk-anothersecret999"), false);
    assert.equal(rawText.includes("abcdef123456"), false);
    assert.equal(rawText.includes("hidden-token-value"), false);

    // Fail-open: pointing the trace path at a directory returns null instead of throwing.
    const blockedDir = path.join(dir, "blocked-trace-dir");
    fs.mkdirSync(blockedDir, { recursive: true });
    process.env.AGENT_COMMANDER_TRACE = blockedDir;
    assert.doesNotThrow(() => {
      const res = traceAppend({ kind: "dispatch", status: "running", summary: "never throws" });
      assert.equal(res, null);
    });
    process.env.AGENT_COMMANDER_TRACE = traceFile;

    // tracePrune keeps at most 2000 events and drops entries older than 7 days.
    const now = Date.now();
    const lines = [];
    for (let i = 0; i < 3; i += 1) {
      lines.push(
        JSON.stringify({
          id: `old-${i}`,
          ts: new Date(now - 8 * 24 * 60 * 60 * 1000 - i * 1000).toISOString(),
          kind: "dispatch",
          from: "c",
          to: "w",
          status: "running",
          summary: "old",
        })
      );
    }
    for (let i = 0; i < 2005; i += 1) {
      lines.push(
        JSON.stringify({
          id: `fresh-${i}`,
          ts: new Date(now - (2004 - i) * 1000).toISOString(),
          kind: "dispatch",
          from: "c",
          to: "w",
          status: "running",
          summary: `fresh ${i}`,
        })
      );
    }
    fs.writeFileSync(traceFile, `${lines.join("\n")}\n`, "utf8");
    const pruned = tracePrune();
    assert.equal(pruned.before, 2008);
    assert.equal(pruned.after, 2000);
    const after = traceReadRecent({ limit: 5000 });
    assert.equal(after.length, 2000);
    assert.equal(after.some((ev) => String(ev.id).startsWith("old-")), false);
    assert.ok(after.some((ev) => ev.id === "fresh-5"));
    assert.ok(after.some((ev) => ev.id === "fresh-2004"));
  } finally {
    if (previous === undefined) delete process.env.AGENT_COMMANDER_TRACE;
    else process.env.AGENT_COMMANDER_TRACE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot keeps historical terminal jobs delivered unless submit is actually pending", () => {
  const now = Date.now();
  const t0 = now - 60_000;
  const at = (offset) => new Date(t0 + offset).toISOString();
  const jobs = [
    {
      key: "hist-done",
      worker: "deepseek",
      conversationId: "conv-hist",
      state: "done",
      createdAt: at(0),
      finishedAt: at(1000),
    },
    {
      key: "hist-observed",
      worker: "gemini-web",
      conversationId: "conv-hist",
      state: "observed",
      createdAt: at(0),
      finishedAt: at(2000),
    },
    {
      key: "hist-expired",
      worker: "codex",
      conversationId: "conv-hist-2",
      state: "expired",
      createdAt: at(0),
      finishedAt: at(3000),
    },
  ];
  const snapshot = buildFlowSnapshot({ jobs, leases: [], inbox: [], traces: [], now });
  assert.deepEqual(snapshot.counts, { running: 0, pendingSubmit: 0, delivered: 3, failed: 0 });
  for (const flow of snapshot.flows) {
    assert.equal(flow.state, "delivered", flow.key);
    assert.equal(flow.meta?.noSubmitRecord, true, flow.key);
  }

  for (const submitState of ["pending", "pending_submit", "queued", "retrying"]) {
    const pendingSnapshot = buildFlowSnapshot({
      jobs: [jobs[0]],
      leases: [],
      inbox: [],
      traces: [
        {
          id: `trc_submit_${submitState}`,
          ts: at(4000),
          kind: "submit",
          from: "deepseek",
          to: "conv-hist",
          jobKey: "hist-done",
          conversationId: "conv-hist",
          status: submitState,
          summary: "通知待入队",
          delivery: { via: "inbox", state: submitState },
        },
      ],
      now,
    });
    assert.equal(pendingSnapshot.flows[0].state, "pendingSubmit", submitState);
    assert.equal(pendingSnapshot.counts.pendingSubmit, 1, submitState);
    assert.equal(pendingSnapshot.flows[0].meta?.noSubmitRecord, undefined, submitState);
  }

  const explicitStatus = buildFlowSnapshot({
    jobs: [
      {
        key: "explicit-pending-submit",
        worker: "gemini-web",
        conversationId: "conv-hist-3",
        state: "pending",
        status: "pending_submit",
        createdAt: at(0),
      },
    ],
    leases: [],
    inbox: [],
    traces: [],
    now,
  });
  assert.equal(explicitStatus.flows[0].state, "pendingSubmit");
});

test("buildFlowSnapshot identifies api_agent roles and treats successful complete/gate events as delivered", () => {
  const now = Date.now();
  const t0 = now - 60_000;
  const at = (offset) => new Date(t0 + offset).toISOString();
  const traces = [
    {
      id: "trc_scout_done",
      ts: at(1000),
      kind: "complete",
      from: "scout",
      to: "commander",
      status: "ok",
      summary: "api_agent scout 完成",
      meta: { role: "scout" },
    },
    {
      id: "trc_reviewer_gate",
      ts: at(2000),
      kind: "gate",
      from: "commander",
      to: "",
      status: "CLEAN",
      summary: "api_agent reviewer 完成",
      meta: { role: "reviewer" },
    },
    {
      id: "trc_judge_warn",
      ts: at(2500),
      kind: "gate",
      from: "commander",
      to: "judge",
      status: "WARN",
      summary: "api_agent judge 警告",
      meta: { role: "judge" },
    },
    {
      id: "trc_ask_done",
      ts: at(3000),
      kind: "complete",
      from: "ask",
      to: "commander",
      status: "OK",
      summary: "api_agent ask 完成",
    },
    {
      id: "trc_judge_dispatch",
      ts: at(4000),
      kind: "dispatch",
      from: "commander",
      to: "judge",
      jobKey: "api-judge-1",
      status: "running",
      summary: "api_agent judge 启动",
      meta: { role: "judge" },
    },
    {
      id: "trc_judge_gate",
      ts: at(5000),
      kind: "gate",
      from: "commander",
      to: "judge",
      jobKey: "api-judge-1",
      status: "PASS",
      summary: "api_agent judge 完成",
      meta: { role: "judge" },
    },
  ];
  const leases = [
    {
      resourceKey: "judge:job",
      worker: "judge",
      conversationId: "conv-judge",
      jobKey: "api-judge-1",
      acquiredAt: at(4000),
      expiresAt: new Date(now + 3_600_000).toISOString(),
    },
  ];
  const snapshot = buildFlowSnapshot({ jobs: [], leases, inbox: [], traces, now });
  const byKey = new Map(snapshot.flows.map((flow) => [flow.key, flow]));
  assert.equal(byKey.get("trc_scout_done").worker, "scout");
  assert.equal(byKey.get("trc_scout_done").state, "delivered");
  assert.equal(byKey.get("trc_reviewer_gate").worker, "reviewer");
  assert.equal(byKey.get("trc_reviewer_gate").state, "delivered");
  assert.equal(byKey.get("trc_judge_warn").worker, "judge");
  assert.equal(byKey.get("trc_judge_warn").state, "delivered");
  assert.equal(byKey.get("trc_ask_done").worker, "ask");
  assert.equal(byKey.get("trc_ask_done").state, "delivered");
  assert.equal(byKey.get("api-judge-1").worker, "judge");
  assert.equal(byKey.get("api-judge-1").state, "delivered");
  assert.equal(snapshot.counts.running, 0);
  assert.equal(snapshot.counts.delivered, 5);

  const unknownWorker = buildFlowSnapshot({
    jobs: [
      {
        key: "api-unknown",
        worker: "unknown",
        conversationId: "conv-api",
        state: "pending",
        createdAt: at(0),
      },
    ],
    leases: [],
    inbox: [],
    traces: [
      {
        id: "trc_api_dispatch",
        ts: at(0),
        kind: "dispatch",
        from: "commander",
        to: "unknown",
        jobKey: "api-unknown",
        status: "running",
        summary: "api_agent scout 启动",
        meta: { role: "scout" },
      },
      {
        id: "trc_api_complete",
        ts: at(1000),
        kind: "complete",
        from: "scout",
        to: "commander",
        jobKey: "api-unknown",
        status: "ok",
        summary: "api_agent scout 完成",
        meta: { role: "scout" },
      },
    ],
    now,
  });
  assert.equal(unknownWorker.flows[0].worker, "scout");
  assert.equal(unknownWorker.flows[0].state, "delivered");
});

test("buildFlowSnapshot exposes supervisors grouped by conversation or submit target", () => {
  const now = Date.now();
  const t0 = now - 120_000;
  const at = (offset) => new Date(t0 + offset).toISOString();
  const env = {
    AGENT_COMMANDER_SUMMARIES_DB: path.join(
      os.tmpdir(),
      `acm-missing-summaries-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
    ),
  };
  const jobs = [
    {
      key: "sup-a-run",
      worker: "deepseek",
      conversationId: "conv-alpha-12345",
      state: "pending",
      createdAt: at(30_000),
    },
    {
      key: "sup-a-done",
      worker: "gemini-web",
      conversationId: "conv-alpha-12345",
      state: "done",
      createdAt: at(0),
      finishedAt: at(10_000),
    },
    {
      key: "sup-a-pending",
      worker: "gemini-web",
      conversationId: "conv-alpha-12345",
      state: "done",
      createdAt: at(0),
      finishedAt: at(20_000),
    },
    {
      key: "sup-b-failed",
      worker: "doubao",
      conversationId: "conv-beta-12345",
      state: "failed",
      createdAt: at(40_000),
      finishedAt: at(45_000),
    },
    {
      key: "sup-b-run",
      worker: "codex",
      conversationId: "conv-beta-12345",
      state: "pending",
      createdAt: at(50_000),
    },
    {
      key: "sup-unassigned",
      worker: "judge",
      state: "done",
      createdAt: at(60_000),
      finishedAt: at(70_000),
    },
  ];
  const leases = [
    {
      resourceKey: "deepseek:a",
      worker: "deepseek",
      conversationId: "conv-alpha-12345",
      jobKey: "sup-a-run",
      acquiredAt: at(32_000),
      expiresAt: new Date(now + 3_600_000).toISOString(),
    },
    {
      resourceKey: "codex:b",
      worker: "codex",
      conversationId: "conv-beta-12345",
      jobKey: "sup-b-run",
      acquiredAt: at(51_000),
      expiresAt: new Date(now + 3_600_000).toISOString(),
    },
  ];
  const inbox = [
    {
      id: "evt-sup-a",
      conversationId: "conv-alpha-12345",
      worker: "gemini-web",
      jobKey: "sup-a-pending",
      status: "ok",
      createdAt: at(20_000),
      deliveredAt: null,
      consumedAt: null,
    },
  ];
  const traces = [
    {
      id: "trc-sup-a-submit",
      ts: at(21_000),
      kind: "submit",
      from: "gemini-web",
      to: "conv-alpha-12345",
      jobKey: "sup-a-pending",
      conversationId: "conv-alpha-12345",
      status: "pending",
      summary: "通知待入队",
      delivery: { via: "inbox", state: "pending" },
    },
  ];
  const snapshot = buildFlowSnapshot({ jobs, leases, inbox, traces, env, now });
  assert.deepEqual(snapshot.supervisors, [
    {
      id: "conv-beta-12345",
      shortId: "conv-bet",
      total: 2,
      running: 1,
      delivered: 0,
      pendingSubmit: 0,
      failed: 1,
      activeLeases: 1,
      workers: ["codex", "doubao"],
      lastTs: t0 + 51_000,
      title: "",
      project: "",
      projectKey: "_unassigned",
    },
    {
      id: "conv-alpha-12345",
      shortId: "conv-alp",
      total: 3,
      running: 1,
      delivered: 1,
      pendingSubmit: 1,
      failed: 0,
      activeLeases: 1,
      workers: ["deepseek", "gemini-web"],
      lastTs: t0 + 32_000,
      title: "",
      project: "",
      projectKey: "_unassigned",
    },
    {
      id: "",
      shortId: "",
      total: 1,
      running: 0,
      delivered: 1,
      pendingSubmit: 0,
      failed: 0,
      activeLeases: 0,
      workers: ["judge"],
      lastTs: t0 + 70_000,
      title: "未归属",
      project: "",
      projectKey: "_unassigned",
    },
  ]);

  // limit truncates flows only; counts and supervisors still reflect all merged flows.
  const limited = buildFlowSnapshot({ jobs, leases, inbox, traces, env, now, limit: 1 });
  assert.equal(limited.flows.length, 1);
  assert.deepEqual(limited.counts, snapshot.counts);
  assert.deepEqual(limited.supervisors, snapshot.supervisors);

  // A submit target is used as supervisor id when the flow has no conversationId.
  const bySubmitTarget = buildFlowSnapshot({
    jobs: [
      {
        key: "sup-submit-target",
        worker: "deepseek",
        state: "done",
        createdAt: at(0),
        finishedAt: at(100),
      },
    ],
    leases: [],
    inbox: [],
    traces: [
      {
        id: "trc-submit-target",
        ts: at(200),
        kind: "submit",
        from: "deepseek",
        to: "conv-target-xyz",
        jobKey: "sup-submit-target",
        status: "pending",
        summary: "通知待入队",
        delivery: { via: "inbox", state: "pending" },
      },
    ],
    env,
    now,
  });
  assert.equal(bySubmitTarget.flows[0].conversationId, "");
  assert.equal(bySubmitTarget.flows[0].submit.target, "conv-target-xyz");
  assert.equal(bySubmitTarget.supervisors.length, 1);
  assert.equal(bySubmitTarget.supervisors[0].id, "conv-target-xyz");
  assert.equal(bySubmitTarget.supervisors[0].pendingSubmit, 1);
});

test("lookupConversationMetaMap parses title/workspace and fails open", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-summaries-"));
  try {
    const dbPath = createSummariesDb(dir, "summaries.db", [
      {
        conversation_id: "conv-title",
        title: "  主会话标题  ",
        preview: "预览不应覆盖标题",
        workspace_uris: JSON.stringify([
          "file:///d%3A/Gemini%20work/agent-commander-mcp/",
        ]),
      },
      {
        conversation_id: "conv-preview",
        title: "",
        preview: "  预览标题  ",
        workspace_uris: JSON.stringify(["file:///d%3A/Gemini%20work/My%20Project/"]),
      },
      {
        conversation_id: "conv-spaces",
        title: "   ",
        preview: "标题为空白时不回退预览",
        workspace_uris: "[]",
      },
      {
        conversation_id: "conv-bad-uri",
        title: "无工作区",
        preview: "",
        workspace_uris: "not-json",
      },
    ]);
    const env = { AGENT_COMMANDER_SUMMARIES_DB: dbPath };
    const map = lookupConversationMetaMap(
      [
        "conv-title",
        "conv-preview",
        "conv-title",
        "",
        "conv-missing",
        "conv-spaces",
        "conv-bad-uri",
      ],
      { env }
    );
    assert.deepEqual(Object.keys(map).sort(), [
      "conv-bad-uri",
      "conv-preview",
      "conv-spaces",
      "conv-title",
    ]);
    assert.deepEqual(map["conv-title"], {
      title: "主会话标题",
      project: "agent-commander-mcp",
      workspacePath: "file:///d:/Gemini work/agent-commander-mcp",
    });
    assert.deepEqual(map["conv-preview"], {
      title: "预览标题",
      project: "My Project",
      workspacePath: "file:///d:/Gemini work/My Project",
    });
    assert.deepEqual(map["conv-spaces"], {
      title: "",
      project: "",
      workspacePath: "",
    });
    assert.deepEqual(map["conv-bad-uri"], {
      title: "无工作区",
      project: "",
      workspacePath: "",
    });

    const missingPath = path.join(dir, "missing.db");
    assert.deepEqual(
      lookupConversationMetaMap(["conv-title"], {
        env: { AGENT_COMMANDER_SUMMARIES_DB: missingPath },
      }),
      {}
    );
    assert.equal(fs.existsSync(missingPath), false);
    assert.deepEqual(
      lookupConversationMetaMap(["conv-title"], {
        env: { AGENT_COMMANDER_SUMMARIES_DB: dir },
      }),
      {}
    );
    const noTablePath = path.join(dir, "no-table.db");
    const noTableDb = new DatabaseSync(noTablePath);
    noTableDb.close();
    assert.deepEqual(
      lookupConversationMetaMap(["conv-title"], {
        env: { AGENT_COMMANDER_SUMMARIES_DB: noTablePath },
      }),
      {}
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lookupConversationMetaMap caches by db path and expires after 5s", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-summaries-cache-"));
  const realNow = Date.now;
  const baseNow = realNow();
  let offset = 0;
  Date.now = () => baseNow + offset;
  try {
    const dbA = createSummariesDb(dir, "a.db", [
      {
        conversation_id: "conv-cache",
        title: "缓存旧标题",
        preview: "",
        workspace_uris: JSON.stringify(["file:///d%3A/Gemini%20work/Project-Old"]),
      },
    ]);
    const dbB = createSummariesDb(dir, "b.db", [
      {
        conversation_id: "conv-cache",
        title: "新库标题",
        preview: "",
        workspace_uris: JSON.stringify(["file:///d%3A/Gemini%20work/Project-New"]),
      },
    ]);
    const envA = { AGENT_COMMANDER_SUMMARIES_DB: dbA };
    const envB = { AGENT_COMMANDER_SUMMARIES_DB: dbB };

    assert.equal(
      lookupConversationMetaMap(["conv-cache"], { env: envA })["conv-cache"].title,
      "缓存旧标题"
    );

    const updateDb = new DatabaseSync(dbA);
    try {
      updateDb
        .prepare(
          "UPDATE conversation_summaries SET title = ?, workspace_uris = ? WHERE conversation_id = ?"
        )
        .run(
          "缓存后更新",
          JSON.stringify(["file:///d%3A/Gemini%20work/Project-Updated"]),
          "conv-cache"
        );
    } finally {
      updateDb.close();
    }
    assert.equal(
      lookupConversationMetaMap(["conv-cache"], { env: envA })["conv-cache"].title,
      "缓存旧标题"
    );

    // Switching env/dbPath invalidates the cache immediately.
    const fromB = lookupConversationMetaMap(["conv-cache"], { env: envB });
    assert.equal(fromB["conv-cache"].title, "新库标题");
    assert.equal(fromB["conv-cache"].project, "Project-New");

    // Switching back re-reads A rather than reusing B's cached entry.
    const fromA = lookupConversationMetaMap(["conv-cache"], { env: envA });
    assert.equal(fromA["conv-cache"].title, "缓存后更新");
    assert.equal(fromA["conv-cache"].project, "Project-Updated");

    // Within the 5s TTL the cached value wins; after 5s it refreshes.
    const updateAgain = new DatabaseSync(dbA);
    try {
      updateAgain
        .prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?")
        .run("TTL 后标题", "conv-cache");
    } finally {
      updateAgain.close();
    }
    assert.equal(
      lookupConversationMetaMap(["conv-cache"], { env: envA })["conv-cache"].title,
      "缓存后更新"
    );
    offset = 5001;
    assert.equal(
      lookupConversationMetaMap(["conv-cache"], { env: envA })["conv-cache"].title,
      "TTL 后标题"
    );
  } finally {
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot enriches supervisors and flows with conversation metadata", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-summaries-flow-"));
  try {
    const dbPath = createSummariesDb(dir, "flow-summaries.db", [
      {
        conversation_id: "conv-alpha",
        title: "Alpha 会话标题",
        preview: "",
        workspace_uris: JSON.stringify(["file:///d%3A/Gemini%20work/Alpha%20Project/"]),
      },
      {
        conversation_id: "conv-target",
        title: "Target 会话标题",
        preview: "",
        workspace_uris: JSON.stringify(["file:///d%3A/Gemini%20work/Target-Project"]),
      },
    ]);
    const env = { AGENT_COMMANDER_SUMMARIES_DB: dbPath };
    const now = Date.now();
    const t0 = now - 60_000;
    const at = (offset) => new Date(t0 + offset).toISOString();
    const jobs = [
      {
        key: "flow-alpha",
        worker: "deepseek",
        conversationId: "conv-alpha",
        state: "done",
        title: "原 flow 标题",
        createdAt: at(0),
        finishedAt: at(1000),
      },
      {
        key: "flow-target",
        worker: "gemini-web",
        state: "done",
        title: "仅 submit 目标",
        createdAt: at(0),
        finishedAt: at(2000),
      },
      {
        key: "flow-unknown",
        worker: "codex",
        conversationId: "conv-unknown",
        state: "done",
        createdAt: at(0),
        finishedAt: at(3000),
      },
      {
        key: "flow-unassigned",
        worker: "judge",
        state: "done",
        createdAt: at(0),
        finishedAt: at(4000),
      },
    ];
    const traces = [
      {
        id: "trc-target-submit",
        ts: at(2500),
        kind: "submit",
        from: "gemini-web",
        to: "conv-target",
        jobKey: "flow-target",
        status: "pending",
        summary: "通知待入队",
        delivery: { via: "inbox", state: "pending" },
      },
    ];
    const snapshot = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces,
      env,
      now,
    });
    assert.equal(snapshot.flows.length, 4);
    assert.deepEqual(Object.keys(snapshot.counts).sort(), [
      "delivered",
      "failed",
      "pendingSubmit",
      "running",
    ]);

    const supervisorById = new Map(snapshot.supervisors.map((item) => [item.id, item]));
    for (const supervisor of snapshot.supervisors) {
      assert.deepEqual(Object.keys(supervisor).sort(), [
        "activeLeases",
        "delivered",
        "failed",
        "id",
        "lastTs",
        "pendingSubmit",
        "project",
        "projectKey",
        "running",
        "shortId",
        "title",
        "total",
        "workers",
      ]);
    }
    assert.equal(supervisorById.get("conv-alpha").title, "Alpha 会话标题");
    assert.equal(supervisorById.get("conv-alpha").project, "Alpha Project");
    assert.equal(supervisorById.get("conv-alpha").projectKey, "alpha project");
    assert.equal(supervisorById.get("conv-target").title, "Target 会话标题");
    assert.equal(supervisorById.get("conv-target").project, "Target-Project");
    assert.equal(supervisorById.get("conv-target").projectKey, "target-project");
    assert.equal(supervisorById.get("conv-unknown").title, "");
    assert.equal(supervisorById.get("conv-unknown").project, "");
    assert.equal(supervisorById.get("conv-unknown").projectKey, "_unassigned");
    assert.equal(supervisorById.get("").title, "未归属");
    assert.equal(supervisorById.get("").project, "");
    assert.equal(supervisorById.get("").projectKey, "_unassigned");

    const flowByKey = new Map(snapshot.flows.map((flow) => [flow.key, flow]));
    for (const flow of snapshot.flows) {
      for (const key of [
        "key",
        "worker",
        "sessionId",
        "conversationId",
        "title",
        "state",
        "startedAt",
        "finishedAt",
        "durationMs",
        "gate",
        "submit",
        "events",
        "supervisorTitle",
        "supervisorProject",
      ]) {
        assert.ok(key in flow, `${flow.key} missing ${key}`);
      }
    }
    assert.equal(flowByKey.get("flow-alpha").title, "原 flow 标题");
    assert.equal(flowByKey.get("flow-alpha").supervisorTitle, "Alpha 会话标题");
    assert.equal(flowByKey.get("flow-alpha").supervisorProject, "Alpha Project");
    assert.equal(flowByKey.get("flow-target").conversationId, "");
    assert.equal(flowByKey.get("flow-target").submit.target, "conv-target");
    assert.equal(flowByKey.get("flow-target").supervisorTitle, "Target 会话标题");
    assert.equal(flowByKey.get("flow-target").supervisorProject, "Target-Project");
    assert.equal(flowByKey.get("flow-unknown").supervisorTitle, "");
    assert.equal(flowByKey.get("flow-unknown").supervisorProject, "");
    assert.equal(flowByKey.get("flow-unassigned").supervisorTitle, "未归属");
    assert.equal(flowByKey.get("flow-unassigned").supervisorProject, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("archive persistence: resolveArchivePath, archiveSessions dedupe, unarchiveSession, corrupt reads and write failure reporting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-archive-persist-"));
  const archiveFile = path.join(dir, "archive.json");
  const env = {
    AGENT_COMMANDER_ARCHIVE: archiveFile,
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  try {
    assert.equal(resolveArchivePath(env), archiveFile);
    const defaultArchivePath = resolveArchivePath({});
    assert.equal(
      defaultArchivePath,
      path.join(os.homedir(), ".gemini", "antigravity-commander", "archive.json")
    );
    assert.ok(defaultArchivePath.endsWith("archive.json"));

    assert.deepEqual(readArchive({ env }), { version: 1, items: [] });

    const flowObj = {
      key: "flow-obj-1",
      worker: "gemini-web",
      sessionId: "sess-obj-1",
      targetId: "target-obj-1",
      conversationId: "conv-1",
      supervisorTitle: "Supervisor One",
      project: "Project Alpha",
      title: "Flow Object One",
      state: "delivered",
      tabClosed: true,
      events: [
        { kind: "dispatch", summary: "dispatch summary" },
        { kind: "complete", summary: "final event summary" },
      ],
    };
    const first = archiveSessions(
      [
        "plain-flow-key",
        flowObj,
        {
          key: "flow-reason-override",
          worker: "deepseek",
          title: "Reason Override",
          reason: "entry_reason",
          summary: "explicit summary",
          events: [{ kind: "complete", summary: "ignored event summary" }],
        },
        {
          key: "flow-title-fallback",
          worker: "codex",
          title: "Title Fallback",
        },
        "plain-flow-key",
        flowObj,
      ],
      { reason: "batch_reason", env }
    );
    assert.equal(first.version, 1);
    assert.equal(first.ok, true);
    assert.equal(first.archivedCount, 4);
    assert.equal(first.items.length, 4);
    assert.deepEqual(first.items.map((item) => item.key).sort(), [
      "flow-obj-1",
      "flow-reason-override",
      "flow-title-fallback",
      "plain-flow-key",
    ]);

    const savedOnDisk = JSON.parse(fs.readFileSync(archiveFile, "utf8"));
    assert.equal(savedOnDisk.version, 1);
    assert.ok(Array.isArray(savedOnDisk.items));
    assert.equal(savedOnDisk.items.length, 4);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp")), []);

    const saved = readArchive({ env });
    assert.equal(saved.version, 1);
    assert.equal(saved.items.length, 4);
    const byKey = new Map(saved.items.map((item) => [item.key, item]));
    for (const item of saved.items) {
      assert.equal(typeof item.archivedAt, "string");
      assert.equal(new Date(item.archivedAt).toISOString(), item.archivedAt);
    }

    const plain = byKey.get("plain-flow-key");
    assert.equal(plain.worker, "unknown");
    assert.equal(plain.sessionId, null);
    assert.equal(plain.targetId, null);
    assert.equal(plain.reason, "batch_reason");
    assert.equal(plain.tabClosed, false);

    const archivedFlow = byKey.get("flow-obj-1");
    assert.equal(archivedFlow.worker, "gemini-web");
    assert.equal(archivedFlow.sessionId, "sess-obj-1");
    assert.equal(archivedFlow.targetId, "target-obj-1");
    assert.equal(archivedFlow.conversationId, "conv-1");
    assert.equal(archivedFlow.supervisorTitle, "Supervisor One");
    assert.equal(archivedFlow.project, "Project Alpha");
    assert.equal(archivedFlow.title, "Flow Object One");
    assert.equal(archivedFlow.state, "delivered");
    assert.equal(archivedFlow.reason, "batch_reason");
    assert.equal(archivedFlow.tabClosed, true);
    assert.equal(archivedFlow.summary, "final event summary");

    const override = byKey.get("flow-reason-override");
    assert.equal(override.reason, "entry_reason");
    assert.equal(override.summary, "explicit summary");

    const fallback = byKey.get("flow-title-fallback");
    assert.equal(fallback.reason, "batch_reason");
    assert.equal(fallback.summary, "Title Fallback");
    assert.equal(fallback.worker, "codex");
    assert.equal(fallback.sessionId, null);
    assert.equal(fallback.targetId, null);
    assert.equal(fallback.tabClosed, false);

    const savedArchivedAt = Object.fromEntries(
      saved.items.map((item) => [item.key, item.archivedAt])
    );

    const second = archiveSessions(
      [
        "plain-flow-key",
        { key: "flow-obj-1", worker: "changed-worker", title: "Changed Title" },
        "brand-new-key",
        "brand-new-key",
      ],
      { env }
    );
    assert.equal(second.version, 1);
    assert.equal(second.ok, true);
    assert.equal(second.archivedCount, 1);
    assert.equal(second.items.length, 5);
    assert.equal(new Set(second.items.map((item) => item.key)).size, 5);

    // Both `{ env }` and a bare env object are accepted by readArchive; this
    // object is valid in both roles so it can never fall back to the real home.
    const afterSecond = readArchive({ ...env, env });
    assert.equal(afterSecond.version, 1);
    assert.equal(afterSecond.items.length, 5);
    const afterByKey = new Map(afterSecond.items.map((item) => [item.key, item]));
    assert.equal(afterByKey.get("plain-flow-key").archivedAt, savedArchivedAt["plain-flow-key"]);
    assert.equal(afterByKey.get("flow-obj-1").archivedAt, savedArchivedAt["flow-obj-1"]);
    assert.equal(afterByKey.get("brand-new-key").reason, "manual");
    assert.equal(afterByKey.get("brand-new-key").worker, "unknown");
    assert.equal(JSON.parse(fs.readFileSync(archiveFile, "utf8")).items.length, 5);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp")), []);

    const emptyIncoming = archiveSessions([], { env });
    assert.equal(emptyIncoming.ok, true);
    assert.equal(emptyIncoming.version, 1);
    assert.equal(emptyIncoming.archivedCount, 0);
    assert.equal(emptyIncoming.items.length, 5);
    const allDuplicate = archiveSessions(["plain-flow-key"], { env });
    assert.equal(allDuplicate.ok, true);
    assert.equal(allDuplicate.archivedCount, 0);
    assert.deepEqual(allDuplicate.items.map((item) => item.key).sort(), [
      "brand-new-key",
      "flow-obj-1",
      "flow-reason-override",
      "flow-title-fallback",
      "plain-flow-key",
    ]);

    assert.equal(unarchiveSession("flow-obj-1", { env }), true);
    const afterUnarchive = readArchive({ env });
    assert.equal(afterUnarchive.items.length, 4);
    assert.equal(afterUnarchive.items.some((item) => item.key === "flow-obj-1"), false);
    assert.equal(unarchiveSession("flow-obj-1", { env }), false);
    assert.equal(unarchiveSession("never-archived", { env }), false);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp")), []);
    const afterUnarchiveOnDisk = JSON.parse(fs.readFileSync(archiveFile, "utf8"));
    assert.equal(afterUnarchiveOnDisk.version, 1);
    assert.equal(afterUnarchiveOnDisk.items.some((item) => item.key === "flow-obj-1"), false);

    const backupPath = `${archiveFile}.corrupt.bak`;
    fs.writeFileSync(archiveFile, "{bad", "utf8");
    const badJson = readArchive({ env });
    assert.deepEqual(badJson, {
      version: 1,
      items: [],
      ok: false,
      error: "archive_corrupt",
      backupPath,
    });
    assert.equal(fs.readFileSync(backupPath, "utf8"), "{bad");
    const fixedBackupTime = new Date("2020-01-01T00:00:00.000Z");
    fs.utimesSync(backupPath, fixedBackupTime, fixedBackupTime);
    assert.deepEqual(readArchive({ env }), badJson);
    assert.ok(
      Math.abs(fs.statSync(backupPath).mtimeMs - fixedBackupTime.getTime()) < 2000,
      "unchanged corrupt content must not rewrite the backup"
    );
    const refusedOverwrite = archiveSessions(["must-not-overwrite"], { env });
    assert.deepEqual(refusedOverwrite, {
      ok: false,
      error: "archive_corrupt",
      version: 1,
      items: [],
      archivedCount: 0,
    });
    assert.equal(fs.readFileSync(archiveFile, "utf8"), "{bad");
    assert.equal(unarchiveSession("whatever", { env }), false);
    assert.equal(fs.readFileSync(archiveFile, "utf8"), "{bad");
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp")), []);

    const invalidStructures = [
      JSON.stringify([{ key: "array-root" }]),
      JSON.stringify({ version: 1, items: "not-array" }),
      JSON.stringify({ version: 1, items: { key: "x" } }),
      JSON.stringify({ version: 2, items: [] }),
      JSON.stringify({ items: [] }),
      "null",
    ];
    for (const raw of invalidStructures) {
      fs.writeFileSync(archiveFile, raw, "utf8");
      const corrupt = readArchive({ env });
      assert.deepEqual(corrupt, {
        version: 1,
        items: [],
        ok: false,
        error: "archive_corrupt",
        backupPath,
      });
      assert.equal(fs.readFileSync(archiveFile, "utf8"), raw);
      assert.equal(fs.readFileSync(backupPath, "utf8"), raw);
      const rejected = archiveSessions([{ key: `no-write-${raw.length}` }], { env });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.error, "archive_corrupt");
      assert.equal(rejected.version, 1);
      assert.equal(rejected.archivedCount, 0);
      assert.equal(fs.readFileSync(archiveFile, "utf8"), raw);
      assert.equal(fs.readFileSync(backupPath, "utf8"), raw);
    }

    const fullItem = {
      worker: "unknown",
      sessionId: null,
      targetId: null,
      conversationId: "",
      supervisorTitle: "",
      project: "",
      title: "dup",
      state: "delivered",
      reason: "manual",
      tabClosed: false,
      archivedAt: "2026-01-01T00:00:00.000Z",
      summary: "dup",
    };
    fs.writeFileSync(
      archiveFile,
      JSON.stringify({
        version: 1,
        items: [
          { ...fullItem, key: "dup-key", title: "first" },
          { ...fullItem, key: "dup-key", title: "second" },
          { ...fullItem, key: "unique-key", title: "only" },
        ],
      }),
      "utf8"
    );
    const deduped = readArchive({ env });
    assert.equal(deduped.version, 1);
    assert.deepEqual(
      deduped.items.map((item) => item.key).sort(),
      ["dup-key", "unique-key"]
    );

    const blockedArchivePath = path.join(dir, "archive-as-directory");
    fs.mkdirSync(blockedArchivePath, { recursive: true });
    const blockedEnv = {
      AGENT_COMMANDER_ARCHIVE: blockedArchivePath,
      AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
    };
    let writeResult;
    assert.doesNotThrow(() => {
      writeResult = archiveSessions(["blocked-key"], { reason: "blocked", env: blockedEnv });
    });
    assert.ok(writeResult && typeof writeResult === "object");
    assert.equal(writeResult.version, 1);
    assert.equal(writeResult.ok, false);
    assert.equal(typeof writeResult.error, "string");
    assert.ok(writeResult.error.length > 0 && writeResult.error.length <= 300);
    assert.ok(Array.isArray(writeResult.items));
    assert.equal(writeResult.archivedCount, 0);
    assert.equal(fs.statSync(blockedArchivePath).isDirectory(), true);

    let removeResult;
    assert.doesNotThrow(() => {
      removeResult = unarchiveSession("blocked-key", { env: blockedEnv });
    });
    assert.equal(removeResult, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic writes retry transient renames, never truncate targets on failure, and redact errors", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-atomic-"));
  const traceFile = path.join(dir, "trace.jsonl");
  const archiveFile = path.join(dir, "archive.json");
  const env = {
    AGENT_COMMANDER_TRACE: traceFile,
    AGENT_COMMANDER_ARCHIVE: archiveFile,
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  const originalRename = fs.renameSync;
  try {
    const firstTrace = traceAppend(
      {
        kind: "dispatch",
        status: "running",
        summary: "first",
        ts: new Date().toISOString(),
      },
      { env }
    );
    assert.ok(firstTrace);
    const traceBefore = fs.readFileSync(traceFile, "utf8");

    const initialArchive = archiveSessions(
      [
        {
          key: "keep-me",
          worker: "deepseek",
          archivedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      { env }
    );
    assert.equal(initialArchive.ok, true);
    const archiveBefore = fs.readFileSync(archiveFile, "utf8");

    let archiveAttempts = 0;
    let traceAttempts = 0;
    fs.renameSync = (from, to) => {
      if (to === archiveFile) {
        archiveAttempts += 1;
        const err = new Error(
          `rename locked ${archiveFile} Bearer abcdef123456789 sk-supersecret12345 ${"x".repeat(500)}`
        );
        err.code = "EPERM";
        throw err;
      }
      if (to === traceFile) {
        traceAttempts += 1;
        const err = new Error(`rename busy ${traceFile}`);
        err.code = "EBUSY";
        throw err;
      }
      return originalRename(from, to);
    };

    const failedArchive = archiveSessions(["new-key"], { env });
    assert.equal(archiveAttempts, 5);
    assert.equal(failedArchive.ok, false);
    assert.equal(failedArchive.version, 1);
    assert.equal(failedArchive.archivedCount, 0);
    assert.deepEqual(failedArchive.items.map((item) => item.key), ["keep-me"]);
    assert.equal(typeof failedArchive.error, "string");
    assert.ok(failedArchive.error.length <= 300);
    assert.match(failedArchive.error, /rename locked/);
    assert.match(failedArchive.error, /Bearer \*\*\*/);
    assert.match(failedArchive.error, /sk-\*\*\*/);
    assert.equal(failedArchive.error.includes("abcdef123456789"), false);
    assert.equal(failedArchive.error.includes("sk-supersecret12345"), false);
    assert.equal(fs.readFileSync(archiveFile, "utf8"), archiveBefore);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

    assert.equal(
      traceAppend(
        { kind: "dispatch", status: "running", summary: "second" },
        { env }
      ),
      null
    );
    assert.equal(traceAttempts, 5);
    assert.equal(fs.readFileSync(traceFile, "utf8"), traceBefore);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

    traceAttempts = 0;
    const pruned = tracePrune({ env, now: Date.now() });
    assert.equal(traceAttempts, 5);
    assert.equal(pruned.before, 1);
    assert.equal(pruned.after, 1);
    assert.equal(typeof pruned.error, "string");
    assert.ok(pruned.error.length <= 300);
    assert.match(pruned.error, /rename busy/);
    assert.equal(fs.readFileSync(traceFile, "utf8"), traceBefore);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

    archiveAttempts = 0;
    fs.renameSync = (from, to) => {
      if (to === archiveFile) {
        archiveAttempts += 1;
        if (archiveAttempts <= 2) {
          const err = new Error("transient busy");
          err.code = "EBUSY";
          throw err;
        }
      }
      return originalRename(from, to);
    };
    const recovered = archiveSessions(["new-key"], { env });
    assert.equal(archiveAttempts, 3);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.archivedCount, 1);
    assert.deepEqual(recovered.items.map((item) => item.key).sort(), [
      "keep-me",
      "new-key",
    ]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(archiveFile, "utf8"))
        .items.map((item) => item.key)
        .sort(),
      ["keep-me", "new-key"]
    );
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

    archiveAttempts = 0;
    fs.renameSync = (from, to) => {
      if (to === archiveFile) {
        archiveAttempts += 1;
        const err = new Error("no space left on device");
        err.code = "ENOSPC";
        throw err;
      }
      return originalRename(from, to);
    };
    const nonRetryable = archiveSessions(["never"], { env });
    assert.equal(archiveAttempts, 1);
    assert.equal(nonRetryable.ok, false);
    assert.equal(nonRetryable.archivedCount, 0);
    assert.match(nonRetryable.error, /no space left on device/);
    assert.deepEqual(nonRetryable.items.map((item) => item.key).sort(), [
      "keep-me",
      "new-key",
    ]);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildArchiveTree groups archived sessions into a sorted supervisor -> worker -> session tree", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-archive-tree-"));
  const env = {
    AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive.json"),
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  try {
    assert.ok(env.AGENT_COMMANDER_ARCHIVE.endsWith("archive.json"));
    const items = [
      {
        key: "a-d-old",
        worker: "deepseek",
        conversationId: "conv-sup-a",
        supervisorTitle: "Supervisor A",
        project: "Project A",
        sessionId: "s-a-d-old",
        targetId: "t-a-d-old",
        title: "A Deepseek Old",
        state: "delivered",
        reason: "manual",
        tabClosed: true,
        archivedAt: "2026-01-01T00:00:02.000Z",
        summary: "a deepseek old",
      },
      {
        key: "a-d-new",
        worker: "deepseek",
        conversationId: "conv-sup-a",
        supervisorTitle: "Supervisor A",
        project: "Project A",
        sessionId: "s-a-d-new",
        targetId: null,
        title: "A Deepseek New",
        state: "failed",
        reason: "tab_closed_done",
        tabClosed: false,
        archivedAt: "2026-01-01T00:00:05.000Z",
        summary: "a deepseek new",
      },
      {
        key: "a-c-3",
        worker: "codex",
        conversationId: "conv-sup-a",
        supervisorTitle: "Supervisor A",
        project: "Project A",
        sessionId: "s-a-c-3",
        targetId: "t-a-c-3",
        title: "A Codex Three",
        state: "delivered",
        reason: "manual",
        tabClosed: true,
        archivedAt: "2026-01-01T00:00:01.000Z",
        summary: "a codex three",
      },
      {
        key: "a-c-2",
        worker: "codex",
        conversationId: "conv-sup-a",
        supervisorTitle: "Supervisor A",
        project: "Project A",
        sessionId: "s-a-c-2",
        targetId: "t-a-c-2",
        title: "A Codex Two",
        state: "delivered",
        reason: "manual",
        tabClosed: true,
        archivedAt: "2026-01-01T00:00:04.000Z",
        summary: "a codex two",
      },
      {
        key: "a-c-1",
        worker: "codex",
        conversationId: "conv-sup-a",
        supervisorTitle: "Supervisor A",
        project: "Project A",
        sessionId: "s-a-c-1",
        targetId: "t-a-c-1",
        title: "A Codex One",
        state: "delivered",
        reason: "manual",
        tabClosed: true,
        archivedAt: "2026-01-01T00:00:04.000Z",
        summary: "a codex one",
      },
      {
        key: "b-1",
        worker: "gemini-web",
        conversationId: "conv-sup-b",
        supervisorTitle: "Supervisor B",
        project: "Project B",
        sessionId: "s-b-1",
        targetId: "t-b-1",
        title: "B One",
        state: "observed",
        reason: "manual",
        tabClosed: true,
        archivedAt: "2026-01-01T00:00:03.000Z",
        summary: "b one",
      },
      {
        key: "b-2",
        conversationId: "conv-sup-b",
        supervisorTitle: "Supervisor B",
        project: "Project B",
        sessionId: null,
        targetId: null,
        title: "B Two",
        state: "delivered",
        reason: "tab_closed_done",
        tabClosed: true,
        archivedAt: "2026-01-01T00:00:03.000Z",
        summary: "b two",
      },
      {
        key: "c-gemini",
        worker: "gemini-web",
        conversationId: "conv-sup-c",
        supervisorTitle: "Supervisor C",
        project: "Project C",
        sessionId: "s-c-gem",
        targetId: null,
        title: "C Gemini",
        state: "delivered",
        reason: "manual",
        tabClosed: false,
        archivedAt: "2026-01-01T00:00:06.000Z",
        summary: "c gemini",
      },
      {
        key: "c-codex",
        worker: "codex",
        conversationId: "conv-sup-c",
        supervisorTitle: "Supervisor C",
        project: "Project C",
        sessionId: "s-c-codex",
        targetId: null,
        title: "C Codex",
        state: "done",
        reason: "manual",
        tabClosed: false,
        archivedAt: "2026-01-01T00:00:07.000Z",
        summary: "c codex",
      },
      {
        key: "u-1",
        worker: "judge",
        conversationId: "",
        supervisorTitle: "",
        project: "",
        sessionId: null,
        targetId: null,
        title: "Unassigned One",
        state: "delivered",
        reason: "manual",
        tabClosed: false,
        archivedAt: "2026-01-01T00:00:08.000Z",
        summary: "unassigned one",
      },
    ];

    const tree = buildArchiveTree(items);
    assert.equal(tree.length, 4);
    assert.deepEqual(
      tree.map((supervisor) => supervisor.id),
      ["conv-sup-a", "conv-sup-b", "conv-sup-c", ""]
    );
    assert.deepEqual(
      tree.map((supervisor) => supervisor.count),
      [5, 2, 2, 1]
    );
    assert.equal(
      tree.reduce((total, supervisor) => total + supervisor.count, 0),
      items.length
    );

    const a = tree[0];
    assert.equal(a.project, "Project A");
    assert.equal(a.title, "Supervisor A");
    assert.equal(a.count, 5);
    assert.deepEqual(a.workers.map((worker) => worker.worker), ["codex", "deepseek"]);
    assert.deepEqual(a.workers.map((worker) => worker.count), [3, 2]);
    assert.deepEqual(
      a.workers[0].sessions.map((session) => session.key),
      ["a-c-1", "a-c-2", "a-c-3"]
    );
    assert.deepEqual(
      a.workers[1].sessions.map((session) => session.key),
      ["a-d-new", "a-d-old"]
    );

    const b = tree[1];
    assert.equal(b.title, "Supervisor B");
    assert.equal(b.project, "Project B");
    assert.equal(b.count, 2);
    assert.deepEqual(b.workers.map((worker) => worker.worker), ["gemini-web", "unknown"]);
    assert.deepEqual(b.workers.map((worker) => worker.count), [1, 1]);
    assert.deepEqual(b.workers[0].sessions.map((session) => session.key), ["b-1"]);
    assert.deepEqual(b.workers[1].sessions.map((session) => session.key), ["b-2"]);

    const c = tree[2];
    assert.equal(c.title, "Supervisor C");
    assert.equal(c.project, "Project C");
    assert.equal(c.count, 2);
    assert.deepEqual(c.workers.map((worker) => worker.worker), ["codex", "gemini-web"]);
    assert.deepEqual(c.workers.map((worker) => worker.count), [1, 1]);
    assert.deepEqual(c.workers[0].sessions.map((session) => session.key), ["c-codex"]);
    assert.deepEqual(c.workers[1].sessions.map((session) => session.key), ["c-gemini"]);

    const unassigned = tree[3];
    assert.equal(unassigned.id, "");
    assert.equal(unassigned.title, "未归属");
    assert.equal(unassigned.project, "");
    assert.equal(unassigned.count, 1);
    assert.deepEqual(unassigned.workers.map((worker) => worker.worker), ["judge"]);

    const expectedSessionKeys = [
      "archivedAt",
      "key",
      "reason",
      "sessionId",
      "state",
      "summary",
      "tabClosed",
      "targetId",
      "title",
    ];
    for (const supervisor of tree) {
      let sessionTotal = 0;
      for (const worker of supervisor.workers) {
        assert.equal(worker.count, worker.sessions.length);
        sessionTotal += worker.count;
        for (const session of worker.sessions) {
          assert.deepEqual(Object.keys(session).sort(), expectedSessionKeys);
        }
      }
      assert.equal(sessionTotal, supervisor.count);
    }

    const newestDeepseek = a.workers[1].sessions[0];
    assert.deepEqual(newestDeepseek, {
      key: "a-d-new",
      sessionId: "s-a-d-new",
      targetId: null,
      title: "A Deepseek New",
      state: "failed",
      reason: "tab_closed_done",
      tabClosed: false,
      archivedAt: "2026-01-01T00:00:05.000Z",
      summary: "a deepseek new",
    });
    const oldDeepseek = a.workers[1].sessions[1];
    assert.equal(oldDeepseek.key, "a-d-old");
    assert.equal(oldDeepseek.sessionId, "s-a-d-old");
    assert.equal(oldDeepseek.targetId, "t-a-d-old");
    assert.equal(oldDeepseek.tabClosed, true);
    assert.equal(oldDeepseek.reason, "manual");
    assert.equal(oldDeepseek.summary, "a deepseek old");
    const bTwo = b.workers[1].sessions[0];
    assert.equal(bTwo.key, "b-2");
    assert.equal(bTwo.sessionId, null);
    assert.equal(bTwo.targetId, null);
    assert.equal(bTwo.reason, "tab_closed_done");
    assert.equal(bTwo.tabClosed, true);

    assert.deepEqual(buildArchiveTree({ items }), tree);
    assert.deepEqual(buildArchiveTree([]), []);
    assert.deepEqual(buildArchiveTree({ items: [] }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot filters archived flows, restores them after unarchive and exposes archive metadata", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-archive-flow-"));
  const env = {
    AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive.json"),
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  try {
    const now = Date.now();
    const t0 = now - 60_000;
    const at = (offset) => new Date(t0 + offset).toISOString();
    const jobs = [
      {
        key: "archived-flow",
        worker: "gemini-web",
        conversationId: "conv-arch",
        sessionId: "chat-arch",
        targetId: "tab-arch",
        title: "Archived Flow",
        state: "delivered",
        createdAt: at(0),
        finishedAt: at(1000),
      },
      {
        key: "live-flow",
        worker: "deepseek",
        conversationId: "conv-live",
        sessionId: "sess-live",
        targetId: "tab-live",
        title: "Live Flow",
        state: "delivered",
        createdAt: at(2000),
        finishedAt: at(3000),
      },
    ];

    const archived = archiveSessions([jobs[0]], { reason: "manual", env });
    assert.equal(archived.archivedCount, 1);
    assert.deepEqual(
      readArchive({ env }).items.map((item) => item.key),
      ["archived-flow"]
    );

    const defaultSnap = buildFlowSnapshot({ jobs, leases: [], inbox: [], traces: [], env, now });
    assert.deepEqual(defaultSnap.flows.map((flow) => flow.key), ["live-flow"]);
    assert.deepEqual(defaultSnap.counts, {
      running: 0,
      pendingSubmit: 0,
      delivered: 1,
      failed: 0,
    });
    assert.deepEqual(defaultSnap.supervisors.map((supervisor) => supervisor.id), ["conv-live"]);
    assert.deepEqual(defaultSnap.archive, {
      count: 1,
      archivableCount: 0,
      keys: ["archived-flow"],
    });
    assert.ok("targetId" in defaultSnap.flows[0]);
    assert.equal(defaultSnap.flows[0].targetId, "tab-live");

    const includeSnap = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces: [],
      env,
      now,
      includeArchived: true,
    });
    assert.deepEqual(includeSnap.flows.map((flow) => flow.key).sort(), [
      "archived-flow",
      "live-flow",
    ]);
    assert.deepEqual(includeSnap.counts, {
      running: 0,
      pendingSubmit: 0,
      delivered: 2,
      failed: 0,
    });
    assert.deepEqual(includeSnap.supervisors.map((supervisor) => supervisor.id).sort(), [
      "conv-arch",
      "conv-live",
    ]);
    assert.deepEqual(includeSnap.archive, {
      count: 1,
      archivableCount: 0,
      keys: ["archived-flow"],
    });
    const includedArchived = includeSnap.flows.find((flow) => flow.key === "archived-flow");
    assert.ok(includedArchived);
    assert.equal(includedArchived.targetId, "tab-arch");

    const geminiJobs = [
      ...jobs,
      {
        key: "live-gemini-closed",
        worker: "gemini-web",
        conversationId: "conv-live-g",
        sessionId: "chat-closed",
        targetId: "tab-closed",
        title: "Closed",
        state: "delivered",
        createdAt: at(4000),
        finishedAt: at(5000),
      },
      {
        key: "live-gemini-open",
        worker: "gemini-web",
        conversationId: "conv-live-g",
        sessionId: "chat-open",
        targetId: "tab-open",
        title: "Open",
        state: "done",
        createdAt: at(4000),
        finishedAt: at(5000),
      },
    ];
    const liveGeminiTabs = [
      { targetId: "tab-open", url: "https://gemini.google.com/u/0/app/chat-open" },
      { targetId: "tab-other", url: "https://gemini.google.com/app/chat-other" },
    ];
    const probed = buildFlowSnapshot({
      jobs: geminiJobs,
      leases: [],
      inbox: [],
      traces: [],
      env,
      now,
      liveGeminiTabs,
    });
    assert.deepEqual(probed.flows.map((flow) => flow.key).sort(), [
      "live-flow",
      "live-gemini-closed",
      "live-gemini-open",
    ]);
    assert.equal(probed.archive.count, 1);
    assert.deepEqual(probed.archive.keys, ["archived-flow"]);
    assert.equal(probed.archive.archivableCount, 1);
    const probedByKey = new Map(probed.flows.map((flow) => [flow.key, flow]));
    assert.equal(probedByKey.get("live-gemini-closed").tabClosed, true);
    assert.equal(probedByKey.get("live-gemini-closed").archivable, true);
    assert.equal(probedByKey.get("live-gemini-closed").archiveReason, "tab_closed_done");
    assert.equal(probedByKey.get("live-gemini-open").tabClosed, false);
    assert.equal(probedByKey.get("live-gemini-open").archivable, false);
    assert.notEqual(probedByKey.get("live-flow").archivable, true);
    assert.notEqual(probedByKey.get("live-flow").tabClosed, true);

    const probedWithArchived = buildFlowSnapshot({
      jobs: geminiJobs,
      leases: [],
      inbox: [],
      traces: [],
      env,
      now,
      liveGeminiTabs,
      includeArchived: true,
    });
    assert.equal(probedWithArchived.archive.count, 1);
    assert.equal(probedWithArchived.archive.archivableCount, 1);
    assert.ok(probedWithArchived.flows.some((flow) => flow.key === "archived-flow"));

    const explicitArchiveItems = [{ key: "live-flow", archivedAt: "2026-01-01T00:00:00.000Z" }];
    const explicitObject = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces: [],
      env,
      now,
      archive: { items: explicitArchiveItems },
    });
    assert.deepEqual(explicitObject.flows.map((flow) => flow.key), ["archived-flow"]);
    assert.equal(explicitObject.archive.count, 1);
    assert.deepEqual(explicitObject.archive.keys, ["live-flow"]);

    const explicitArray = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces: [],
      env,
      now,
      archive: explicitArchiveItems,
    });
    assert.deepEqual(explicitArray.flows.map((flow) => flow.key), ["archived-flow"]);
    assert.deepEqual(explicitArray.archive, explicitObject.archive);

    assert.equal(unarchiveSession("archived-flow", { env }), true);
    const restored = buildFlowSnapshot({ jobs, leases: [], inbox: [], traces: [], env, now });
    assert.deepEqual(restored.flows.map((flow) => flow.key).sort(), [
      "archived-flow",
      "live-flow",
    ]);
    assert.equal(restored.counts.delivered, 2);
    assert.deepEqual(restored.supervisors.map((supervisor) => supervisor.id).sort(), [
      "conv-arch",
      "conv-live",
    ]);
    assert.deepEqual(restored.archive, { count: 0, archivableCount: 0, keys: [] });
    const restoredArchived = restored.flows.find((flow) => flow.key === "archived-flow");
    assert.ok(restoredArchived);
    assert.equal(restoredArchived.targetId, "tab-arch");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot marks closed-tab gemini-web flows archivable only when terminal and probe succeeds", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-archive-gemini-"));
  const env = {
    AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive.json"),
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  try {
    const now = Date.now();
    const t0 = now - 120_000;
    const at = (offset) => new Date(t0 + offset).toISOString();
    const jobs = [
      {
        key: "gem-closed-delivered",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Closed Delivered",
        state: "delivered",
        sessionId: "chat-closed-delivered",
        targetId: "tab-cd",
        createdAt: at(0),
        finishedAt: at(1000),
      },
      {
        key: "gem-closed-done",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Closed Done",
        state: "done",
        sessionId: "chat-closed-done",
        targetId: "tab-cdn",
        createdAt: at(0),
        finishedAt: at(2000),
      },
      {
        key: "gem-closed-failed",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Closed Failed",
        state: "failed",
        sessionId: "chat-closed-failed",
        targetId: "tab-cf",
        createdAt: at(0),
        finishedAt: at(3000),
      },
      {
        key: "gem-closed-observed",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Closed Observed",
        state: "observed",
        sessionId: "chat-closed-observed",
        targetId: "tab-co",
        createdAt: at(0),
        finishedAt: at(3500),
      },
      {
        key: "gem-open-url",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Open URL",
        state: "delivered",
        sessionId: "chat-open-url",
        targetId: "tab-open-url",
        createdAt: at(0),
        finishedAt: at(4000),
      },
      {
        key: "gem-open-target",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Open Target",
        state: "delivered",
        sessionId: null,
        targetId: "tab-active-1",
        createdAt: at(0),
        finishedAt: at(4500),
      },
      {
        key: "gem-url-open",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "URL Open",
        state: "delivered",
        sessionId: "https://gemini.google.com/app/chatX",
        targetId: "tab-url-open-any",
        createdAt: at(0),
        finishedAt: at(5000),
      },
      {
        key: "gem-url-closed",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "URL Closed",
        state: "delivered",
        sessionId: "https://gemini.google.com/app/chatClosedX",
        targetId: "tab-url-closed",
        createdAt: at(0),
        finishedAt: at(5500),
      },
      {
        key: "gem-running-closed",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Running Closed",
        state: "pending",
        sessionId: "chat-running",
        targetId: "tab-running",
        createdAt: at(6000),
      },
      {
        key: "gem-pending-submit-closed",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Pending Submit Closed",
        state: "done",
        sessionId: "chat-pending-submit",
        targetId: "tab-ps",
        createdAt: at(7000),
        finishedAt: at(7500),
      },
      {
        key: "deepseek-closed",
        worker: "deepseek",
        conversationId: "conv-ds",
        title: "Non Gemini",
        state: "delivered",
        sessionId: "chat-closed-delivered",
        targetId: "tab-ds",
        createdAt: at(0),
        finishedAt: at(6000),
      },
      {
        key: "gem-archived-closed",
        worker: "gemini-web",
        conversationId: "conv-gem",
        title: "Archived Closed",
        state: "delivered",
        sessionId: "chat-archived-closed",
        targetId: "tab-ac",
        createdAt: at(0),
        finishedAt: at(6500),
      },
    ];
    const traces = [
      {
        id: "trc-gem-pending-submit",
        ts: at(8000),
        kind: "submit",
        from: "gemini-web",
        to: "conv-gem",
        jobKey: "gem-pending-submit-closed",
        conversationId: "conv-gem",
        status: "pending",
        summary: "通知待入队",
        delivery: { via: "inbox", state: "pending" },
      },
    ];
    const liveGeminiTabs = [
      { targetId: "tab-other", url: "https://gemini.google.com/u/0/app/chat-other" },
      { targetId: "tab-open-url", url: "https://gemini.google.com/u/0/app/chat-open-url" },
      { targetId: "tab-active-1", url: "https://gemini.google.com/app/other-chat" },
      { targetId: "tab-chatX", url: "https://gemini.google.com/u/0/app/chatX" },
    ];
    const archive = {
      items: [{ key: "gem-archived-closed", archivedAt: "2026-01-01T00:00:00.000Z" }],
    };

    const snapshot = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces,
      env,
      now,
      liveGeminiTabs,
      archive,
    });
    assert.equal(snapshot.flows.length, 11);
    assert.equal(
      snapshot.flows.some((flow) => flow.key === "gem-archived-closed"),
      false
    );
    assert.deepEqual(snapshot.counts, {
      running: 1,
      pendingSubmit: 1,
      delivered: 8,
      failed: 1,
    });
    assert.deepEqual(snapshot.archive, {
      count: 1,
      archivableCount: 5,
      keys: ["gem-archived-closed"],
    });
    assert.equal(snapshot.supervisors.find((supervisor) => supervisor.id === "conv-gem").total, 10);
    assert.equal(snapshot.supervisors.find((supervisor) => supervisor.id === "conv-ds").total, 1);

    const byKey = new Map(snapshot.flows.map((flow) => [flow.key, flow]));
    assert.equal(byKey.get("gem-closed-done").state, "delivered");
    assert.equal(byKey.get("gem-closed-failed").state, "failed");
    assert.equal(byKey.get("gem-running-closed").state, "running");
    assert.equal(byKey.get("gem-pending-submit-closed").state, "pendingSubmit");
    assert.equal(byKey.get("gem-closed-delivered").targetId, "tab-cd");

    for (const key of [
      "gem-closed-delivered",
      "gem-closed-done",
      "gem-closed-failed",
      "gem-closed-observed",
      "gem-url-closed",
    ]) {
      const flow = byKey.get(key);
      assert.equal(flow.tabClosed, true, key);
      assert.equal(flow.archivable, true, key);
      assert.equal(flow.archiveReason, "tab_closed_done", key);
    }

    for (const key of [
      "gem-open-url",
      "gem-open-target",
      "gem-url-open",
      "gem-running-closed",
      "gem-pending-submit-closed",
    ]) {
      const flow = byKey.get(key);
      assert.equal(flow.tabClosed, false, key);
      assert.equal(flow.archivable, false, key);
      assert.ok(!flow.archiveReason, `${key} should not carry an archiveReason`);
    }

    const deepseek = byKey.get("deepseek-closed");
    assert.notEqual(deepseek.archivable, true);
    assert.notEqual(deepseek.tabClosed, true);
    assert.ok(!deepseek.archiveReason);
    assert.equal(deepseek.targetId, "tab-ds");

    const withArchived = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces,
      env,
      now,
      liveGeminiTabs,
      archive,
      includeArchived: true,
    });
    assert.equal(withArchived.flows.length, 12);
    assert.ok(withArchived.flows.some((flow) => flow.key === "gem-archived-closed"));
    assert.equal(withArchived.archive.count, 1);
    assert.equal(withArchived.archive.archivableCount, 5);
    assert.equal(
      withArchived.supervisors.find((supervisor) => supervisor.id === "conv-gem").total,
      11
    );

    const withoutArchive = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces,
      env,
      now,
      liveGeminiTabs,
      archive: [],
    });
    assert.equal(withoutArchive.archive.count, 0);
    assert.equal(withoutArchive.archive.archivableCount, 6);

    const emptyProbe = buildFlowSnapshot({
      jobs,
      leases: [],
      inbox: [],
      traces,
      env,
      now,
      liveGeminiTabs: [],
      archive,
    });
    // An empty (but successful) probe means no tab is open: all 8 terminal
    // gemini-web flows qualify, while running/pendingSubmit still do not.
    assert.equal(emptyProbe.archive.archivableCount, 8);
    assert.equal(
      emptyProbe.flows.find((flow) => flow.key === "gem-closed-delivered").archivable,
      true
    );
    assert.equal(
      emptyProbe.flows.find((flow) => flow.key === "gem-running-closed").tabClosed,
      false
    );
    assert.equal(
      emptyProbe.flows.find((flow) => flow.key === "gem-running-closed").archivable,
      false
    );

    for (const liveGeminiTabsValue of [undefined, null]) {
      const opts = {
        jobs,
        leases: [],
        inbox: [],
        traces,
        env,
        now,
        archive,
      };
      if (liveGeminiTabsValue !== undefined) opts.liveGeminiTabs = liveGeminiTabsValue;
      const unprobed = buildFlowSnapshot(opts);
      assert.equal(unprobed.flows.length, 11);
      assert.equal(unprobed.archive.archivableCount, 0);
      for (const flow of unprobed.flows) {
        const label = `${String(liveGeminiTabsValue)}:${flow.key}`;
        assert.notEqual(flow.archivable, true, label);
        assert.notEqual(flow.tabClosed, true, label);
        assert.notEqual(flow.archiveReason, "tab_closed_done", label);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot matches live gemini tabs by Gemini conversation URL, falling back to targetId only without chatId", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-gemini-match-"));
  const env = {
    AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive.json"),
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  try {
    const now = Date.now();
    const t0 = now - 60_000;
    const at = (offset) => new Date(t0 + offset).toISOString();
    const makeJob = (key, sessionId, targetId, state = "delivered") => ({
      key,
      worker: "gemini-web",
      conversationId: "conv-gemini-match",
      title: key,
      state,
      sessionId,
      targetId,
      createdAt: at(0),
      finishedAt: at(1000),
    });
    const inspect = (job, liveGeminiTabs) => {
      const snapshot = buildFlowSnapshot({
        jobs: [job],
        leases: [],
        inbox: [],
        traces: [],
        env,
        now,
        liveGeminiTabs,
      });
      assert.equal(snapshot.flows.length, 1);
      return { flow: snapshot.flows[0], snapshot };
    };
    const expectClosed = (job, tabs, label) => {
      const { flow, snapshot } = inspect(job, tabs);
      assert.equal(flow.tabClosed, true, `${label}: tabClosed`);
      assert.equal(flow.archivable, true, `${label}: archivable`);
      assert.equal(flow.archiveReason, "tab_closed_done", `${label}: archiveReason`);
      assert.equal(snapshot.archive.archivableCount, 1, `${label}: archivableCount`);
    };
    const expectOpen = (job, tabs, label) => {
      const { flow, snapshot } = inspect(job, tabs);
      assert.equal(flow.tabClosed, false, `${label}: tabClosed`);
      assert.equal(flow.archivable, false, `${label}: archivable`);
      assert.equal(flow.archiveReason, undefined, `${label}: archiveReason`);
      assert.equal(snapshot.archive.archivableCount, 0, `${label}: archivableCount`);
    };

    const chatJob = makeJob("chat-flow", "chat-a", "tab-same");

    // a) With a chatId, a matching targetId never keeps a navigated tab open.
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://example.com" }],
      "same targetId on example.com"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://example.com/app/chat-a" }],
      "same targetId on non-Gemini URL with chat path"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/u/0/app/other" }],
      "same targetId on other /u/0 chat"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/app/other" }],
      "same targetId on other chat"
    );

    // b) URL chatId match works even when the targetId differs.
    expectOpen(
      chatJob,
      [{ targetId: "tab-different", url: "https://gemini.google.com/u/1/app/chat-a" }],
      "different targetId with matching /u/1 URL"
    );
    expectOpen(
      chatJob,
      [{ targetId: "tab-different", url: "http://gemini.google.com/app/chat-a" }],
      "different targetId with matching http URL"
    );
    expectOpen(
      chatJob,
      [
        {
          targetId: "tab-different",
          url: "https://gemini.google.com/u/1/app/chat-a?hl=en#bottom",
        },
      ],
      "matching URL with query and hash"
    );

    // c) With a chatId, Gemini root / bare /app pages are not open conversations.
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/" }],
      "Gemini root page"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/app" }],
      "Gemini bare /app"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/u/0/app" }],
      "Gemini bare /u/0/app"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/app/" }],
      "Gemini /app/ without an id"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", chatId: "chat-a", url: "https://gemini.google.com/" }],
      "direct chatId with Gemini root URL"
    );

    // Additional URL and direct-chatId consistency checks.
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "ftp://gemini.google.com/app/chat-a" }],
      "ftp scheme"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com.evil.example/app/chat-a" }],
      "lookalike host"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", url: "https://gemini.google.com/app/chat-a/extra" }],
      "extra path segment"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", chatId: "chat-b", url: "https://gemini.google.com/u/0/app/chat-a" }],
      "direct chatId conflicts with matching URL"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", chatId: "chat-a", url: "https://gemini.google.com/u/0/app/other" }],
      "direct chatId matches flow but URL is another chat"
    );
    expectClosed(
      chatJob,
      [{ targetId: "tab-same", chatId: "chat-a", url: "https://example.com/app/chat-a" }],
      "direct chatId with non-Gemini URL"
    );
    expectOpen(
      chatJob,
      [{ targetId: "tab-same", chatId: "chat-a", url: "https://gemini.google.com/u/0/app/chat-a" }],
      "direct chatId agrees with matching URL"
    );

    // d) Without a chatId, targetId fallback still requires a Gemini conversation page.
    for (const sessionId of [null, "", "   "]) {
      const label = `sessionId=${JSON.stringify(sessionId)}`;
      const fallbackJob = makeJob("fallback-flow", sessionId, "tab-fallback");
      expectOpen(
        fallbackJob,
        [{ targetId: "tab-fallback", url: "https://gemini.google.com/u/0/app/any-chat" }],
        `${label} target match with /u/0 conversation URL`
      );
      expectOpen(
        fallbackJob,
        [{ targetId: "tab-fallback", url: "https://gemini.google.com/app/any-chat" }],
        `${label} target match with /app conversation URL`
      );
      expectClosed(
        fallbackJob,
        [{ targetId: "tab-fallback", url: "https://example.com/app/any-chat" }],
        `${label} target match with non-Gemini URL`
      );
      expectClosed(
        fallbackJob,
        [{ targetId: "tab-fallback", url: "https://gemini.google.com/" }],
        `${label} target match with Gemini root`
      );
      expectClosed(
        fallbackJob,
        [{ targetId: "tab-fallback", url: "https://gemini.google.com/app" }],
        `${label} target match with bare /app`
      );
      expectClosed(
        fallbackJob,
        [{ targetId: "tab-other", url: "https://gemini.google.com/app/any-chat" }],
        `${label} different targetId`
      );
    }

    // Non-terminal states still stay non-archivable even when the tab is gone.
    const running = inspect(makeJob("chat-running", "chat-a", "tab-same", "pending"), [
      { targetId: "tab-same", url: "https://example.com" },
    ]);
    assert.equal(running.flow.tabClosed, false);
    assert.equal(running.flow.archivable, false);
    assert.equal(running.snapshot.archive.archivableCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot never auto-archives gemini-web flows without any tab identity (canJudge safeguard)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-gemini-no-identity-"));
  const env = {
    AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive.json"),
    AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing.db"),
  };
  try {
    const now = Date.now();
    const job = {
      key: "gem-no-identity",
      worker: "gemini-web",
      conversationId: "conv-gem",
      title: "No identity",
      state: "delivered",
      sessionId: null,
      targetId: null,
      createdAt: new Date(now - 60000).toISOString(),
      finishedAt: new Date(now - 30000).toISOString(),
    };
    const snapshot = buildFlowSnapshot({
      jobs: [job],
      leases: [],
      inbox: [],
      traces: [],
      env,
      now,
      liveGeminiTabs: [],
    });
    assert.equal(snapshot.flows.length, 1);
    assert.equal(snapshot.flows[0].tabClosed, false);
    assert.equal(snapshot.flows[0].archivable, false);
    assert.equal(snapshot.archive.archivableCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFlowSnapshot pairs api_agent callId events, filters orphan/zombie dispatches and settled failures", () => {
  const now = Date.now();
  const t0 = now - 60_000;
  const at = (offset) => new Date(t0 + offset).toISOString();
  const oldTs = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const jobs = [
    {
      key: "active-job",
      worker: "opencode",
      conversationId: "conv-active",
      state: "pending",
      createdAt: at(0),
      updatedAt: at(0),
    },
    {
      key: "stale-pending-job",
      worker: "deepseek",
      conversationId: "conv-stale",
      state: "pending",
      createdAt: oldTs,
      updatedAt: oldTs,
    },
    {
      key: "settled-job",
      worker: "opencode",
      conversationId: "conv-settled",
      state: "done",
      createdAt: at(0),
      finishedAt: at(9000),
    },
    {
      key: "real-failed-job",
      worker: "codex",
      conversationId: "conv-failed",
      state: "failed",
      createdAt: at(0),
      finishedAt: at(1000),
    },
  ];
  const traces = [
    {
      id: "trc_scout_dispatch",
      ts: at(0),
      kind: "dispatch",
      from: "commander",
      to: "scout",
      status: "running",
      summary: "api_agent scout 启动",
      meta: { role: "scout", callId: "call-scout-1" },
    },
    {
      id: "trc_scout_complete",
      ts: at(1000),
      kind: "complete",
      from: "scout",
      to: "commander",
      status: "ok",
      summary: "api_agent scout 完成",
      meta: { role: "scout", callId: "call-scout-1" },
    },
    {
      id: "trc_ask_dispatch",
      ts: at(2000),
      kind: "dispatch",
      from: "commander",
      to: "ask",
      status: "running",
      summary: "api_agent ask 启动",
      meta: { role: "ask", callId: "call-ask-1" },
    },
    {
      id: "trc_ask_complete",
      ts: at(3000),
      kind: "complete",
      from: "ask",
      to: "commander",
      status: "ok",
      summary: "api_agent ask 完成",
      meta: { role: "ask", callId: "call-ask-1" },
    },
    {
      id: "trc_legacy_orphan_scout",
      ts: at(4000),
      kind: "dispatch",
      from: "commander",
      to: "scout",
      status: "running",
      summary: "api_agent scout 启动",
      meta: { role: "scout" },
    },
    {
      id: "trc_zombie_dispatch",
      ts: oldTs,
      kind: "dispatch",
      from: "commander",
      to: "deepseek",
      jobKey: "zombie-job",
      status: "running",
      summary: "old trace-only dispatch",
    },
    {
      id: "trc_live_dispatch",
      ts: at(5000),
      kind: "dispatch",
      from: "commander",
      to: "deepseek",
      jobKey: "live-job",
      status: "running",
      summary: "fresh trace-only dispatch",
    },
    {
      id: "trc_settled_dispatch",
      ts: at(0),
      kind: "dispatch",
      from: "commander",
      to: "opencode",
      jobKey: "settled-job",
      status: "running",
      summary: "launch",
    },
    {
      id: "trc_settled_error",
      ts: at(6000),
      kind: "complete",
      from: "opencode",
      to: "commander",
      jobKey: "settled-job",
      status: "error",
      summary: "historical error",
    },
    {
      id: "trc_settled_submit",
      ts: at(9000),
      kind: "submit",
      from: "opencode",
      to: "conv-settled",
      jobKey: "settled-job",
      status: "delivered",
      summary: "notified",
      delivery: { via: "agentapi-wake", state: "delivered" },
    },
    {
      id: "trc_consumed_dispatch",
      ts: at(1000),
      kind: "dispatch",
      from: "commander",
      to: "gemini-web",
      jobKey: "consumed-flow",
      status: "running",
      summary: "launch",
    },
    {
      id: "trc_consumed_timeout",
      ts: at(2000),
      kind: "complete",
      from: "gemini-web",
      to: "commander",
      jobKey: "consumed-flow",
      status: "timeout",
      summary: "historical timeout",
    },
    {
      id: "trc_consumed_submit_delivered",
      ts: at(3000),
      kind: "submit",
      from: "gemini-web",
      to: "conv-consumed",
      jobKey: "consumed-flow",
      status: "delivered",
      summary: "notified",
      delivery: { via: "observe", state: "delivered" },
    },
    {
      id: "trc_consumed_submit_consumed",
      ts: at(4000),
      kind: "submit",
      from: "gemini-web",
      to: "conv-consumed",
      jobKey: "consumed-flow",
      status: "consumed",
      summary: "consumed",
      delivery: { via: "observe", state: "consumed" },
    },
    {
      id: "trc_unresolved_scout",
      ts: at(4500),
      kind: "complete",
      from: "scout",
      to: "commander",
      status: "failed",
      summary: "scout_needs_files_or_pattern",
      meta: { role: "scout" },
    },
  ];
  const snapshot = buildFlowSnapshot({ jobs, leases: [], inbox: [], traces, now });
  const byKey = new Map(snapshot.flows.map((flow) => [flow.key, flow]));

  assert.equal(snapshot.counts.running, 2);
  assert.equal(snapshot.counts.failed, 2);
  assert.equal(snapshot.counts.delivered, 4);
  assert.equal(snapshot.counts.pendingSubmit, 0);
  assert.equal(snapshot.counts.stale, 3);

  const scoutFlow = byKey.get("api:call-scout-1");
  assert.ok(scoutFlow);
  assert.equal(scoutFlow.worker, "scout");
  assert.equal(scoutFlow.state, "delivered");
  assert.equal(scoutFlow.events.length, 2);
  const askFlow = byKey.get("api:call-ask-1");
  assert.ok(askFlow);
  assert.equal(askFlow.worker, "ask");
  assert.equal(askFlow.state, "delivered");
  assert.equal(askFlow.events.length, 2);

  assert.notEqual(byKey.get("trc_legacy_orphan_scout").state, "running");
  assert.equal(byKey.get("trc_legacy_orphan_scout").meta?.stale, true);
  assert.notEqual(byKey.get("zombie-job").state, "running");
  assert.equal(byKey.get("zombie-job").meta?.stale, true);
  assert.notEqual(byKey.get("stale-pending-job").state, "running");
  assert.equal(byKey.get("stale-pending-job").meta?.stale, true);

  assert.equal(byKey.get("active-job").state, "running");
  assert.equal(byKey.get("live-job").state, "running");
  assert.equal(byKey.get("settled-job").state, "delivered");
  assert.equal(byKey.get("consumed-flow").state, "delivered");
  assert.equal(byKey.get("consumed-flow").submit.state, "consumed");
  assert.equal(byKey.get("real-failed-job").state, "failed");
  assert.equal(byKey.get("trc_unresolved_scout").state, "failed");

  // zombieTtlMs is configurable: with a tiny TTL the fresh dispatch expires.
  const tinyTtl = buildFlowSnapshot({
    jobs: [],
    leases: [],
    inbox: [],
    traces: [
      {
        id: "trc_recent_dispatch",
        ts: at(0),
        kind: "dispatch",
        from: "commander",
        to: "deepseek",
        jobKey: "recent-job",
        status: "running",
        summary: "recent",
      },
    ],
    now,
    zombieTtlMs: 1,
  });
  assert.equal(tinyTtl.counts.running, 0);
  assert.equal(tinyTtl.flows[0].state, "stale");
});

test("buildFlowSnapshot ignores previous-round complete/inbox when a reused jobKey starts a new round", () => {
  const now = Date.now();
  const oldBase = now - 120_000;
  const oldAt = (offset) => new Date(oldBase + offset).toISOString();
  const key = "opencode_2#2";
  const historicalTraces = [
    {
      id: "trc_prev_dispatch",
      ts: oldAt(0),
      kind: "dispatch",
      from: "commander",
      to: "opencode",
      jobKey: key,
      status: "running",
      summary: "historical dispatch",
    },
    {
      id: "trc_prev_complete",
      ts: oldAt(1000),
      kind: "complete",
      from: "opencode",
      to: "commander",
      jobKey: key,
      status: "ok",
      summary: "historical complete",
    },
  ];
  const historicalInbox = [
    {
      id: "inb_prev_delivered",
      jobKey: key,
      worker: "opencode",
      conversationId: "conv-prev",
      status: "delivered",
      createdAt: oldAt(2000),
      deliveredAt: oldAt(2500),
      deliveredVia: "agentapi-wake",
    },
  ];

  const newJobCreatedAt = new Date(now - 10_000).toISOString();
  const newDispatchTs = new Date(now - 9_000).toISOString();
  const newCompleteTs = new Date(now - 2_000).toISOString();
  const newJob = {
    key,
    worker: "opencode",
    conversationId: "conv-new",
    state: "pending",
    createdAt: newJobCreatedAt,
    updatedAt: newJobCreatedAt,
  };
  const newDispatch = {
    id: "trc_new_dispatch",
    ts: newDispatchTs,
    kind: "dispatch",
    from: "commander",
    to: "opencode",
    jobKey: key,
    status: "running",
    summary: "new dispatch",
  };

  // New round in flight: old complete + old delivered inbox must not settle it.
  const runningSnap = buildFlowSnapshot({
    jobs: [newJob],
    leases: [],
    inbox: historicalInbox,
    traces: [...historicalTraces, newDispatch],
    now,
  });
  const runningFlow = runningSnap.flows.find((flow) => flow.key === key);
  assert.ok(runningFlow);
  assert.equal(runningFlow.state, "running");
  assert.equal(runningSnap.counts.running, 1);
  assert.equal(runningSnap.counts.delivered, 0);

  // New round completes: a newer complete unblocks it and moves toward delivery.
  const newComplete = {
    id: "trc_new_complete",
    ts: newCompleteTs,
    kind: "complete",
    from: "opencode",
    to: "commander",
    jobKey: key,
    status: "ok",
    summary: "new complete",
  };
  const completedSnap = buildFlowSnapshot({
    jobs: [newJob],
    leases: [],
    inbox: historicalInbox,
    traces: [...historicalTraces, newDispatch, newComplete],
    now,
  });
  const completedFlow = completedSnap.flows.find((flow) => flow.key === key);
  assert.equal(completedFlow.state, "delivered");
  assert.equal(completedSnap.counts.running, 0);
  assert.equal(completedSnap.counts.delivered, 1);

  // A fresh pending-submit inbox for the new round is pendingSubmit until delivered.
  const newInboxPending = {
    id: "inb_new_pending",
    jobKey: key,
    worker: "opencode",
    conversationId: "conv-new",
    status: "pending_submit",
    createdAt: new Date(now - 1_500).toISOString(),
  };
  const pendingSnap = buildFlowSnapshot({
    jobs: [newJob],
    leases: [],
    inbox: [...historicalInbox, newInboxPending],
    traces: [...historicalTraces, newDispatch, newComplete],
    now,
  });
  assert.equal(pendingSnap.flows.find((flow) => flow.key === key).state, "pendingSubmit");

  const newInboxDelivered = {
    ...newInboxPending,
    status: "delivered",
    deliveredAt: new Date(now - 500).toISOString(),
    deliveredVia: "agentapi-wake",
  };
  const deliveredSnap = buildFlowSnapshot({
    jobs: [newJob],
    leases: [],
    inbox: [...historicalInbox, newInboxDelivered],
    traces: [...historicalTraces, newDispatch, newComplete],
    now,
  });
  const deliveredFlow = deliveredSnap.flows.find((flow) => flow.key === key);
  assert.equal(deliveredFlow.state, "delivered");
  assert.equal(deliveredFlow.submit.state, "delivered");
});
