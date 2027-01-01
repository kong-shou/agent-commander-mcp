import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  MAX_MESSAGE_CHARS,
  MAX_MESSAGES,
  aggregateBoards,
  appendBlackboardToPrompt,
  boardJsonPath,
  boardMdPath,
  boardView,
  buildBlackboardSection,
  checkReverts,
  collectBoardDeltas,
  commitBoardDeltas,
  completeWorkerTask,
  ensureGitExclude,
  isMessageFor,
  listMessages,
  markMessagesRead,
  postMessage,
  pruneBoard,
  readBoard,
  rebaselineProtectedFile,
  registerDispatchTask,
  resolveHookStatePath,
  restoreAllReverted,
  restoreProtectedFile,
  updateTask,
  writeBoard,
} from "../adapters/commander-board.mjs";
import {
  analyzeGitArgs,
  buildGuardedEnv,
  resolveRealGit,
  shouldEnableGitGuard,
  spawnGuardedGit,
} from "../adapters/git-guard.mjs";
import { handleToolCall, handleWorkerSend } from "../server.mjs";
import { loadConfig, saveConfig } from "../adapters/commander-config.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REVERT_PREFIX = "[REVERT_DETECTED]";

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function git(repo, args, options = {}) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

function normLower(p) {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const ENV_KEYS = [
  "COMMANDER_BOARD_REGISTRY",
  "COMMANDER_BOARD_HOOK_STATE",
  "COMMANDER_GIT_GUARD",
  "AGENT_COMMANDER_TRACE",
  "AGENT_COMMANDER_JOBS",
  "AGENT_COMMANDER_INBOX",
  "AGENT_COMMANDER_LEASES",
  "AGENT_COMMANDER_CONFIG",
  "ANTIGRAVITY_CONVERSATION_ID",
];

/** Per-test temp dir, isolated board registry + jobs/trace env, restored in finally. */
async function withBoardSandbox(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commander-board-"));
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.COMMANDER_BOARD_REGISTRY = path.join(dir, "board-repos.json");
  process.env.AGENT_COMMANDER_TRACE = path.join(dir, "trace.jsonl");
  process.env.AGENT_COMMANDER_JOBS = path.join(dir, "jobs.json");
  process.env.AGENT_COMMANDER_INBOX = path.join(dir, "inbox.json");
  process.env.AGENT_COMMANDER_LEASES = path.join(dir, "leases.json");
  process.env.AGENT_COMMANDER_CONFIG = path.join(dir, "no-such-config.json");
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.COMMANDER_GIT_GUARD;
  delete process.env.COMMANDER_BOARD_HOOK_STATE;
  try {
    return await fn({ dir, registry: process.env.COMMANDER_BOARD_REGISTRY });
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

/** Create a throwaway git repo under dir with committed legacy.txt + src/a.txt. */
function makeRepo(dir, name = "repo") {
  const repo = path.join(dir, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Commander Board Test"]);
  git(repo, ["config", "user.email", "commander-board@example.test"]);
  // Keep worktree bytes identical to blob bytes so HEAD hashes are deterministic.
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy v1\n", "utf8");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a.txt"), "src a v1\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

function registerOpencode(repo, extra = {}) {
  return registerDispatchTask({
    cwd: repo,
    worker: "opencode",
    jobId: "opencode_1#1",
    adapterJobId: "opencode_1",
    key: "opencode:opencode_1#1",
    claims: ["src"],
    handoff: "契约：src 下只改 a.txt，legacy.txt 是队友 WIP",
    ...extra,
  });
}

function readProtected(repo, rel) {
  return readBoard(repo).protectedFiles.find((p) => p.path === rel);
}

/* -------------------------------------------------------------------------- */
/* 1. exclude + board files                                                   */
/* -------------------------------------------------------------------------- */

test("commander-board: ensureGitExclude is idempotent and .commander stays invisible to git status", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);

    const first = ensureGitExclude(repo);
    assert.equal(first.ok, true);
    assert.equal(first.added, true);
    const second = ensureGitExclude(repo);
    assert.equal(second.ok, true);
    assert.equal(second.added, false);

    const excludeText = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
    const hits = excludeText.split(/\r?\n/).filter((line) => line.trim() === ".commander/");
    assert.equal(hits.length, 1, `expected exactly one .commander/ line:\n${excludeText}`);

    writeBoard(repo, { tasks: [], protectedFiles: [], revertAlerts: [] });
    assert.equal(fs.existsSync(boardJsonPath(repo)), true, "board.json generated");
    assert.equal(fs.existsSync(boardMdPath(repo)), true, "board.md generated");

    fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy dirty\n", "utf8");
    const status = git(repo, ["status", "--porcelain"]);
    assert.equal(status.includes(".commander"), false, `git status leaked .commander:\n${status}`);
    assert.match(status, /^ M legacy\.txt$/m);
    // ensureGitExclude still idempotent after writeBoard re-added it
    assert.equal(ensureGitExclude(repo).added, false);
    const after = fs
      .readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim() === ".commander/");
    assert.equal(after.length, 1);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. board.json schema + board.md                                            */
/* -------------------------------------------------------------------------- */

test("commander-board: board.json has the full schema and board.md is a compact snapshot with rules", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy WIP\n", "utf8");
    fs.writeFileSync(path.join(repo, "notes.md"), "untracked notes\n", "utf8");

    const reg = registerOpencode(repo, {
      title: "改造 src 模块",
      sessionId: "session-abc",
      handoff: "交接：src 下只改 a.txt",
    });
    assert.equal(reg.ok, true);

    const raw = JSON.parse(fs.readFileSync(boardJsonPath(repo), "utf8"));
    assert.equal(raw.repoRoot, repo);
    assert.equal(typeof raw.updatedAt, "string");
    assert.ok(Array.isArray(raw.tasks));
    assert.ok(Array.isArray(raw.protectedFiles));
    assert.ok(Array.isArray(raw.revertAlerts));
    assert.equal(raw.tasks.length, 1);

    const task = raw.tasks[0];
    for (const field of [
      "worker",
      "jobId",
      "sessionId",
      "title",
      "status",
      "startedAt",
      "finishedAt",
      "claims",
      "handoff",
    ]) {
      assert.ok(field in task, `task missing field ${field}`);
    }
    assert.equal(task.worker, "opencode");
    assert.equal(task.jobId, "opencode_1#1");
    assert.equal(task.sessionId, "session-abc");
    assert.equal(task.title, "改造 src 模块");
    assert.equal(task.status, "running");
    assert.equal(typeof task.startedAt, "string");
    assert.equal(task.finishedAt, null);
    assert.deepEqual(task.claims, ["src"]);
    assert.match(task.handoff, /交接/);

    assert.deepEqual(raw.protectedFiles.map((p) => p.path).sort(), ["legacy.txt", "notes.md"]);
    for (const pf of raw.protectedFiles) {
      for (const field of ["path", "sha256", "backupPath", "ownerWorker"]) {
        assert.ok(field in pf, `protectedFile missing field ${field}`);
      }
      assert.equal(pf.ownerWorker, "opencode");
      assert.match(pf.sha256, /^[0-9a-f]{64}$/);
    }

    const md = fs.readFileSync(boardMdPath(repo), "utf8");
    const lineCount = md.split("\n").length;
    assert.ok(lineCount >= 15 && lineCount <= 45, `board.md should be ~15-45 lines, got ${lineCount}`);
    assert.match(md, /opencode/);
    assert.match(md, /claims: src/);
    assert.match(md, /handoff: 交接/);
    assert.match(md, /legacy\.txt/);
    assert.match(md, /checkout/);
    assert.match(md, /restore/);
    assert.match(md, /reset/);
    assert.match(md, /clean/);
    assert.match(md, /\.commander\/board\.md/);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. dirty-file snapshot                                                     */
/* -------------------------------------------------------------------------- */

test("commander-board: registerDispatchTask snapshots dirty files outside claims and skips claimed files", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacyWip = "legacy WIP from another worker\n";
    const notes = "untracked notes\n";
    fs.writeFileSync(path.join(repo, "legacy.txt"), legacyWip, "utf8");
    fs.writeFileSync(path.join(repo, "src", "a.txt"), "src a WIP\n", "utf8");
    fs.writeFileSync(path.join(repo, "notes.md"), notes, "utf8");

    const reg = registerOpencode(repo);
    assert.equal(reg.ok, true);

    const board = readBoard(repo);
    const protectedPaths = board.protectedFiles.map((p) => p.path).sort();
    assert.deepEqual(protectedPaths, ["legacy.txt", "notes.md"]);
    assert.equal(protectedPaths.includes("src/a.txt"), false, "claimed file must not be protected");
    assert.deepEqual(board.tasks.find((t) => t.worker === "opencode").claims, ["src"]);

    for (const [rel, expected] of [
      ["legacy.txt", legacyWip],
      ["notes.md", notes],
    ]) {
      const pf = board.protectedFiles.find((p) => p.path === rel);
      assert.ok(pf, `${rel} should be protected`);
      const source = fs.readFileSync(path.join(repo, rel));
      const backup = fs.readFileSync(path.join(repo, pf.backupPath));
      assert.equal(backup.equals(source), true, `${rel} backup bytes equal source`);
      assert.equal(backup.toString("utf8"), expected);
      assert.equal(pf.sha256, sha256(source), `${rel} sha256 matches source`);
      assert.equal(pf.sha256, sha256(backup), `${rel} sha256 matches backup`);
      assert.equal(pf.ownerWorker, "opencode");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 4. external revert detection + restore                                     */
/* -------------------------------------------------------------------------- */

test("commander-board: external git checkout is detected as a revert, deduped, completed, and restored losslessly", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacyWip = "legacy WIP from another worker\n";
    fs.writeFileSync(path.join(repo, "legacy.txt"), legacyWip, "utf8");
    assert.equal(registerOpencode(repo).ok, true);

    const pf = readProtected(repo, "legacy.txt");
    assert.ok(pf, "legacy.txt should be protected");
    const headHash = sha256(git(repo, ["show", "HEAD:legacy.txt"], { encoding: null }));
    assert.equal(typeof pf.sha256, "string");
    assert.notEqual(pf.sha256, headHash, "backup must differ from HEAD blob");

    // Bypass the guard: raw git reverts the protected worktree file to HEAD.
    git(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), "legacy v1\n");

    const first = checkReverts(repo);
    assert.equal(first.ok, true);
    assert.equal(first.alerts.length, 1);
    const alert = first.alerts[0];
    assert.equal(alert.path, "legacy.txt");
    assert.equal(alert.expectedSha256, pf.sha256, "expected sha equals the backup sha");
    // A checkout back to the committed blob is the unambiguous `reverted_to_head`
    // signal: it must never be re-baselined as "owner progress".
    assert.equal(alert.kind, "reverted_to_head");
    assert.equal(alert.actualSha256, headHash, "actual sha is the HEAD content hash");
    assert.ok(first.banner.includes(REVERT_PREFIX));
    assert.equal(first.newAlerts.length, 1);

    // Calling twice never duplicates the alert.
    const second = checkReverts(repo);
    assert.equal(second.alerts.length, 1);
    assert.equal(second.newAlerts.length, 0);
    assert.ok(second.banner.includes(REVERT_PREFIX));
    assert.equal(readBoard(repo).revertAlerts.length, 1);

    // Completion by adapterJobId marks the task done and still reports the revert.
    const completed = completeWorkerTask({
      worker: "opencode",
      jobId: "opencode_1",
      status: "done",
      cwd: repo,
    });
    assert.equal(completed.ok, true);
    assert.equal(completed.matched, 1);
    assert.equal(completed.alerts.length, 1);
    assert.equal(completed.alerts[0].path, "legacy.txt");
    assert.ok(completed.banner.includes(REVERT_PREFIX));
    const doneTask = readBoard(repo).tasks.find((t) => t.worker === "opencode");
    assert.equal(doneTask.status, "done");
    assert.equal(typeof doneTask.finishedAt, "string");

    // Restore everything that was reverted: WIP comes back, alerts clear.
    const restored = restoreAllReverted({ repoRoot: repo });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.restored, ["legacy.txt"]);
    assert.deepEqual(restored.remainingAlerts, []);
    assert.equal(readBoard(repo).revertAlerts.length, 0);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), legacyWip);
    assert.match(git(repo, ["status", "--porcelain"]), /^ M legacy\.txt$/m);

    // Single-file restore after another revert.
    git(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), "legacy v1\n");
    const single = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" });
    assert.equal(single.ok, true);
    assert.equal(single.restored, true);
    assert.equal(single.path, "legacy.txt");
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), legacyWip);
    assert.match(git(repo, ["status", "--porcelain"]), /^ M legacy\.txt$/m);

    // Corrupt backup: integrity check must refuse to restore.
    const backupAbs = path.join(repo, readProtected(repo, "legacy.txt").backupPath);
    fs.writeFileSync(backupAbs, "corrupted backup bytes\n", "utf8");
    const broken = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" });
    assert.equal(broken.ok, false);
    assert.equal(broken.restored, false);
    assert.equal(broken.reason, "backup_integrity_failed");
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), legacyWip, "target must be unchanged");
  });
});

/* -------------------------------------------------------------------------- */
/* 5. blackboard prompt section                                               */
/* -------------------------------------------------------------------------- */

test("commander-board: buildBlackboardSection lists teammates/protected files/rules; singleLine has no newlines", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      jobId: "deepseek_1#1",
      adapterJobId: "deepseek_1",
      title: "老任务",
      claims: ["legacy.txt"],
      handoff: "先跑测试",
    });
    fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy WIP\n", "utf8");
    fs.writeFileSync(path.join(repo, "notes.md"), "untracked notes\n", "utf8");
    assert.equal(registerOpencode(repo).ok, true);

    const section = buildBlackboardSection({ repoRoot: repo });
    const lines = section.split("\n");
    assert.ok(lines.length >= 3 && lines.length <= 8, `expected 3-8 lines, got ${lines.length}`);
    assert.match(section, /deepseek/);
    assert.match(section, /老任务/);
    assert.match(section, /claims=\[legacy\.txt\]/);
    assert.match(section, /legacy\.txt/);
    assert.match(section, /notes\.md/);
    assert.match(section, /git checkout/);
    assert.match(section, /git restore/);
    assert.match(section, /git reset --hard/);
    assert.match(section, /git clean/);
    assert.match(section, /\.commander\/board\.md/);
    assert.match(section, /开子代理前/);
    assert.match(section, /claims/);

    const single = buildBlackboardSection({ repoRoot: repo, singleLine: true });
    assert.ok(single.length > 0);
    assert.equal(single.includes("\n"), false, "singleLine section must not contain newlines");
    assert.match(single, /\.commander\/board\.md/);
    assert.match(single, /deepseek/);

    // appendBlackboardToPrompt behaviour
    assert.equal(appendBlackboardToPrompt("base prompt", section), `base prompt\n\n${section}`);
    assert.equal(appendBlackboardToPrompt("", section), section);
    assert.equal(appendBlackboardToPrompt("base prompt", ""), "base prompt");
    assert.equal(appendBlackboardToPrompt("base prompt", "   "), "base prompt");
    assert.equal(appendBlackboardToPrompt(undefined, section), section);

    const webJoined = appendBlackboardToPrompt("base prompt", section, { worker: "gemini-web" });
    assert.equal(webJoined.startsWith("base prompt ; "), true, webJoined.slice(0, 40));
    assert.equal(webJoined.includes("\n"), false, "gemini-web append must be single-line");
    assert.equal(webJoined, `base prompt ; ${section.replace(/\s*\n\s*/g, "；")}`);

    const singleJoined = appendBlackboardToPrompt("base", single, { singleLine: true });
    assert.equal(singleJoined, `base ; ${single}`);
    assert.equal(singleJoined.includes("\n"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* 6. worker_send auto-injection                                              */
/* -------------------------------------------------------------------------- */

test("commander-board: worker_send injects [Commander Blackboard], registers claims/handoff, and keeps gemini-web single-line", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);

    // A running teammate task already on the board.
    const teammate = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      jobId: "deepseek_1#1",
      adapterJobId: "deepseek_1",
      title: "老任务",
      claims: ["legacy.txt"],
      handoff: "旧交接",
    });
    assert.equal(teammate.ok, true);
    // Teammate dirty file + a claimed file for the new task.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy WIP from deepseek\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "a.txt"), "src a WIP\n", "utf8");

    let captured = null;
    const fakeWorker = {
      name: "opencode",
      kind: "cli-exec",
      async send(a) {
        captured = a;
        return {
          ok: true,
          sent: true,
          jobId: "opencode_1",
          state: "running",
          cwd: repo,
        };
      },
      async status() {
        return { ok: true, jobId: "opencode_1", state: "running", cwd: repo };
      },
    };
    const fakeWm = {
      arm() {
        throw new Error("wakeManager.arm must not be called for noWake dispatch");
      },
      observe() {},
    };

    const result = await handleWorkerSend(
      {
        worker: "opencode",
        prompt: "do work",
        cwd: repo,
        claims: ["src"],
        handoff: "契约",
        noWake: true,
        conversationId: "test-conv",
      },
      {
        getWorker: () => fakeWorker,
        wakeManager: fakeWm,
        config: {},
        conversationId: "test-conv",
        resolveTransport: async () => ({ ok: false, reason: "test" }),
        detect: async () => [],
      }
    );

    assert.ok(captured, "fake worker send was called");
    assert.match(captured.prompt, /\[Commander Blackboard\]/);
    assert.match(captured.prompt, /\.commander\/board\.md/);
    assert.match(captured.prompt, /deepseek/);
    assert.match(captured.prompt, /legacy\.txt/);
    assert.match(captured.prompt, /git checkout/);
    assert.match(captured.prompt, /claims/);
    assert.ok(captured.prompt.startsWith("do work"), "original prompt stays at the front");

    assert.equal(result.ok, true);
    assert.ok(result.board, "dispatch result should carry board info");
    assert.equal(result.board.blackboardApplied, true);
    assert.equal(result.board.repoRoot, repo);
    assert.equal(typeof result.board.taskId, "string");

    const board = readBoard(repo);
    const newTask = board.tasks.find((t) => t.worker === "opencode");
    assert.ok(newTask, "new opencode task persisted on the board");
    assert.deepEqual(newTask.claims, ["src"]);
    assert.match(newTask.handoff, /契约/);
    assert.equal(newTask.status, "running");
    assert.ok(newTask.jobId && newTask.jobId.startsWith("opencode_1#"), `jobId=${newTask.jobId}`);
    const protectedPaths = board.protectedFiles.map((p) => p.path);
    assert.ok(protectedPaths.includes("legacy.txt"), "teammate dirty file protected");
    assert.equal(protectedPaths.some((p) => p.startsWith("src")), false, "claimed src files not protected");

    // --- gemini-web: single-line blackboard append -------------------------
    let geminiCaptured = null;
    const fakeGemini = {
      name: "gemini-web",
      kind: "browser-cdp",
      async send(a) {
        geminiCaptured = a;
        return {
          ok: true,
          sent: true,
          jobId: "gemini_1",
          state: "running",
          cwd: repo,
        };
      },
      async status() {
        return { ok: true, state: "idle", responseCount: 0, lastResponseTail: "" };
      },
    };

    const geminiResult = await handleWorkerSend(
      {
        worker: "gemini-web",
        prompt: "do ui work",
        cwd: repo,
        claims: ["web"],
        handoff: "页面契约",
        noWake: true,
        conversationId: "test-conv",
      },
      {
        getWorker: () => fakeGemini,
        wakeManager: fakeWm,
        config: {},
        conversationId: "test-conv",
        resolveTransport: async () => ({ ok: false, reason: "test" }),
        detect: async () => [],
      }
    );

    assert.ok(geminiCaptured, "fake gemini-web send was called");
    assert.match(geminiCaptured.prompt, /\[Commander Blackboard\]/);
    const marker = geminiCaptured.prompt.indexOf("[Commander Blackboard]");
    assert.ok(marker >= 0);
    const after = geminiCaptured.prompt.slice(marker);
    assert.equal(after.includes("\n"), false, `gemini-web blackboard suffix must have no bare newline:\n${after}`);
    assert.equal(after.includes("\r"), false);
    // The section still warns about the other teammates / protected files.
    assert.match(after, /deepseek/);
    assert.match(after, /legacy\.txt/);
    assert.match(after, /\.commander\/board\.md/);
    assert.equal(geminiResult.ok, true);
    assert.equal(geminiResult.board.blackboardApplied, true);

    const boardAfterGemini = readBoard(repo);
    const geminiTask = boardAfterGemini.tasks.find((t) => t.worker === "gemini-web");
    assert.ok(geminiTask, "gemini-web task persisted on the board");
    assert.deepEqual(geminiTask.claims, ["web"]);
    assert.match(geminiTask.handoff, /页面契约/);
    assert.ok(boardAfterGemini.tasks.some((t) => t.worker === "deepseek"), "old teammate task still listed");
  });
});

/* -------------------------------------------------------------------------- */
/* 7. git-guard                                                               */
/* -------------------------------------------------------------------------- */

test("git-guard: analyzeGitArgs blocks destructive commands and allows safe ones", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const opts = { cwd: repo };

    const blockedCases = [
      [["restore", "legacy.txt"], opts],
      [["checkout", "--", "legacy.txt"], opts],
      [["checkout", "legacy.txt"], opts], // existing worktree file
      [["reset", "--hard"], opts],
      [["reset", "--hard", "HEAD~1"], opts],
      [["clean", "-f"], opts],
      [["clean", "-fd"], opts],
      [["clean", "-fx"], opts],
      [["-C", repo, "restore", "."], opts],
      [["restore", "."], opts],
      [["checkout", "--", "."], opts],
      [["checkout", "-f", "main"], opts],
      [["clean", "--force"], opts],
      [["reset", "--merge"], opts],
      [["reset", "--keep"], opts],
    ];
    for (const [args, o] of blockedCases) {
      const verdict = analyzeGitArgs(args, o);
      assert.equal(verdict.blocked, true, `expected blocked: git ${args.join(" ")} (${JSON.stringify(verdict)})`);
      assert.equal(typeof verdict.reason, "string");
      assert.ok(verdict.reason.length > 0);
    }

    const allowedCases = [
      [["status", "--short"], opts],
      [["status", "--porcelain"], opts],
      [["diff"], opts],
      [["rev-parse", "HEAD"], opts],
      [["log", "-1", "--oneline"], opts],
      [["checkout", "-b", "newbranch"], opts],
      [["checkout", "main"], opts], // no file named "main" in cwd
      [["reset", "--soft", "HEAD~1"], opts],
      [["add", "legacy.txt"], opts],
      [["commit", "-m", "msg"], opts],
      [["clean", "-n"], opts],
    ];
    for (const [args, o] of allowedCases) {
      const verdict = analyzeGitArgs(args, o);
      assert.equal(verdict.blocked, false, `expected allowed: git ${args.join(" ")} (${JSON.stringify(verdict)})`);
    }
    // Sanity: the "main" target really is not an existing worktree file.
    assert.equal(fs.existsSync(path.join(repo, "main")), false);
    // No subcommand → not blocked.
    assert.equal(analyzeGitArgs([], opts).blocked, false);
  });
});

test("git-guard: shouldEnableGitGuard honours env > config > board state", () => {
  const activeBoard = { tasks: [], protectedFiles: [{ path: "legacy.txt", sha256: "abc" }] };
  const runningBoard = { tasks: [{ status: "running" }], protectedFiles: [] };
  const idleBoard = { tasks: [{ status: "done" }], protectedFiles: [] };

  assert.equal(shouldEnableGitGuard({ config: { board: { gitGuard: false } }, board: activeBoard, env: {} }), false);
  assert.equal(shouldEnableGitGuard({ config: { gitGuard: false }, board: activeBoard, env: {} }), false);
  assert.equal(shouldEnableGitGuard({ config: {}, board: activeBoard, env: { COMMANDER_GIT_GUARD: "0" } }), false);
  assert.equal(shouldEnableGitGuard({ config: {}, board: activeBoard, env: { COMMANDER_GIT_GUARD: "off" } }), false);
  assert.equal(shouldEnableGitGuard({ config: { board: { gitGuard: false } }, board: idleBoard, env: { COMMANDER_GIT_GUARD: "1" } }), true);
  assert.equal(shouldEnableGitGuard({ config: {}, board: activeBoard, env: {} }), true, "protected files enable guard");
  assert.equal(shouldEnableGitGuard({ config: {}, board: runningBoard, env: {} }), true, "running task enables guard");
  assert.equal(shouldEnableGitGuard({ config: {}, board: idleBoard, env: {} }), false, "idle board needs no guard");
  assert.equal(shouldEnableGitGuard({ config: {}, board: null, env: {} }), false);
});

test("git-guard: buildGuardedEnv prepends wrapper to PATH; wrapper blocks destructive git and passes safe git through", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacyWip = "legacy WIP protected\n";
    fs.writeFileSync(path.join(repo, "legacy.txt"), legacyWip, "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    const board = readBoard(repo);
    assert.ok(board.protectedFiles.length > 0);

    const guarded = buildGuardedEnv({
      repoRoot: repo,
      cwd: repo,
      env: process.env,
      config: {},
      board,
    });
    assert.equal(guarded.enabled, true, `reason=${guarded.reason}`);
    assert.equal(typeof guarded.binDir, "string");
    assert.equal(typeof guarded.gitCmdPath, "string");
    assert.equal(fs.existsSync(guarded.gitCmdPath), true);

    const pathKey = Object.keys(guarded.env).find((key) => /^path$/i.test(key));
    assert.ok(pathKey, "guarded env must carry a PATH entry");
    const segments = guarded.env[pathKey].split(path.delimiter);
    assert.equal(normLower(segments[0]), normLower(guarded.binDir), "wrapper binDir must be first on PATH");
    // Input env is not mutated.
    const originalPathKey = Object.keys(process.env).find((key) => /^path$/i.test(key));
    assert.equal(
      normLower(process.env[originalPathKey].split(path.delimiter)[0]) === normLower(guarded.binDir),
      false,
      "buildGuardedEnv must not mutate process.env"
    );

    const run = (args) =>
      spawnGuardedGit(guarded.gitCmdPath, args, {
        cwd: repo,
        env: guarded.env,
        encoding: "utf8",
        timeout: 15000,
      });

    // 1) Destructive command is blocked, target file untouched.
    const blocked = run(["checkout", "--", "legacy.txt"]);
    assert.equal(blocked.error, undefined, `spawn error: ${blocked.error && blocked.error.message}`);
    assert.notEqual(blocked.status, 0, "guarded checkout -- must exit non-zero");
    assert.match(String(blocked.stderr), /BLOCKED/);
    assert.match(String(blocked.stderr), /\.commander\/board\.md/);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), legacyWip, "blocked checkout must not touch the file");

    const blockedRestore = run(["restore", "legacy.txt"]);
    assert.notEqual(blockedRestore.status, 0);
    assert.match(String(blockedRestore.stderr), /BLOCKED/);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), legacyWip);

    const blockedReset = run(["reset", "--hard"]);
    assert.notEqual(blockedReset.status, 0);
    assert.match(String(blockedReset.stderr), /BLOCKED/);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), legacyWip);

    // 2) Safe commands pass through to the real git.
    const status = run(["status", "--porcelain"]);
    assert.equal(status.error, undefined);
    assert.equal(status.status, 0, `status failed: ${status.stderr}`);
    assert.match(String(status.stdout), /legacy\.txt/);
    assert.equal(String(status.stdout).includes(".commander"), false);

    const diff = run(["diff"]);
    assert.equal(diff.error, undefined);
    assert.equal(diff.status, 0, `diff failed: ${diff.stderr}`);
    assert.match(String(diff.stdout), /legacy WIP protected/);

    const rev = run(["rev-parse", "HEAD"]);
    assert.equal(rev.error, undefined);
    assert.equal(rev.status, 0, `rev-parse failed: ${rev.stderr}`);
    assert.match(String(rev.stdout).trim(), /^[0-9a-f]{40}$/);

    const log = run(["log", "-1", "--oneline"]);
    assert.equal(log.status, 0);
    assert.match(String(log.stdout), /init/);

    // 3) Anti-recursion: wrapper resolves a real git outside its own binDir and
    //    running through the guarded env completes promptly (no self-loop).
    const started = Date.now();
    const again = run(["status", "--short"]);
    assert.equal(again.error, undefined, `anti-recursion status error: ${again.error && again.error.message}`);
    assert.equal(again.status, 0);
    assert.ok(Date.now() - started < 15000, "guarded status should not hang");

    const guardDir = path.dirname(guarded.gitCmdPath);
    const real = resolveRealGit({ env: guarded.env, excludeDirs: [guardDir] });
    assert.ok(real, "resolveRealGit should find the real git behind the wrapper");
    assert.notEqual(normLower(real), normLower(guarded.gitCmdPath), "must not resolve to the wrapper itself");
    assert.equal(real.toLowerCase().endsWith("git.cmd"), false, `unexpected wrapper resolution: ${real}`);
  });
});

/* -------------------------------------------------------------------------- */
/* 8. commander_board MCP tool                                                */
/* -------------------------------------------------------------------------- */

test("commander_board MCP actions read/claim/handoff/check_reverts/restore/prune and empty/untracked cases", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);

    // Untracked registry: read-all returns an empty list, never throws.
    const untracked = await handleToolCall("commander_board", { action: "read" });
    assert.equal(untracked.ok, true);
    assert.deepEqual(untracked.boards, []);
    assert.equal(untracked.count, 0);

    // Nonexistent cwd/repo: graceful ok:false with empty arrays.
    const missing = await handleToolCall("commander_board", {
      action: "read",
      cwd: path.join(dir, "does-not-exist"),
    });
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.tasks, []);
    assert.deepEqual(missing.protectedFiles, []);
    assert.deepEqual(missing.revertAlerts, []);

    // Unknown action.
    const unknown = await handleToolCall("commander_board", { action: "wat" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, "unknown_action");

    // claim on an unknown worker/job creates a standalone running task.
    const claimed = await handleToolCall("commander_board", {
      action: "claim",
      cwd: repo,
      worker: "opencode",
      jobId: "job-claim-1",
      title: "认领任务",
      claims: ["src", "./lib\\util.mjs", "../escape"],
    });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.action, "claim");
    assert.equal(claimed.repoRoot, repo);
    assert.equal(claimed.task.worker, "opencode");
    assert.equal(claimed.task.status, "running");
    assert.deepEqual(claimed.task.claims, ["src", "lib/util.mjs"]);
    const taskId = claimed.task.taskId;
    assert.ok(taskId);

    // claim on an existing task by taskId replaces claims.
    const reclaimed = await handleToolCall("commander_board", {
      action: "claim",
      cwd: repo,
      taskId,
      claims: ["src"],
    });
    assert.equal(reclaimed.ok, true);
    assert.deepEqual(reclaimed.task.claims, ["src"]);

    // handoff updates the same task.
    const handed = await handleToolCall("commander_board", {
      action: "handoff",
      cwd: repo,
      taskId,
      handoff: "交接：src 完成，勿动 legacy.txt",
    });
    assert.equal(handed.ok, true);
    assert.equal(handed.action, "handoff");
    assert.match(handed.task.handoff, /交接/);
    assert.equal(handed.task.taskId, taskId);

    // handoff without string is rejected.
    const badHandoff = await handleToolCall("commander_board", { action: "handoff", cwd: repo, taskId });
    assert.equal(badHandoff.ok, false);
    assert.equal(badHandoff.reason, "handoff_required");

    // read with cwd: full board view with markdown.
    const readOne = await handleToolCall("commander_board", { action: "read", cwd: repo });
    assert.equal(readOne.ok, true);
    assert.equal(readOne.repoRoot, repo);
    assert.ok(readOne.tasks.some((t) => t.taskId === taskId && t.handoff.includes("交接")));
    assert.equal(typeof readOne.markdown, "string");
    assert.match(readOne.markdown, /Commander Blackboard/);
    assert.equal(typeof readOne.boardPath, "string");
    assert.equal(typeof readOne.markdownPath, "string");

    // read without cwd: aggregates every tracked board.
    const readAll = await handleToolCall("commander_board", { action: "read" });
    assert.equal(readAll.ok, true);
    assert.ok(Array.isArray(readAll.boards));
    assert.ok(
      readAll.boards.some((b) => normLower(b.repoRoot) === normLower(repo)),
      `boards should include ${repo}: ${JSON.stringify(readAll.boards.map((b) => b.repoRoot))}`
    );
    assert.ok(readAll.count >= 1);

    // Dirty teammate file gets protected by a dispatch registration, then an
    // external checkout triggers check_reverts / restore through the tool.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy WIP for mcp\n", "utf8");
    const reg = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      jobId: "deepseek_9#1",
      adapterJobId: "deepseek_9",
      claims: ["src"],
      handoff: "deepseek 交接",
    });
    assert.equal(reg.ok, true);
    git(repo, ["checkout", "--", "legacy.txt"]);

    const checked = await handleToolCall("commander_board", { action: "check_reverts", cwd: repo });
    assert.equal(checked.ok, true);
    assert.equal(checked.action, "check_reverts");
    assert.equal(checked.reverted, true);
    assert.equal(checked.count, 1);
    assert.equal(checked.alerts.length, 1);
    assert.equal(checked.alerts[0].path, "legacy.txt");
    assert.ok(checked.banner.includes(REVERT_PREFIX));

    // Second check is deduped (no new alerts).
    const checkedAgain = await handleToolCall("commander_board", { action: "check_reverts", repoRoot: repo });
    assert.equal(checkedAgain.alerts.length, 1);
    assert.equal(checkedAgain.newAlerts.length, 0);

    // check_reverts across all tracked repos (no target).
    const checkedAll = await handleToolCall("commander_board", { action: "check_reverts" });
    assert.equal(checkedAll.ok, true);
    assert.equal(checkedAll.reverted, true);
    assert.ok(checkedAll.alerts.some((a) => a.path === "legacy.txt"));

    // restore via MCP. NOTE: pass all:true — handleCommanderBoard("restore")
    // currently throws `ReferenceError: str is not defined` in server.mjs when
    // args.all !== true (lines 394/405); see the bug note in the test report.
    const restored = await handleToolCall("commander_board", { action: "restore", cwd: repo, all: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.action, "restore");
    assert.deepEqual(restored.restored, ["legacy.txt"]);
    assert.deepEqual(restored.failed, []);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), "legacy WIP for mcp\n");
    assert.match(git(repo, ["status", "--porcelain"]), /^ M legacy\.txt$/m);

    const afterRestore = await handleToolCall("commander_board", { action: "check_reverts", cwd: repo });
    assert.equal(afterRestore.reverted, false);
    assert.equal(afterRestore.alerts.length, 0);

    // Complete the deepseek task, then prune finished records via MCP.
    const completed = completeWorkerTask({
      worker: "deepseek",
      jobId: "deepseek_9",
      cwd: repo,
      status: "done",
    });
    assert.equal(completed.matched, 1);
    const pruned = await handleToolCall("commander_board", {
      action: "prune",
      cwd: repo,
      keepDone: 0,
      maxAgeDays: 3650,
    });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.action, "prune");
    assert.ok(pruned.prunedTasks >= 1, `expected at least one pruned task, got ${pruned.prunedTasks}`);
    const readAfterPrune = await handleToolCall("commander_board", { action: "read", cwd: repo });
    assert.equal(readAfterPrune.ok, true);
    assert.ok(
      readAfterPrune.tasks.some((t) => t.taskId === taskId && t.status === "running"),
      "running task must survive prune"
    );
    assert.equal(
      readAfterPrune.tasks.some((t) => t.worker === "deepseek"),
      false,
      "finished deepseek task should be pruned"
    );

    // prune across all tracked repos (no target) also succeeds.
    const prunedAll = await handleToolCall("commander_board", { action: "prune" });
    assert.equal(prunedAll.ok, true);
    assert.equal(typeof prunedAll.prunedTasks, "number");
    assert.ok(Array.isArray(prunedAll.repos) || typeof prunedAll.count === "number");
  });
});

/* -------------------------------------------------------------------------- */
/* 9. adapters/ vs plugin/lib/ mirror consistency                             */
/* -------------------------------------------------------------------------- */

test("commander-board + git-guard: adapters/ and plugin/lib/ copies are byte-identical", () => {
  for (const rel of ["commander-board.mjs", "git-guard.mjs", "commander-config.mjs"]) {
    const adapter = fs.readFileSync(path.join(REPO_ROOT, "adapters", rel));
    const pluginCopy = fs.readFileSync(path.join(REPO_ROOT, "plugin", "lib", rel));
    assert.equal(
      adapter.equals(pluginCopy),
      true,
      `${rel} differs between adapters/ and plugin/lib/ (sha256 ${sha256(adapter)} vs ${sha256(pluginCopy)})`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 10. Hardening regressions (worktree exclude, untracked dirs, baselines...) */
/* -------------------------------------------------------------------------- */

test("commander-board: linked worktree writes exclude to the common git dir so .commander stays untracked", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const wt = path.join(dir, "wt");
    git(repo, ["worktree", "add", "-q", "-b", "wt-test", wt]);
    writeBoard(wt, { tasks: [], protectedFiles: [], revertAlerts: [] });
    assert.equal(fs.existsSync(boardJsonPath(wt)), true);
    const status = git(wt, ["status", "--porcelain"]);
    assert.equal(status.includes(".commander"), false, `worktree status polluted: ${status}`);
    const commonExclude = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
    assert.match(commonExclude, /(^|\n)\.commander\/\s*(\n|$)/);
  });
});

test("commander-board: untracked files inside a brand-new directory are snapshotted and protected", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    fs.mkdirSync(path.join(repo, "newdir"), { recursive: true });
    fs.writeFileSync(path.join(repo, "newdir", "one.txt"), "one\n", "utf8");
    fs.writeFileSync(path.join(repo, "newdir", "two.txt"), "two\n", "utf8");
    const reg = registerOpencode(repo, { claims: ["src"] });
    assert.equal(reg.ok, true);
    const paths = readBoard(repo).protectedFiles.map((p) => p.path).sort();
    assert.deepEqual(paths, ["newdir/one.txt", "newdir/two.txt"]);
    for (const rel of paths) {
      const pf = readProtected(repo, rel);
      assert.equal(fs.existsSync(path.join(repo, pf.backupPath)), true);
      assert.equal(sha256(fs.readFileSync(path.join(repo, rel))), pf.sha256);
    }
  });
});

test("commander-board: a later (unclaimed) dispatch never rebaselines a protected file or clears its alert", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    fs.writeFileSync(path.join(repo, "legacy.txt"), "teammate WIP\n", "utf8");
    const first = registerOpencode(repo);
    assert.equal(first.ok, true);
    const original = readProtected(repo, "legacy.txt");
    const originalSha = original.sha256;
    const originalBackup = original.backupPath;

    // A restore-to-HEAD is a strong revert signal: it must never self-heal.
    git(repo, ["checkout", "--", "legacy.txt"]);
    let check = checkReverts(repo);
    assert.equal(check.reverted, true);
    assert.equal(check.alerts[0].kind, "reverted_to_head");
    assert.equal(check.rebaselinedCount, 0, "reverted_to_head must never be adopted as a baseline");

    // A second worker dispatches without claiming legacy.txt.
    const second = registerDispatchTask({
      cwd: repo,
      worker: "codex",
      jobId: "codex_9#1",
      adapterJobId: "codex_9",
      key: "codex:codex_9#1",
      claims: ["src"],
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.rebaselined, [], "an unclaimed dispatch never adopts content");
    const after = readProtected(repo, "legacy.txt");
    assert.equal(after.sha256, originalSha, "baseline must not be replaced by a later dispatch");
    assert.equal(after.backupPath, originalBackup);
    const board = readBoard(repo);
    assert.equal(board.revertAlerts.length, 1, "alert must survive a new dispatch");
    assert.equal(board.revertAlerts[0].expectedSha256, originalSha);
    assert.equal(board.revertAlerts[0].kind, "reverted_to_head");

    const restored = restoreAllReverted({ repoRoot: repo, all: true });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.restored, ["legacy.txt"]);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), "teammate WIP\n");

    // Even a DIRTY (diverged but unclaimed) protected path is never adopted by a
    // dispatch: only checkReverts' progress self-heal, a claim, or an explicit
    // rebaselineProtectedFile() may move a baseline.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "tampered content\n", "utf8");
    const third = registerDispatchTask({
      cwd: repo,
      worker: "gemini",
      jobId: "gemini_1#1",
      adapterJobId: "gemini_1",
      key: "gemini:gemini_1#1",
      claims: ["src"],
    });
    assert.equal(third.ok, true);
    assert.deepEqual(third.rebaselined, []);
    const stillOriginal = readProtected(repo, "legacy.txt");
    assert.equal(stillOriginal.sha256, originalSha, "dirty unclaimed content must not become a baseline");
    assert.equal(stillOriginal.backupPath, originalBackup);
  });
});

test("commander-board: same sessionId concurrent tasks complete independently; only explicit completion without snapshot defaults to done", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const a = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      sessionId: "S1",
      jobId: "jobA#1",
      adapterJobId: "jobA",
      key: "deepseek:jobA#1",
      claims: ["src"],
    });
    const b = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      sessionId: "S1",
      jobId: "jobB#2",
      adapterJobId: "jobB",
      key: "deepseek:jobB#2",
      claims: ["docs"],
    });
    assert.equal(a.ok && b.ok, true);
    const res = completeWorkerTask({
      worker: "deepseek",
      jobId: "jobA",
      adapterJobId: "jobA",
      sessionId: "S1",
      status: "done",
      repoRoot: repo,
    });
    assert.equal(res.matched, 1, "only the matching job may complete");
    const tasks = readBoard(repo).tasks;
    const byWorkerA = tasks.find((t) => t.adapterJobId === "jobA");
    const byWorkerB = tasks.find((t) => t.adapterJobId === "jobB");
    assert.equal(byWorkerA.status, "done");
    assert.equal(byWorkerB.status, "running");
    // A snapshot with a non-terminal (running) state must not complete anything.
    const running = completeWorkerTask({
      worker: "deepseek",
      jobId: "jobB",
      sessionId: "S1",
      repoRoot: repo,
      snapshot: { state: "running", jobId: "jobB" },
    });
    assert.equal(running.matched, 0);
    assert.equal(readBoard(repo).tasks.find((t) => t.adapterJobId === "jobB").status, "running");
    // Legacy explicit call without status/snapshot still completes the task.
    const explicit = completeWorkerTask({ worker: "deepseek", key: "deepseek:jobB#2", repoRoot: repo });
    assert.equal(explicit.matched, 1);
    assert.equal(readBoard(repo).tasks.find((t) => t.adapterJobId === "jobB").status, "done");
  });
});

test("commander-board: solo clean task produces no [Commander Blackboard] section; finalize migrates backup dir to <jobId>", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const reg = registerOpencode(repo, { claims: ["src"] });
    assert.equal(reg.ok, true);
    // Only the self task exists and no dirty files outside claims → empty.
    assert.equal(buildBlackboardSection({ repoRoot: repo, selfTaskId: reg.task.taskId }), "");

    // Make a dirty file, re-register, then finalize with a jobId → backup dir moves.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "wip\n", "utf8");
    const reg2 = registerOpencode(repo, {
      key: "opencode:opencode_42#7",
      jobId: null,
      adapterJobId: null,
      claims: ["src"],
    });
    assert.equal(reg2.ok, true);
    const before = readProtected(repo, "legacy.txt");
    const { finalizeDispatchTask } = await import("../adapters/commander-board.mjs");
    const fin = finalizeDispatchTask({
      repoRoot: repo,
      taskId: reg2.task.taskId,
      worker: "opencode",
      jobId: "opencode_42#7",
      adapterJobId: "opencode_42",
      key: "opencode:opencode_42#7",
    });
    assert.equal(fin.ok, true);
    const after = readProtected(repo, "legacy.txt");
    assert.match(after.backupPath, /^\.commander\/backups\/opencode_42_7\/legacy\.txt$/);
    assert.notEqual(after.backupPath, before.backupPath);
    assert.equal(fs.existsSync(path.join(repo, after.backupPath)), true);
    assert.equal(sha256(fs.readFileSync(path.join(repo, after.backupPath))), after.sha256);
    assert.equal(fs.existsSync(path.join(repo, before.backupPath)), false);
  });
});

test("git-guard: wildcard, deleted-file, multi-positional and -C checkout paths are blocked", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "inside.js"), "1\n", "utf8");
    for (const args of [
      ["checkout", "HEAD", "src/*.js"],
      ["checkout", "HEAD", "deleted.js"],
      ["checkout", "deleted.js"],
      ["-C", "sub", "checkout", "HEAD", "inside.js"],
      ["-Csub", "checkout", "HEAD", "inside.js"],
    ]) {
      const verdict = analyzeGitArgs(args, { cwd: repo });
      assert.equal(verdict.blocked, true, `expected blocked: ${args.join(" ")}`);
    }
    assert.equal(analyzeGitArgs(["checkout", "main"], { cwd: repo }).blocked, false);
    assert.equal(analyzeGitArgs(["checkout", "-b", "feature/x"], { cwd: repo }).blocked, false);
  });
});

test("config: board.* survives save/load validation (gitGuard/registryPath/retention)", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const file = path.join(dir, "config.json");
    const env = { ...process.env, AGENT_COMMANDER_CONFIG: file };
    saveConfig(
      {
        board: {
          gitGuard: false,
          registryPath: path.join(dir, "custom-registry.json"),
          backupRetentionDays: 3,
          maxBackups: 5,
          keepDone: 2,
          staleRunningDays: 4,
        },
      },
      { env }
    );
    const cfg = loadConfig(env);
    assert.equal(cfg.board.gitGuard, false);
    assert.equal(cfg.board.registryPath, path.join(dir, "custom-registry.json"));
    assert.equal(cfg.board.backupRetentionDays, 3);
    assert.equal(cfg.board.maxBackups, 5);
    assert.equal(cfg.board.keepDone, 2);
    assert.equal(cfg.board.staleRunningDays, 4);
    await assert.doesNotReject(async () => saveConfig({ board: { gitGuard: null } }, { env }));
    assert.equal(loadConfig(env).board.gitGuard, null);
    await assert.rejects(async () => saveConfig({ board: { gitGuard: "yes" } }, { env }), /board\.gitGuard/);
  });
});

test("worker_wait timeout snapshot (still running) does not complete the board task", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const reg = registerDispatchTask({
      cwd: repo,
      worker: "opencode",
      jobId: "opencode_9#1",
      adapterJobId: "opencode_9",
      key: "opencode:opencode_9#1",
      claims: ["src"],
    });
    assert.equal(reg.ok, true);
    const fakeWorker = {
      name: "opencode",
      kind: "cli-exec",
      async status() {
        return { worker: "opencode", ok: true, jobId: "opencode_9", state: "running", stdout: "" };
      },
    };
    const waited = await handleToolCall(
      "worker_wait",
      { worker: "opencode", jobId: "opencode_9", timeoutMs: 350, pollMs: 50 },
      { getWorker: () => fakeWorker }
    );
    assert.equal(waited.done, false);
    const task = readBoard(repo).tasks.find((t) => t.adapterJobId === "opencode_9");
    assert.equal(task.status, "running", `timeout must not complete the task: ${JSON.stringify(waited)}`);
    assert.equal(task.finishedAt, null);
  });
});

/* -------------------------------------------------------------------------- */
/* 12. Inter-agent message channel + native-hook board deltas                 */
/* -------------------------------------------------------------------------- */

test("commander-board: message channel post/list/markRead, rendering, limits and aggregate", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const resolvedRepo = path.resolve(repo);
    const initial = readBoard(repo);
    assert.deepEqual(initial.messages, [], "fresh board exposes an empty messages[]");

    // Validation: empty/whitespace text is rejected with no board write.
    assert.equal(fs.existsSync(boardJsonPath(repo)), false, "fresh repo has no board.json yet");
    const rejected = postMessage({ cwd: repo, text: "   " });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "text_required");
    assert.equal(fs.existsSync(boardJsonPath(repo)), false, "rejected post must not create board.json");

    const posted = postMessage({
      cwd: repo,
      from: "deepseek",
      kind: "warning",
      text: "legacy.txt 是队友 WIP，勿回滚\n第二行",
    });
    assert.equal(posted.ok, true);
    assert.equal(posted.repoRoot, resolvedRepo);
    const message = posted.message;
    assert.match(message.id, /^msg_/);
    assert.equal(message.from, "deepseek");
    assert.equal(message.to, "*", "to defaults to broadcast");
    assert.equal(message.kind, "warning");
    assert.match(message.text, /legacy\.txt 是队友 WIP/);
    assert.equal(typeof message.createdAt, "string");
    assert.ok(!Number.isNaN(Date.parse(message.createdAt)));
    assert.deepEqual(message.readBy, []);

    const rawBoard = JSON.parse(fs.readFileSync(boardJsonPath(repo), "utf8"));
    assert.equal(rawBoard.messages.length, 1);
    assert.equal(rawBoard.messages[0].id, message.id);
    const md = fs.readFileSync(boardMdPath(repo), "utf8");
    assert.match(md, /## Messages \(recent\)/);
    assert.match(md, /\[warning\] deepseek → \*: legacy\.txt 是队友 WIP，勿回滚 第二行/);
    const gitStatus = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    assert.equal(gitStatus.trim(), "", ".commander stays invisible to git status");

    // Direct message + invalid kind falls back to note.
    const direct = postMessage({
      cwd: repo,
      from: "opencode",
      to: "commander",
      kind: "contract",
      text: "给 commander 的契约",
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.message.to, "commander");
    const fallbackKind = postMessage({
      cwd: repo,
      from: "deepseek",
      to: "opencode",
      kind: "bogus-kind",
      text: "只给 opencode",
    });
    assert.equal(fallbackKind.ok, true);
    assert.equal(fallbackKind.message.kind, "note");
    assert.equal(fallbackKind.message.to, "opencode");

    // isMessageFor: broadcast reaches everyone, direct only the named endpoint.
    assert.equal(isMessageFor(message, "commander"), true);
    assert.equal(isMessageFor(message, "opencode"), true);
    assert.equal(isMessageFor(direct.message, "commander"), true);
    assert.equal(isMessageFor(direct.message, "opencode"), false);
    assert.equal(isMessageFor({ to: "deepseek, opencode" }, "opencode"), true);
    assert.equal(isMessageFor({ to: "deepseek" }, ""), false);

    // listMessages filters by addressed endpoint; unreadOnly defaults to true.
    const forCommander = listMessages({ cwd: repo, reader: "commander" });
    assert.equal(forCommander.ok, true);
    assert.equal(forCommander.repoRoot, resolvedRepo);
    assert.equal(forCommander.reader, "commander");
    assert.equal(forCommander.count, 2, "broadcast + direct message");
    assert.equal(forCommander.unreadCount, 2);
    assert.ok(forCommander.messages.every((m) => m.repoRoot === resolvedRepo));
    assert.deepEqual(
      forCommander.messages.map((m) => m.text),
      ["legacy.txt 是队友 WIP，勿回滚\n第二行", "给 commander 的契约"]
    );
    const forOpencode = listMessages({ cwd: repo, reader: "opencode" });
    assert.equal(forOpencode.count, 2, "broadcast + direct-to-opencode");
    assert.ok(forOpencode.messages.some((m) => m.text === "只给 opencode"));

    // markReadFor marks the returned messages read for that endpoint.
    const marked = listMessages({ cwd: repo, reader: "commander", markReadFor: "commander" });
    assert.deepEqual(marked.markedFor, ["commander"]);
    assert.ok(marked.messages.every((m) => m.readBy.includes("commander")));
    assert.equal(listMessages({ cwd: repo, reader: "commander" }).count, 0, "no unread left");
    const allForCommander = listMessages({ cwd: repo, reader: "commander", unreadOnly: false });
    assert.equal(allForCommander.count, 2);
    assert.equal(allForCommander.unreadCount, 0);
    assert.ok(allForCommander.messages.every((m) => m.readBy.includes("commander")));
    // Other endpoints' readBy is untouched.
    const opencodeAfter = listMessages({ cwd: repo, reader: "opencode", unreadOnly: false });
    assert.equal(opencodeAfter.count, 2, "broadcast + direct-to-opencode; commander's direct message is not in opencode's inbox");
    assert.deepEqual(
      opencodeAfter.messages.find((m) => m.text === "只给 opencode").readBy,
      [],
      "opencode's own direct message stays unread"
    );

    // Kind filter + limit (most recent N).
    const warnings = listMessages({ cwd: repo, reader: "commander", unreadOnly: false, kind: "warning" });
    assert.equal(warnings.count, 1);
    assert.equal(warnings.messages[0].kind, "warning");
    postMessage({ cwd: repo, from: "deepseek", to: "*", text: "广播 3" });
    postMessage({ cwd: repo, from: "deepseek", to: "*", text: "广播 4" });
    const limited = listMessages({ cwd: repo, reader: "commander", limit: 2 });
    assert.equal(limited.count, 2);
    assert.deepEqual(
      limited.messages.map((m) => m.text),
      ["广播 3", "广播 4"]
    );
    // limit + markReadFor marks only the returned messages.
    listMessages({ cwd: repo, reader: "commander", limit: 1, markReadFor: "commander" });
    const remainingUnread = listMessages({ cwd: repo, reader: "commander" });
    assert.deepEqual(
      remainingUnread.messages.map((m) => m.text),
      ["广播 3"]
    );

    // markMessagesRead by explicit ids marks just those ids for that endpoint.
    const ids = readBoard(repo)
      .messages.slice(-3)
      .filter((m) => isMessageFor(m, "commander"))
      .map((m) => m.id);
    const byId = markMessagesRead({ cwd: repo, reader: "commander", ids });
    assert.equal(byId.ok, true);
    assert.equal(byId.marked, 1, "only 广播 3 was still unread for commander among those ids");
    assert.equal(listMessages({ cwd: repo, reader: "commander" }).count, 0);

    // Aggregate views carry messages[] with repoRoot and counts.messages.
    const view = boardView(repo);
    assert.equal(view.messages.length, readBoard(repo).messages.length);
    const aggregate = aggregateBoards();
    assert.ok(aggregate.messages.length >= 5);
    assert.ok(aggregate.messages.every((m) => m.repoRoot === resolvedRepo));
    assert.equal(aggregate.counts.messages, aggregate.messages.length);
    const aggBoard = aggregate.boards.find((b) => b.repoRoot === resolvedRepo);
    assert.equal(aggBoard.counts.messages, aggBoard.messages.length);
    assert.equal(aggBoard.messages.length, aggregate.messages.length);

    // Board-level cap and text truncation prevent unbounded growth.
    const many = Array.from({ length: MAX_MESSAGES + 7 }, (_, i) => ({
      from: "deepseek",
      to: "*",
      kind: "note",
      text: `bulk-${i}`,
      createdAt: new Date().toISOString(),
    }));
    const capped = writeBoard(repo, { ...readBoard(repo), messages: many });
    assert.equal(capped.messages.length, MAX_MESSAGES);
    assert.equal(capped.messages[0].text, "bulk-7", "oldest messages are dropped");
    assert.equal(capped.messages[capped.messages.length - 1].text, `bulk-${MAX_MESSAGES + 6}`);
    const long = postMessage({ cwd: repo, text: "x".repeat(MAX_MESSAGE_CHARS + 80) });
    assert.equal(long.ok, true);
    assert.equal(long.message.text.length, MAX_MESSAGE_CHARS);
    assert.equal(readBoard(repo).messages.length, MAX_MESSAGES);
  });
});

test("commander-board: collectBoardDeltas injects unread messages + active claims incrementally and marks read only on commit", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const statePath = resolveHookStatePath();
    assert.equal(fs.existsSync(statePath), false);

    const reg = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      jobId: "deepseek_1#1",
      adapterJobId: "deepseek_1",
      title: "后端任务",
      claims: ["src"],
      handoff: "契约 v1",
    });
    assert.equal(reg.ok, true);
    postMessage({ cwd: repo, from: "deepseek", to: "*", kind: "contract", text: "广播：接口字段已定" });
    postMessage({ cwd: repo, from: "deepseek", to: "commander", kind: "handoff", text: "直接给 commander 的交接" });
    postMessage({ cwd: repo, from: "deepseek", to: "opencode", kind: "note", text: "只给 opencode 的消息" });

    // commit:false must not write anything.
    const boardBefore = fs.readFileSync(boardJsonPath(repo), "utf8");
    const preview = collectBoardDeltas({ worker: "commander", commit: false });
    assert.equal(preview.ok, true);
    assert.equal(preview.changed, true);
    assert.equal(preview.unreadCount, 2, "broadcast + direct message addressed to commander");
    assert.equal(preview.newClaimCount, 1, "first scan records the active claim baseline");
    assert.equal(preview.newAlertCount, 0);
    assert.equal(preview.releasedCount, 0);
    assert.equal(preview.repos.length, 1);
    assert.equal(preview.repos[0].repoRoot, path.resolve(repo));
    assert.match(preview.text, /^<commander_board_delta>[\s\S]*<\/commander_board_delta>$/);
    assert.match(preview.text, /广播：接口字段已定/);
    assert.match(preview.text, /直接给 commander 的交接/);
    assert.doesNotMatch(preview.text, /只给 opencode 的消息/, "messages for another endpoint are excluded");
    assert.match(preview.text, /- new: deepseek \[后端任务\] claims=\[src\] handoff: 契约 v1/);
    assert.equal(fs.readFileSync(boardJsonPath(repo), "utf8"), boardBefore, "commit:false must not write board.json");
    assert.equal(fs.existsSync(statePath), false, "commit:false must not write hook state");
    assert.deepEqual(
      readBoard(repo).messages.find((m) => /直接给 commander/.test(m.text)).readBy,
      [],
      "preview leaves messages unread"
    );

    // Explicit commit marks unread messages read and persists claim/alert state.
    const commit = commitBoardDeltas(preview);
    assert.equal(commit.ok, true);
    assert.equal(commit.committed, true);
    assert.equal(commit.marked, 2);
    assert.deepEqual(commit.repos, [path.resolve(repo)]);
    assert.equal(fs.existsSync(statePath), true);
    let board = readBoard(repo);
    const forCommander = board.messages.filter((m) => isMessageFor(m, "commander"));
    assert.equal(forCommander.length, 2);
    assert.ok(forCommander.every((m) => m.readBy.includes("commander")));
    const onlyOpencode = board.messages.find((m) => /只给 opencode/.test(m.text));
    assert.deepEqual(onlyOpencode.readBy, [], "other endpoints' messages are untouched");
    assert.equal(commitBoardDeltas(preview).committed, false, "double commit is a no-op");

    // Same scan again: zero delta, zero side effects.
    const stateBefore = fs.readFileSync(statePath, "utf8");
    const boardBefore2 = fs.readFileSync(boardJsonPath(repo), "utf8");
    const again = collectBoardDeltas({ worker: "commander", commit: false });
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
    assert.equal(again.text, "");
    assert.equal(again.unreadCount, 0);
    assert.equal(again.newClaimCount, 0);
    assert.equal(again.repos.length, 0);
    assert.equal(fs.readFileSync(statePath, "utf8"), stateBefore, "state untouched when nothing is new");
    assert.equal(fs.readFileSync(boardJsonPath(repo), "utf8"), boardBefore2, "board untouched when nothing is new");

    // Default commit:true marks read immediately; the next call is silent.
    postMessage({ cwd: repo, from: "opencode", to: "commander", kind: "warning", text: "新警告：测试挂了" });
    const auto = collectBoardDeltas({ worker: "commander" });
    assert.equal(auto.changed, true);
    assert.equal(auto.commit.committed, true);
    assert.equal(auto.commit.marked, 1);
    assert.match(auto.text, /新警告：测试挂了/);
    board = readBoard(repo);
    assert.ok(board.messages.find((m) => /新警告/.test(m.text)).readBy.includes("commander"));
    assert.equal(collectBoardDeltas({ worker: "commander" }).changed, false);

    // Claim change is reported as "changed" and only once.
    const taskId = reg.task.taskId;
    const changedTask = updateTask({ repoRoot: repo, taskId, claims: ["src", "test"] });
    assert.equal(changedTask.ok, true);
    const claimDelta = collectBoardDeltas({ worker: "commander" });
    assert.equal(claimDelta.newClaimCount, 1);
    assert.equal(claimDelta.releasedCount, 0);
    assert.match(claimDelta.text, /- changed: deepseek \[后端任务\] claims=\[src, test\]/);
    assert.equal(collectBoardDeltas({ worker: "commander" }).changed, false);

    // Finished/removed tasks release their active claims once.
    const doneBoard = readBoard(repo);
    doneBoard.tasks.find((t) => t.taskId === taskId).status = "done";
    writeBoard(repo, doneBoard);
    const releaseDelta = collectBoardDeltas({ worker: "commander" });
    assert.equal(releaseDelta.releasedCount, 1);
    assert.equal(releaseDelta.newClaimCount, 0);
    assert.match(releaseDelta.text, /- released: deepseek \[后端任务\] claims=\[src, test\]/);
    assert.equal(collectBoardDeltas({ worker: "commander" }).changed, false);
  });
});

test("commander-board: collectBoardDeltas reports only new revertAlerts, scans multiple repos, and handles non-git/empty cases", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repoA = makeRepo(dir, "repo-a");
    const repoB = makeRepo(dir, "repo-b");

    // repoA: protected dirty file gets reverted -> alert.
    fs.writeFileSync(path.join(repoA, "legacy.txt"), "legacy WIP\n", "utf8");
    const reg = registerDispatchTask({
      cwd: repoA,
      worker: "deepseek",
      jobId: "deepseek_2#1",
      claims: ["src"],
    });
    assert.equal(reg.ok, true);
    execFileSync("git", ["checkout", "--", "legacy.txt"], { cwd: repoA, stdio: "ignore" });
    const checked = checkReverts(repoA);
    assert.equal(checked.alerts.length, 1);

    const alertDelta = collectBoardDeltas({ repoRoot: repoA, worker: "commander" });
    assert.equal(alertDelta.changed, true);
    assert.equal(alertDelta.newAlertCount, 1);
    assert.match(alertDelta.text, /<commander_board_delta>/);
    assert.match(alertDelta.text, /\[REVERT_DETECTED\] legacy\.txt \(reverted_to_head\)/);
    assert.match(alertDelta.text, /backup:\.commander\/backups\//);
    // Alerts are only delivered once.
    const alertAgain = collectBoardDeltas({ repoRoot: repoA, worker: "commander" });
    assert.equal(alertAgain.changed, false);
    assert.equal(alertAgain.newAlertCount, 0);

    // Cross-repo scan picks only repos with deltas; repoRoot scopes to one repo.
    postMessage({ cwd: repoB, from: "opencode", to: "commander", text: "repoB 的消息" });
    const multi = collectBoardDeltas({ worker: "commander", commit: false });
    assert.equal(multi.changed, true);
    assert.equal(multi.repos.length, 1);
    assert.equal(multi.repos[0].repoRoot, path.resolve(repoB));
    assert.match(multi.text, /repoB 的消息/);
    assert.doesNotMatch(multi.text, /restored_from_alert_placeholder/);
    assert.equal(alertDelta.repos.some((r) => r.repoRoot === path.resolve(repoA)), true);
    const scopedA = collectBoardDeltas({ repoRoot: repoA, worker: "commander", commit: false });
    assert.equal(scopedA.changed, false);
    assert.equal(scopedA.text, "");

    // Non-git target fails cleanly; empty registry yields no delta.
    const notRepo = collectBoardDeltas({ cwd: path.join(dir, "does-not-exist"), worker: "commander" });
    assert.equal(notRepo.ok, false);
    assert.equal(notRepo.reason, "not_git_repo");
    assert.equal(notRepo.changed, false);
    assert.equal(notRepo.text, "");
  });
});

test("commander_board MCP: post + messages actions (validation, filters, markReadFor, read includes messages)", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);

    const noText = await handleToolCall("commander_board", { action: "post", cwd: repo });
    assert.equal(noText.ok, false);
    assert.equal(noText.reason, "text_required");
    assert.equal(noText.action, "post");
    const blankText = await handleToolCall("commander_board", { action: "post", cwd: repo, text: "  \n " });
    assert.equal(blankText.ok, false);
    assert.equal(blankText.reason, "text_required");
    const noTarget = await handleToolCall("commander_board", { action: "post", text: "x" });
    assert.equal(noTarget.ok, false);
    assert.equal(noTarget.reason, "cwd_or_repoRoot_required");

    const posted = await handleToolCall("commander_board", {
      action: "post",
      cwd: repo,
      from: "opencode",
      to: "commander",
      kind: "contract",
      text: "MCP post 消息",
    });
    assert.equal(posted.ok, true);
    assert.equal(posted.action, "post");
    assert.equal(posted.repoRoot, path.resolve(repo));
    assert.equal(posted.message.from, "opencode");
    assert.equal(posted.message.to, "commander");
    assert.equal(posted.message.kind, "contract");
    assert.equal(posted.message.text, "MCP post 消息");
    assert.equal(typeof posted.updatedAt, "string");

    const broadcast = await handleToolCall("commander_board", {
      action: "post",
      repoRoot: repo,
      from: "deepseek",
      kind: "warning",
      text: "MCP 广播",
    });
    assert.equal(broadcast.ok, true);
    assert.equal(broadcast.message.to, "*");

    const listed = await handleToolCall("commander_board", {
      action: "messages",
      cwd: repo,
      worker: "commander",
    });
    assert.equal(listed.ok, true);
    assert.equal(listed.action, "messages");
    assert.equal(listed.reader, "commander");
    assert.equal(listed.unreadOnly, true);
    assert.equal(listed.count, 2);
    assert.equal(listed.unreadCount, 2);
    assert.deepEqual(
      listed.messages.map((m) => m.text),
      ["MCP post 消息", "MCP 广播"]
    );
    assert.ok(listed.messages.every((m) => m.repoRoot === path.resolve(repo)));

    const marked = await handleToolCall("commander_board", {
      action: "messages",
      cwd: repo,
      worker: "commander",
      markReadFor: "commander",
    });
    assert.deepEqual(marked.markedFor, ["commander"]);
    assert.ok(marked.messages.every((m) => m.readBy.includes("commander")));
    const none = await handleToolCall("commander_board", { action: "messages", cwd: repo, worker: "commander" });
    assert.equal(none.count, 0);
    assert.equal(none.unreadCount, 0);
    const all = await handleToolCall("commander_board", {
      action: "messages",
      cwd: repo,
      worker: "commander",
      unreadOnly: false,
    });
    assert.equal(all.count, 2);
    const kinds = await handleToolCall("commander_board", {
      action: "messages",
      cwd: repo,
      worker: "commander",
      unreadOnly: false,
      kind: "warning",
    });
    assert.equal(kinds.count, 1);
    assert.equal(kinds.messages[0].text, "MCP 广播");

    const readOne = await handleToolCall("commander_board", { action: "read", cwd: repo });
    assert.equal(readOne.messages.length, 2);
    assert.equal(readOne.counts, undefined, "compact read omits counts");
    const readAll = await handleToolCall("commander_board", { action: "read" });
    assert.equal(readAll.ok, true);
    const boardForRepo = readAll.boards.find((b) => b.repoRoot === path.resolve(repo));
    assert.equal(boardForRepo.messages.length, 2);

    // Unknown board action lists the extended action set.
    const unknown = await handleToolCall("commander_board", { action: "nope" });
    assert.equal(unknown.ok, false);
    assert.ok(unknown.actions.includes("post"));
    assert.ok(unknown.actions.includes("messages"));
  });
});

test("commander-board: worker_send injects unread messages for gemini-web (single-line, marked read after send) while deepseek leaves its inbox for the native hook", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    postMessage({ cwd: repo, from: "opencode", to: "*", kind: "warning", text: "gemini 注意：不要碰 legacy.txt" });
    postMessage({ cwd: repo, from: "opencode", to: "deepseek", kind: "contract", text: "给 deepseek 的契约" });
    postMessage({ cwd: repo, from: "opencode", to: "opencode", kind: "note", text: "给 opencode 的私信" });

    let geminiCaptured = null;
    const fakeGemini = {
      name: "gemini-web",
      kind: "browser-cdp",
      async send(a) {
        geminiCaptured = a;
        return { ok: true, sent: true, jobId: "gemini_1", state: "running", cwd: repo };
      },
      async status() {
        return { ok: true, state: "idle", responseCount: 0, lastResponseTail: "" };
      },
    };
    const fakeWm = {
      arm() {
        throw new Error("wakeManager.arm must not be called for noWake dispatch");
      },
      observe() {},
    };
    const sendOpts = (worker) => ({
      getWorker: () => worker,
      wakeManager: fakeWm,
      config: {},
      conversationId: "test-conv",
      resolveTransport: async () => ({ ok: false, reason: "test" }),
      detect: async () => [],
    });

    const geminiResult = await handleWorkerSend(
      { worker: "gemini-web", prompt: "do ui work", cwd: repo, noWake: true, conversationId: "test-conv" },
      sendOpts(fakeGemini)
    );
    assert.equal(geminiResult.ok, true);
    assert.ok(geminiCaptured, "fake gemini-web send was called");
    assert.match(geminiCaptured.prompt, /未读队友留言/);
    assert.match(geminiCaptured.prompt, /不要碰 legacy\.txt/);
    assert.doesNotMatch(geminiCaptured.prompt, /给 deepseek 的契约/, "messages for other workers stay out");
    assert.doesNotMatch(geminiCaptured.prompt, /给 opencode 的私信/);
    const marker = geminiCaptured.prompt.indexOf("[Commander Blackboard]");
    assert.ok(marker >= 0);
    const after = geminiCaptured.prompt.slice(marker);
    assert.equal(after.includes("\n"), false, "gemini-web suffix stays single-line");
    assert.equal(after.includes("\r"), false);

    let board = readBoard(repo);
    const geminiMessage = board.messages.find((m) => /不要碰 legacy/.test(m.text));
    assert.ok(geminiMessage.readBy.includes("gemini-web"), "injected messages are marked read for gemini-web");
    assert.deepEqual(board.messages.find((m) => /给 deepseek/.test(m.text)).readBy, []);
    assert.deepEqual(board.messages.find((m) => /给 opencode/.test(m.text)).readBy, []);

    // A second gemini-web dispatch with no new messages does not repeat the unread summary.
    let secondPrompt = null;
    const fakeGemini2 = {
      ...fakeGemini,
      async send(a) {
        secondPrompt = a.prompt;
        return { ok: true, sent: true, jobId: "gemini_2", state: "running", cwd: repo };
      },
    };
    await handleWorkerSend(
      { worker: "gemini-web", prompt: "second ui work", cwd: repo, noWake: true, conversationId: "test-conv" },
      sendOpts(fakeGemini2)
    );
    assert.doesNotMatch(secondPrompt, /不要碰 legacy\.txt/, "already-read messages are not re-injected");

    // deepseek is a native-hook worker: server must NOT consume its unread inbox.
    let deepCaptured = null;
    const fakeDeepseek = {
      name: "deepseek",
      kind: "bridge",
      async send(a) {
        deepCaptured = a;
        return { ok: true, sent: true, jobId: "deepseek_1", state: "running", cwd: repo };
      },
      async status() {
        return { ok: true, state: "running" };
      },
    };
    const deepResult = await handleWorkerSend(
      { worker: "deepseek", prompt: "backend work", cwd: repo, noWake: true, conversationId: "test-conv" },
      sendOpts(fakeDeepseek)
    );
    assert.equal(deepResult.ok, true);
    assert.ok(deepCaptured);
    assert.doesNotMatch(deepCaptured.prompt, /给 deepseek 的契约/, "no duplicate prompt injection for native-hook workers");
    board = readBoard(repo);
    assert.deepEqual(
      board.messages.find((m) => /给 deepseek/.test(m.text)).readBy,
      [],
      "deepseek unread messages stay unread for the DSH native hook"
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 15. progress vs. revert: self-healing baselines                            */
/* -------------------------------------------------------------------------- */

test("commander-board: further legitimate edits to a protected file self-heal instead of a permanent [REVERT_DETECTED]", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    // Reproduces the reported incident: adapters/doubao.mjs was dirty WIP when a
    // dispatch with NO claims at all (task prompt: "do not modify any files")
    // snapshotted it as protected, and nobody ever re-owned that protection.
    fs.mkdirSync(path.join(repo, "adapters"), { recursive: true });
    const target = path.join(repo, "adapters", "doubao.mjs");
    const baselineContent = "export const adapterVersion = 1;\n";
    fs.writeFileSync(target, baselineContent, "utf8");

    const dispatch = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      jobId: "opencode_1#1",
      adapterJobId: "opencode_1",
      key: "deepseek:opencode_1#1",
      claims: [],
      title: "do not modify any files",
    });
    assert.equal(dispatch.ok, true);
    const pf = readProtected(repo, "adapters/doubao.mjs");
    assert.ok(pf, "a claims-less dispatch still protects every dirty file");
    const baselineSha = sha256(Buffer.from(baselineContent, "utf8"));
    assert.equal(pf.sha256, baselineSha);
    const baselineBackup = pf.backupPath;

    // The real owner keeps working: a normal, legitimate further edit.
    const progressed = "export const adapterVersion = 2; // owner progress\n";
    fs.writeFileSync(target, progressed, "utf8");
    const progressedSha = sha256(Buffer.from(progressed, "utf8"));
    assert.notEqual(progressedSha, baselineSha);

    const check = checkReverts(repo);
    assert.equal(check.ok, true);
    assert.equal(check.reverted, false, "owner progress must not be reported as a revert");
    assert.deepEqual(check.alerts, []);
    assert.equal(check.newAlerts.length, 0);
    assert.equal(check.banner, "", "no [REVERT_DETECTED] banner for owner progress");
    assert.equal(check.rebaselinedCount, 1);
    assert.equal(check.rebaselined[0].path, "adapters/doubao.mjs");
    assert.equal(check.rebaselined[0].sha256, progressedSha);
    assert.equal(check.rebaselined[0].previousSha256, baselineSha);
    assert.equal(check.rebaselined[0].bytes, Buffer.byteLength(progressed));
    assert.doesNotMatch(
      fs.readFileSync(boardMdPath(repo), "utf8"),
      /\[REVERT_DETECTED\] adapters\/doubao\.mjs/,
      "board.md must not advertise a revert for a file that is merely being edited"
    );

    // The baseline adopted the new content, the backup was re-snapshotted into
    // the same slot, and the retired baseline stays visible in a bounded trail.
    const after = readProtected(repo, "adapters/doubao.mjs");
    assert.equal(after.sha256, progressedSha);
    assert.equal(after.size, Buffer.byteLength(progressed));
    assert.equal(after.backupPath, baselineBackup, "same backup slot keeps restore working");
    assert.equal(sha256(fs.readFileSync(path.join(repo, after.backupPath))), progressedSha);
    assert.equal(after.history.length, 1);
    assert.equal(after.history[0].sha256, baselineSha);
    assert.equal(after.history[0].reason, "progress");
    assert.equal(typeof after.history[0].capturedAt, "string");
    assert.equal(readBoard(repo).revertAlerts.length, 0);

    // Re-scanning is a no-op: no alert storm, no repeated re-baseline.
    const again = checkReverts(repo);
    assert.equal(again.reverted, false);
    assert.equal(again.rebaselinedCount, 0);

    // restore now yields the NEW content, never the frozen stale baseline.
    const restore = restoreProtectedFile({ repoRoot: repo, path: "adapters/doubao.mjs" });
    assert.equal(restore.ok, true);
    assert.equal(restore.sha256, progressedSha);
    assert.equal(fs.readFileSync(target, "utf8"), progressed);

    // The audit trail is bounded (board.json cannot grow without limit).
    for (let i = 0; i < 8; i += 1) {
      fs.writeFileSync(target, `export const adapterVersion = ${20 + i};\n`, "utf8");
      const step = checkReverts(repo);
      assert.equal(step.reverted, false);
      assert.equal(step.rebaselinedCount, 1);
    }
    const bounded = readProtected(repo, "adapters/doubao.mjs");
    assert.ok(bounded.history.length <= 5, `history must stay bounded, got ${bounded.history.length}`);
    assert.equal(sha256(fs.readFileSync(target, "utf8")), bounded.sha256);

    // Escape valve kept: strict callers can still refuse to accept a divergence
    // (that is what restoreAllReverted({ all: true, selfHeal: false }) uses).
    const lastGood = fs.readFileSync(target, "utf8");
    fs.writeFileSync(target, "export const adapterVersion = 99; // disputed\n", "utf8");
    const strict = checkReverts(repo, { selfHeal: false });
    assert.equal(strict.reverted, true);
    assert.equal(strict.alerts[0].kind, "modified");
    assert.equal(strict.rebaselinedCount, 0);
    assert.equal(readProtected(repo, "adapters/doubao.mjs").sha256, bounded.sha256);
    const forced = restoreAllReverted({ repoRoot: repo, all: true, selfHeal: false });
    assert.equal(forced.restored.includes("adapters/doubao.mjs"), true);
    assert.equal(fs.readFileSync(target, "utf8"), lastGood);
  });
});

test("commander-board: a deleted protected file still alerts as kind=missing and is never self-healed", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const notes = "teammate notes v1\n";
    fs.writeFileSync(path.join(repo, "notes.md"), notes, "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    const pf = readProtected(repo, "notes.md");
    assert.ok(pf, "notes.md should be protected");

    fs.rmSync(path.join(repo, "notes.md"));
    const check = checkReverts(repo);
    assert.equal(check.reverted, true);
    assert.equal(check.rebaselinedCount, 0);
    assert.equal(check.alerts.length, 1);
    assert.equal(check.alerts[0].path, "notes.md");
    assert.equal(check.alerts[0].kind, "missing");
    assert.equal(check.alerts[0].actualSha256, null);
    assert.equal(check.alerts[0].expectedSha256, pf.sha256);
    assert.match(check.banner, /\[REVERT_DETECTED\]/);
    assert.match(check.banner, /notes\.md\(missing\)/);

    // Still missing: the same alert is reused and nothing is adopted.
    const again = checkReverts(repo);
    assert.equal(again.alerts.length, 1);
    assert.equal(again.newAlerts.length, 0);
    assert.equal(again.alerts[0].id, check.alerts[0].id);
    assert.equal(readProtected(repo, "notes.md").sha256, pf.sha256);

    // ... and restore still brings the deleted file back losslessly.
    const restored = restoreAllReverted({ repoRoot: repo });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.restored, ["notes.md"]);
    assert.equal(fs.readFileSync(path.join(repo, "notes.md"), "utf8"), notes);
    assert.deepEqual(restored.remainingAlerts, []);
  });
});

test("commander-board: a claiming dispatch re-baselines the path it now owns and clears its alert", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    fs.writeFileSync(legacy, "teammate WIP v1\n", "utf8");
    const first = registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      jobId: "opencode_1#1",
      adapterJobId: "opencode_1",
      key: "deepseek:opencode_1#1",
      claims: [],
    });
    assert.equal(first.ok, true);
    const firstBaseline = readProtected(repo, "legacy.txt").sha256;

    // A real revert (checkout) raises a real alert, then the task finishes.
    git(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(checkReverts(repo).alerts[0].kind, "reverted_to_head");
    const done = completeWorkerTask({ worker: "deepseek", jobId: "opencode_1", status: "done", cwd: repo });
    assert.equal(done.matched, 1);
    assert.equal(readBoard(repo).revertAlerts.length, 1, "the alert survives completion");

    // The recoverer restores the WIP contents and a new dispatch claims the path.
    const recovered = "teammate WIP v2 recovered\n";
    fs.writeFileSync(legacy, recovered, "utf8");
    const recoveredSha = sha256(Buffer.from(recovered, "utf8"));
    const claimer = registerDispatchTask({
      cwd: repo,
      worker: "codex",
      jobId: "codex_1#1",
      adapterJobId: "codex_1",
      key: "codex:codex_1#1",
      claims: ["legacy.txt"],
    });
    assert.equal(claimer.ok, true);
    assert.equal(claimer.rebaselined.length, 1);
    assert.equal(claimer.rebaselined[0].path, "legacy.txt");
    assert.equal(claimer.rebaselined[0].sha256, recoveredSha);
    assert.equal(claimer.rebaselined[0].previousSha256, firstBaseline);
    const adopted = readProtected(repo, "legacy.txt");
    assert.equal(adopted.sha256, recoveredSha, "the claim adopts the current content");
    assert.equal(adopted.ownerWorker, "codex");
    assert.equal(adopted.history.length, 1);
    assert.equal(adopted.history[0].sha256, firstBaseline);
    assert.equal(adopted.history[0].reason, "claim");
    assert.equal(sha256(fs.readFileSync(path.join(repo, adopted.backupPath))), recoveredSha);
    assert.equal(adopted.backupPath.includes("codex_1"), true, "fresh backup lives in the new owner's dir");
    // The previous owner's bytes are parked, not destroyed, and labelled `claim`.
    assert.equal(adopted.displaced.length, 1);
    assert.equal(adopted.displaced[0].sha256, firstBaseline);
    assert.equal(adopted.displaced[0].reason, "claim");
    assert.equal(fs.readFileSync(path.join(repo, adopted.displaced[0].backupPath), "utf8"), "teammate WIP v1\n");
    assert.deepEqual(readBoard(repo).revertAlerts, [], "the claim clears the stale revert alert");
    assert.equal(checkReverts(repo).reverted, false);

    // A claim while ANOTHER task is still RUNNING on that path keeps the other
    // worker's protection visible (overlapping claims are not silently adopted).
    const overlapping = registerDispatchTask({
      cwd: repo,
      worker: "gemini",
      jobId: "gemini_1#1",
      adapterJobId: "gemini_1",
      key: "gemini:gemini_1#1",
      claims: ["legacy.txt"],
    });
    assert.equal(overlapping.ok, true);
    assert.deepEqual(overlapping.rebaselined, [], "a running owner keeps its protection");
    const stillOwned = readProtected(repo, "legacy.txt");
    assert.equal(stillOwned.sha256, recoveredSha);
    assert.equal(stillOwned.ownerWorker, "codex");

    // Same owner WORKER name but a different (finished) task: still re-baselined.
    completeWorkerTask({ worker: "codex", jobId: "codex_1", status: "done", cwd: repo });
    const nextContent = "teammate WIP v3\n";
    fs.writeFileSync(legacy, nextContent, "utf8");
    const nextSha = sha256(Buffer.from(nextContent, "utf8"));
    const sameWorker = registerDispatchTask({
      cwd: repo,
      worker: "codex",
      jobId: "codex_2#1",
      adapterJobId: "codex_2",
      key: "codex:codex_2#1",
      claims: ["legacy.txt"],
    });
    assert.equal(sameWorker.ok, true);
    assert.equal(sameWorker.rebaselined.length, 1);
    assert.equal(sameWorker.rebaselined[0].sha256, nextSha);
    const reowned = readProtected(repo, "legacy.txt");
    assert.equal(reowned.sha256, nextSha);
    assert.equal(reowned.taskId, sameWorker.task.taskId);
    assert.equal(reowned.history.length, 2, "both retired baselines stay auditable");
    assert.equal(reowned.displaced.length, 2, "both claims parked their bytes");
    assert.deepEqual(readBoard(repo).revertAlerts, []);
  });
});

test("commander-board: rebaselineProtectedFile accepts current content on purpose and rejects bad input", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    const wipV1 = "WIP v1\n";
    fs.writeFileSync(legacy, wipV1, "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    const originalSha = readProtected(repo, "legacy.txt").sha256;
    assert.equal(originalSha, sha256(Buffer.from(wipV1, "utf8")));

    // A real revert raises a real alert...
    git(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(checkReverts(repo).alerts[0].kind, "reverted_to_head");

    // ... and the sanctioned escape hatch accepts the recovered current content.
    const accepted = "WIP v2 accepted on purpose\n";
    fs.writeFileSync(legacy, accepted, "utf8");
    const acceptedSha = sha256(Buffer.from(accepted, "utf8"));
    const result = rebaselineProtectedFile(repo, "legacy.txt", { reason: "owner accepted" });
    assert.equal(result.ok, true);
    assert.equal(result.path, "legacy.txt");
    assert.equal(result.sha256, acceptedSha);
    assert.equal(result.previousSha256, originalSha);
    assert.equal(result.bytes, Buffer.byteLength(accepted));
    const pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.sha256, acceptedSha);
    assert.equal(pf.size, Buffer.byteLength(accepted));
    assert.equal(pf.history.length, 1);
    assert.equal(pf.history[0].sha256, originalSha);
    assert.equal(pf.history[0].reason, "owner accepted");
    assert.equal(sha256(fs.readFileSync(path.join(repo, pf.backupPath))), acceptedSha);
    assert.deepEqual(readBoard(repo).revertAlerts, []);
    assert.equal(restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" }).sha256, acceptedSha);

    // Failure modes: no writes, no board mutation.
    const notProtected = rebaselineProtectedFile(repo, "src/a.txt");
    assert.equal(notProtected.ok, false);
    assert.equal(notProtected.reason, "not_protected");

    assert.equal(rebaselineProtectedFile(repo, "").reason, "path_required");
    const escapes = rebaselineProtectedFile(repo, "../outside.txt");
    assert.equal(escapes.ok, false);
    assert.equal(escapes.reason, "path_outside_repo");
    const absolute = rebaselineProtectedFile(repo, path.join(dir, "outside.txt"));
    assert.equal(absolute.ok, false);
    assert.equal(absolute.reason, "path_outside_repo");
    const notRepo = rebaselineProtectedFile(path.join(dir, "no-such-repo"), "legacy.txt");
    assert.equal(notRepo.ok, false);
    assert.equal(notRepo.reason, "not_git_repo");

    fs.rmSync(legacy);
    const missing = rebaselineProtectedFile(repo, "legacy.txt");
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "file_missing");
    assert.equal(readProtected(repo, "legacy.txt").sha256, acceptedSha, "a failed call changes nothing");
  });
});

test("commander-board: no new [REVERT_DETECTED] delta is injected after a progress edit self-heals", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    fs.writeFileSync(legacy, "WIP v1\n", "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    assert.equal(checkReverts(repo).reverted, false);
    const before = collectBoardDeltas({ repoRoot: repo, worker: "commander" });
    assert.equal(before.newAlertCount, 0);
    assert.doesNotMatch(before.text, /REVERT_DETECTED/);

    // Two further legitimate edits: previously each one minted a brand-new alert
    // id and re-injected the banner into every teammate prompt forever.
    for (const content of ["WIP v2\n", "WIP v3\n"]) {
      fs.writeFileSync(legacy, content, "utf8");
      const check = checkReverts(repo);
      assert.equal(check.reverted, false);
      assert.equal(check.rebaselinedCount, 1);
      const delta = collectBoardDeltas({ repoRoot: repo, worker: "commander" });
      assert.equal(delta.changed, false, `a progress edit must not produce a delta: ${delta.text}`);
      assert.equal(delta.newAlertCount, 0);
      assert.equal(delta.text, "");
      assert.doesNotMatch(delta.text, /\[REVERT_DETECTED\]/);
    }

    // A real revert is still injected exactly once.
    git(repo, ["checkout", "--", "legacy.txt"]);
    checkReverts(repo);
    const real = collectBoardDeltas({ repoRoot: repo, worker: "commander" });
    assert.equal(real.changed, true);
    assert.equal(real.newAlertCount, 1);
    assert.match(real.text, /\[REVERT_DETECTED\] legacy\.txt \(reverted_to_head\)/);
    const realAgain = collectBoardDeltas({ repoRoot: repo, worker: "commander" });
    assert.equal(realAgain.newAlertCount, 0, "alerts are only delivered once");
  });
});

test("commander-board: boards written before protectedFile.history existed still load and self-heal", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacyContent = "legacy WIP v1\n";
    const legacySha = sha256(Buffer.from(legacyContent, "utf8"));
    fs.writeFileSync(path.join(repo, "legacy.txt"), legacyContent, "utf8");
    const backupRel = ".commander/backups/opencode_1/legacy.txt";
    fs.mkdirSync(path.dirname(path.join(repo, backupRel)), { recursive: true });
    fs.writeFileSync(path.join(repo, backupRel), legacyContent, "utf8");
    // Hand-written legacy board.json: the protected entry has NO `history`, the
    // alert has NO `note`, and only the fields old boards carried are present.
    const legacyBoard = {
      version: 1,
      repoRoot: repo,
      updatedAt: "2026-01-01T00:00:00.000Z",
      tasks: [
        {
          taskId: "task_legacy",
          worker: "opencode",
          jobId: "opencode_1",
          status: "done",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:10:00.000Z",
          claims: [],
          title: "legacy board",
          handoff: "",
          backupDir: ".commander/backups/opencode_1",
        },
      ],
      protectedFiles: [
        {
          path: "legacy.txt",
          sha256: legacySha,
          backupPath: backupRel,
          ownerWorker: "opencode",
          taskId: "task_legacy",
          jobId: "opencode_1",
          size: Buffer.byteLength(legacyContent),
          capturedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      revertAlerts: [
        {
          id: "alert_legacy",
          path: "legacy.txt",
          expectedSha256: legacySha,
          actualSha256: null,
          kind: "modified",
          detectedAt: "2026-01-01T00:05:00.000Z",
          taskId: "task_legacy",
          worker: "opencode",
          jobId: "opencode_1",
          backupPath: backupRel,
          restored: false,
        },
      ],
      messages: [],
    };
    fs.mkdirSync(path.join(repo, ".commander"), { recursive: true });
    fs.writeFileSync(boardJsonPath(repo), `${JSON.stringify(legacyBoard, null, 2)}\n`, "utf8");

    const loaded = readBoard(repo);
    assert.equal(loaded.protectedFiles.length, 1);
    assert.deepEqual(loaded.protectedFiles[0].history, [], "missing history normalizes to []");
    assert.deepEqual(loaded.protectedFiles[0].displaced, [], "missing displaced normalizes to []");
    assert.equal(loaded.protectedFiles[0].sha256, legacySha);
    assert.equal(loaded.revertAlerts.length, 1);
    assert.equal(loaded.revertAlerts[0].note, "");

    // The stale legacy alert is cleared because the file matches its baseline.
    const healthy = checkReverts(repo);
    assert.equal(healthy.reverted, false);
    assert.deepEqual(healthy.alerts, []);
    assert.equal(healthy.rebaselinedCount, 0);

    // A plain modified divergence self-heals and starts the audit trail.
    const v2 = "legacy WIP v2\n";
    fs.writeFileSync(path.join(repo, "legacy.txt"), v2, "utf8");
    const healed = checkReverts(repo);
    assert.equal(healed.reverted, false);
    assert.equal(healed.rebaselinedCount, 1);
    const pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.sha256, sha256(Buffer.from(v2, "utf8")));
    assert.equal(pf.history.length, 1);
    assert.equal(pf.history[0].sha256, legacySha);
    assert.equal(pf.history[0].reason, "progress");

    // ... and a real revert on the migrated board still alerts as before.
    git(repo, ["checkout", "--", "legacy.txt"]);
    const reverted = checkReverts(repo);
    assert.equal(reverted.alerts.length, 1);
    assert.equal(reverted.alerts[0].kind, "reverted_to_head");
    assert.match(reverted.banner, /\[REVERT_DETECTED\]/);
    assert.equal(restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" }).ok, true);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8"), v2);
  });
});

/* -------------------------------------------------------------------------- */
/* 16. displaced (superseded) baseline slots                                  */
/* -------------------------------------------------------------------------- */

test("commander-board: self-healing parks the previous baseline in bounded slots, evicted by slot number", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    const v1 = "WIP v1\n";
    fs.writeFileSync(legacy, v1, "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    const first = readProtected(repo, "legacy.txt");
    assert.deepEqual(first.displaced, []);
    const backupRoot = first.backupPath.split("/").slice(0, 3).join("/");
    assert.match(backupRoot, /^\.commander\/backups\/.+/);

    // No parked slot yet: nothing to restore from.
    const none = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt", from: "displaced" });
    assert.equal(none.ok, false);
    assert.equal(none.reason, "no_displaced_backup");

    // First legitimate edit: v1 bytes are parked in slot 1 before being replaced.
    fs.writeFileSync(legacy, "WIP v2\n", "utf8");
    assert.equal(checkReverts(repo).rebaselinedCount, 1);
    let pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.displaced.length, 1);
    assert.equal(pf.displaced[0].sha256, sha256(Buffer.from(v1, "utf8")));
    assert.equal(pf.displaced[0].size, Buffer.byteLength(v1));
    assert.equal(pf.displaced[0].reason, "progress");
    assert.equal(pf.displaced[0].backupPath, `${backupRoot}/__displaced/1/legacy.txt`);
    assert.equal(fs.readFileSync(path.join(repo, pf.displaced[0].backupPath), "utf8"), v1);

    // Second edit: slot 2 holds v2.
    fs.writeFileSync(legacy, "WIP v3\n", "utf8");
    assert.equal(checkReverts(repo).rebaselinedCount, 1);
    pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.displaced.length, 2);
    assert.deepEqual(
      pf.displaced.map((d) => d.backupPath),
      [`${backupRoot}/__displaced/1/legacy.txt`, `${backupRoot}/__displaced/2/legacy.txt`]
    );
    assert.deepEqual(
      pf.displaced.map((d) => d.sha256),
      [sha256(Buffer.from(v1, "utf8")), sha256(Buffer.from("WIP v2\n", "utf8"))]
    );

    // Third edit: cap 2 evicts slot 1 (lowest slot number) and its bytes go away.
    fs.writeFileSync(legacy, "WIP v4\n", "utf8");
    assert.equal(checkReverts(repo).rebaselinedCount, 1);
    pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.displaced.length, 2);
    assert.deepEqual(
      pf.displaced.map((d) => d.backupPath),
      [`${backupRoot}/__displaced/2/legacy.txt`, `${backupRoot}/__displaced/3/legacy.txt`]
    );
    assert.deepEqual(
      pf.displaced.map((d) => d.sha256),
      [sha256(Buffer.from("WIP v2\n", "utf8")), sha256(Buffer.from("WIP v3\n", "utf8"))]
    );
    assert.equal(fs.existsSync(path.join(repo, `${backupRoot}/__displaced/1/legacy.txt`)), false);
    assert.equal(fs.existsSync(path.join(repo, `${backupRoot}/__displaced/1`)), false, "empty slot dir removed");
    assert.equal(fs.existsSync(path.join(repo, `${backupRoot}/__displaced/3/legacy.txt`)), true);

    // Default index -1 = newest parked slot (the immediately previous acceptance).
    const newest = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt", from: "displaced" });
    assert.equal(newest.ok, true);
    assert.equal(newest.from, "displaced");
    assert.equal(newest.displacedIndex, 1);
    assert.equal(newest.sha256, sha256(Buffer.from("WIP v3\n", "utf8")));
    assert.equal(fs.readFileSync(legacy, "utf8"), "WIP v3\n");

    // Explicit index 0 still reaches the older parked slot.
    const older = restoreProtectedFile({
      repoRoot: repo,
      path: "legacy.txt",
      from: "displaced",
      displacedIndex: 0,
    });
    assert.equal(older.ok, true);
    assert.equal(older.displacedIndex, 0);
    assert.equal(older.sha256, sha256(Buffer.from("WIP v2\n", "utf8")));
    assert.equal(fs.readFileSync(legacy, "utf8"), "WIP v2\n");

    const outOfRange = restoreProtectedFile({
      repoRoot: repo,
      path: "legacy.txt",
      from: "displaced",
      displacedIndex: 5,
    });
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.reason, "displaced_index_out_of_range");
    assert.equal(fs.readFileSync(legacy, "utf8"), "WIP v2\n", "a refused restore writes nothing");

    // Existing behaviour is untouched when `from` is omitted.
    const current = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" });
    assert.equal(current.ok, true);
    assert.equal(current.from, "current");
    assert.equal(current.sha256, sha256(Buffer.from("WIP v4\n", "utf8")));
    assert.equal(fs.readFileSync(legacy, "utf8"), "WIP v4\n");
  });
});

test("commander-board: displaced slots are evicted by slot number, not by capturedAt", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    fs.writeFileSync(legacy, "WIP v1\n", "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    for (const content of ["WIP v2\n", "WIP v3\n"]) {
      fs.writeFileSync(legacy, content, "utf8");
      assert.equal(checkReverts(repo).rebaselinedCount, 1);
    }
    const pf = readProtected(repo, "legacy.txt");
    const backupRoot = pf.backupPath.split("/").slice(0, 3).join("/");
    assert.deepEqual(
      pf.displaced.map((d) => d.backupPath),
      [`${backupRoot}/__displaced/1/legacy.txt`, `${backupRoot}/__displaced/2/legacy.txt`]
    );

    // Invert capturedAt: the OLDEST slot now claims the newest timestamp.
    const raw = JSON.parse(fs.readFileSync(boardJsonPath(repo), "utf8"));
    raw.protectedFiles[0].displaced[0].capturedAt = "2099-01-01T00:00:00.000Z";
    raw.protectedFiles[0].displaced[1].capturedAt = "2000-01-01T00:00:00.000Z";
    fs.writeFileSync(boardJsonPath(repo), `${JSON.stringify(raw, null, 2)}\n`, "utf8");
    assert.equal(readProtected(repo, "legacy.txt").displaced[0].capturedAt, "2099-01-01T00:00:00.000Z");

    // A third acceptance must still evict slot 1 — the lowest slot NUMBER.
    fs.writeFileSync(legacy, "WIP v4\n", "utf8");
    assert.equal(checkReverts(repo).rebaselinedCount, 1);
    const after = readProtected(repo, "legacy.txt");
    assert.deepEqual(
      after.displaced.map((d) => d.backupPath),
      [`${backupRoot}/__displaced/2/legacy.txt`, `${backupRoot}/__displaced/3/legacy.txt`]
    );
    assert.equal(fs.existsSync(path.join(repo, `${backupRoot}/__displaced/1/legacy.txt`)), false);
    assert.equal(fs.existsSync(path.join(repo, `${backupRoot}/__displaced/2/legacy.txt`)), true);
  });
});

test("commander-board: a non-HEAD clobber keeps the destroyed WIP recoverable and a real revert still alerts", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    // Two commits so `git checkout HEAD~1 -- f` yields content that is NOT HEAD.
    fs.writeFileSync(legacy, "legacy v2 committed\n", "utf8");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "v2"]);
    const wipV3 = "owner WIP v3\n";
    fs.writeFileSync(legacy, wipV3, "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    assert.equal(readProtected(repo, "legacy.txt").sha256, sha256(Buffer.from(wipV3, "utf8")));

    // Normal progress: accepted baseline moves to v4 and v3 is parked.
    const wipV4 = "owner WIP v4\n";
    fs.writeFileSync(legacy, wipV4, "utf8");
    assert.equal(checkReverts(repo).reverted, false);
    assert.equal(readProtected(repo, "legacy.txt").sha256, sha256(Buffer.from(wipV4, "utf8")));

    // A stale tool rolls the worktree back one commit (content != HEAD, so this is
    // classified as `modified`, not `reverted_to_head`): v4 must survive on disk.
    git(repo, ["checkout", "HEAD~1", "--", "legacy.txt"]);
    assert.equal(fs.readFileSync(legacy, "utf8"), "legacy v1\n");
    const healed = checkReverts(repo);
    assert.equal(healed.reverted, false);
    assert.equal(healed.rebaselinedCount, 1);
    const pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.displaced.length, 2);
    assert.equal(pf.displaced[1].sha256, sha256(Buffer.from(wipV4, "utf8")));

    const recovered = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt", from: "displaced" });
    assert.equal(recovered.ok, true);
    assert.equal(fs.readFileSync(legacy, "utf8"), wipV4, "the destroyed WIP is recoverable");

    // `git checkout <rev> -- f` also stages the old blob; re-sync the index so the
    // next `git checkout --` is a real restore of the committed HEAD content.
    git(repo, ["reset", "-q", "HEAD", "--", "legacy.txt"]);
    // A genuine `git checkout --` back to HEAD is still a hard alert...
    git(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(fs.readFileSync(legacy, "utf8"), "legacy v2 committed\n");
    const alerted = checkReverts(repo);
    assert.equal(alerted.alerts.length, 1);
    assert.equal(alerted.alerts[0].kind, "reverted_to_head");
    assert.match(alerted.banner, /\[REVERT_DETECTED\]/);
    assert.match(alerted.banner, /legacy\.txt\(reverted_to_head\)/);

    // ... the current backup restores the pre-checkout content (the one-commit-back blob) ...
    const current = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" });
    assert.equal(current.ok, true);
    assert.equal(current.from, "current");
    assert.equal(fs.readFileSync(legacy, "utf8"), "legacy v1\n");

    // ... and the parked older WIP is still reachable by explicit slot index.
    const oldest = restoreProtectedFile({
      repoRoot: repo,
      path: "legacy.txt",
      from: "displaced",
      displacedIndex: 0,
    });
    assert.equal(oldest.ok, true);
    assert.equal(fs.readFileSync(legacy, "utf8"), wipV3);
  });
});

test("commander-board: pruneBoard removes displaced slots, and stale entries are dropped on load", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    fs.writeFileSync(legacy, "WIP v1\n", "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    fs.writeFileSync(legacy, "WIP v2\n", "utf8");
    assert.equal(checkReverts(repo).rebaselinedCount, 1);
    const pf = readProtected(repo, "legacy.txt");
    assert.equal(pf.displaced.length, 1);
    const slotRel = pf.displaced[0].backupPath;
    const slotAbs = path.join(repo, slotRel);
    const slotDir = path.dirname(slotAbs);
    const displacedDir = path.dirname(slotDir);
    assert.equal(fs.existsSync(slotAbs), true);

    // A displaced entry whose bytes vanished is dropped when the board is read.
    fs.rmSync(slotAbs);
    assert.deepEqual(readProtected(repo, "legacy.txt").displaced, []);
    fs.mkdirSync(slotDir, { recursive: true });
    fs.writeFileSync(slotAbs, "WIP v1\n", "utf8");
    assert.equal(readProtected(repo, "legacy.txt").displaced.length, 1, "entry returns once bytes are back");

    // Completion + prune drops the protection and its parked slots.
    const done = completeWorkerTask({ worker: "opencode", jobId: "opencode_1", status: "done", cwd: repo });
    assert.equal(done.matched, 1);
    const pruned = pruneBoard(repo, { keepDone: 0, maxAgeDays: 0 });
    assert.equal(pruned.ok, true);
    assert.ok(pruned.removedDisplaced >= 1, `expected displaced slots removed, got ${pruned.removedDisplaced}`);
    assert.equal(pruned.prunedProtected, 1);
    assert.equal(fs.existsSync(slotAbs), false, "parked bytes removed");
    assert.equal(fs.existsSync(slotDir), false, "empty slot dir removed");
    assert.equal(fs.existsSync(displacedDir), false, "empty __displaced dir removed");
    assert.equal(readBoard(repo).protectedFiles.length, 0);
  });
});

test("commander-board: tampered backup/displaced paths never read or write outside the backup root", async () => {
  await withBoardSandbox(async ({ dir }) => {
    const repo = makeRepo(dir);
    const legacy = path.join(repo, "legacy.txt");
    const wip = "WIP v1\n";
    fs.writeFileSync(legacy, wip, "utf8");
    assert.equal(registerOpencode(repo).ok, true);
    const realPf = readProtected(repo, "legacy.txt");
    const outside = path.join(dir, "outside.txt");
    const secret = "OUTSIDE SECRET\n";
    fs.writeFileSync(outside, secret, "utf8");
    const secretSha = sha256(fs.readFileSync(outside));
    const boardDirPath = path.dirname(boardJsonPath(repo));
    const writeCrafted = (primaryBackup, displaced, expectedSha = secretSha) => {
      const crafted = {
        version: 1,
        repoRoot: repo,
        updatedAt: null,
        tasks: [],
        protectedFiles: [
          {
            path: "legacy.txt",
            sha256: expectedSha,
            backupPath: primaryBackup,
            ownerWorker: "opencode",
            taskId: null,
            jobId: "opencode_1",
            size: Buffer.byteLength(secret),
            capturedAt: null,
            displaced,
          },
        ],
        revertAlerts: [],
        messages: [],
      };
      fs.mkdirSync(boardDirPath, { recursive: true });
      fs.writeFileSync(boardJsonPath(repo), `${JSON.stringify(crafted, null, 2)}\n`, "utf8");
    };

    // (a) Plain traversal out of the repo for both the primary and a parked slot.
    writeCrafted("../outside.txt", [
      { backupPath: "../../outside.txt", sha256: secretSha, size: 15, capturedAt: null, reason: "progress" },
    ]);
    assert.deepEqual(readBoard(repo).protectedFiles[0].displaced, [], "unsafe parked slot dropped on load");
    const noSlot = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt", from: "displaced" });
    assert.equal(noSlot.ok, false);
    assert.equal(noSlot.reason, "no_displaced_backup");
    const outsidePrimary = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" });
    assert.equal(outsidePrimary.ok, false);
    assert.equal(outsidePrimary.reason, "backup_outside_repo");

    // (b) Traversal that still starts with `.commander/backups/`.
    writeCrafted(".commander/backups/opencode_1/../../outside.txt", [
      {
        backupPath: ".commander/backups/opencode_1/../../../outside.txt",
        sha256: secretSha,
        size: 15,
        capturedAt: null,
        reason: "claim",
      },
    ]);
    assert.deepEqual(readBoard(repo).protectedFiles[0].displaced, [], "traversal parked slot dropped");
    const trav = restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" });
    assert.equal(trav.ok, false);
    assert.equal(trav.reason, "backup_outside_repo");

    // Nothing outside the backup root was read into the worktree or overwritten.
    assert.equal(fs.readFileSync(legacy, "utf8"), wip, "worktree untouched by refused restores");
    assert.equal(fs.readFileSync(outside, "utf8"), secret, "outside file untouched");
    // A leftover legitimate entry still works after the tampering is gone.
    writeCrafted(realPf.backupPath, [], sha256(Buffer.from(wip, "utf8")));
    assert.equal(restoreProtectedFile({ repoRoot: repo, path: "legacy.txt" }).ok, true);
    assert.equal(fs.readFileSync(legacy, "utf8"), wip);
  });
});
