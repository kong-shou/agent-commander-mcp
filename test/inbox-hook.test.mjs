import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  boardJsonPath,
  checkReverts,
  postMessage,
  readBoard,
  registerDispatchTask,
} from "../adapters/commander-board.mjs";
import { inboxAppendEvent, inboxGet } from "../adapters/commander-inbox.mjs";
import {
  loadBoardModule,
  loadInboxModule,
  runInboxHook,
} from "../plugin/scripts/inbox-hook.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(TEST_DIR, "..", "plugin", "scripts", "inbox-hook.mjs");

const ENV_KEYS = [
  "COMMANDER_BOARD_REGISTRY",
  "COMMANDER_BOARD_HOOK_STATE",
  "AGENT_COMMANDER_INBOX",
  "AGENT_COMMANDER_TRACE",
  "AGENT_COMMANDER_JOBS",
  "AGENT_COMMANDER_LEASES",
];

/** Temp dir + isolated board/inbox env, restored and removed in finally. */
async function withTempEnv(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const registry = path.join(dir, "board-repos.json");
  const hookState = path.join(dir, "board-hook-state.json");
  process.env.COMMANDER_BOARD_REGISTRY = registry;
  process.env.COMMANDER_BOARD_HOOK_STATE = hookState;
  process.env.AGENT_COMMANDER_INBOX = path.join(dir, "inbox.json");
  process.env.AGENT_COMMANDER_TRACE = path.join(dir, "trace.jsonl");
  process.env.AGENT_COMMANDER_JOBS = path.join(dir, "jobs.json");
  process.env.AGENT_COMMANDER_LEASES = path.join(dir, "leases.json");
  try {
    return await fn({ dir, registry, hookState });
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

function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Minimal throwaway git repo with committed legacy.txt + src/a.txt. */
function makeRepo(dir, name = "repo") {
  const repo = path.join(dir, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Inbox Hook Test"]);
  git(repo, ["config", "user.email", "inbox-hook@example.test"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy v1\n", "utf8");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a.txt"), "src a v1\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

/**
 * Seed one repo board with: an active claim (deepseek claims src), an unread
 * broadcast, an unread direct message for commander, a message for opencode
 * only, and one revertAlert for the protected dirty legacy.txt.
 */
function seedBoard(dir, name = "repo") {
  const repo = makeRepo(dir, name);
  // Dirty file outside the task claims -> snapshotted as protected.
  fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy WIP\n", "utf8");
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
  const broadcast = postMessage({
    cwd: repo,
    from: "deepseek",
    to: "*",
    kind: "contract",
    text: "广播：接口字段已定",
  });
  const direct = postMessage({
    cwd: repo,
    from: "deepseek",
    to: "commander",
    kind: "handoff",
    text: "直接给 commander 的交接",
  });
  const other = postMessage({
    cwd: repo,
    from: "deepseek",
    to: "opencode",
    kind: "note",
    text: "只给 opencode 的消息",
  });
  assert.equal(broadcast.ok, true);
  assert.equal(direct.ok, true);
  assert.equal(other.ok, true);
  // Put the protected file back to HEAD content -> revertAlert on the board.
  fs.writeFileSync(path.join(repo, "legacy.txt"), "legacy v1\n", "utf8");
  const checked = checkReverts(repo);
  assert.equal(checked.alerts.length, 1);
  return { repo, taskId: reg.task.taskId, messages: { broadcast: broadcast.message, direct: direct.message, other: other.message } };
}

function raw(eventName, conversationId) {
  return JSON.stringify({ hookEventName: eventName, conversationId });
}

function runCli(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function commanderReads(board) {
  return board.messages.filter((m) => m.to !== "opencode").every((m) => m.readBy.includes("commander"));
}

test("inbox hook: board delta injects unread messages, active claim and revertAlert for commander; Stop output commits then goes silent", async () => {
  await withTempEnv("acm-hook-board-", async ({ dir, hookState }) => {
    const { repo } = seedBoard(dir);
    assert.equal(fs.existsSync(hookState), false);
    // commit:false while building must leave the board untouched.
    const boardBefore = fs.readFileSync(boardJsonPath(repo), "utf8");

    let written = "";
    const out = await runInboxHook(raw("Stop", "conv-board"), {
      write: (text) => {
        written = text;
      },
    });

    assert.equal(out.decision, "continue");
    assert.equal(typeof out.reason, "string");
    assert.match(out.reason, /^<commander_board_delta>\n/);
    assert.match(out.reason, /<\/commander_board_delta>$/);
    assert.match(out.reason, /广播：接口字段已定/);
    assert.match(out.reason, /直接给 commander 的交接/);
    assert.doesNotMatch(out.reason, /只给 opencode 的消息/, "messages for other workers are excluded");
    assert.match(out.reason, /- new: deepseek \[后端任务\] claims=\[src\] handoff: 契约 v1/);
    assert.match(out.reason, /revert alerts \(1\):/);
    assert.match(out.reason, /\[REVERT_DETECTED\] legacy\.txt \(reverted_to_head\)/);
    assert.deepEqual(JSON.parse(written), out, "write receives exactly the hook output JSON");
    assert.notEqual(fs.readFileSync(boardJsonPath(repo), "utf8"), boardBefore, "successful delivery commits the board");

    // After success: messages for commander readBy commander; opencode-only untouched.
    const board = readBoard(repo);
    assert.ok(commanderReads(board), "broadcast + direct message marked readBy commander");
    const onlyOpencode = board.messages.find((m) => m.to === "opencode");
    assert.deepEqual(onlyOpencode.readBy, [], "other workers' messages are untouched");
    assert.equal(fs.existsSync(hookState), true, "hook state file created on commit");

    // Second run with nothing new: returns {} and modifies neither file.
    const boardAfter = fs.readFileSync(boardJsonPath(repo), "utf8");
    const stateAfter = fs.readFileSync(hookState, "utf8");
    assert.deepEqual(
      await runInboxHook(raw("Stop", "conv-board"), {
        write: () => {
          throw new Error("must not write when nothing is pending");
        },
      }),
      {}
    );
    assert.equal(fs.readFileSync(boardJsonPath(repo), "utf8"), boardAfter, "board untouched on silent run");
    assert.equal(fs.readFileSync(hookState, "utf8"), stateAfter, "state untouched on silent run");
  });
});

test("inbox hook: board-only deltas keep PreInvocation/PostInvocation event shapes", async () => {
  await withTempEnv("acm-hook-board-shapes-", async ({ dir, hookState }) => {
    const repo = makeRepo(dir);
    postMessage({ cwd: repo, from: "deepseek", to: "commander", text: "第一条给 commander" });

    const pre = await runInboxHook(raw("PreInvocation", "conv-pre"));
    assert.deepEqual(Object.keys(pre), ["injectSteps"]);
    const preText = pre.injectSteps[0].systemMessage.systemMessage;
    assert.match(preText, /^<commander_board_delta>\n/);
    assert.match(preText, /第一条给 commander/);
    assert.equal(pre.terminationBehavior, undefined);
    assert.ok(fs.existsSync(hookState));

    postMessage({ cwd: repo, from: "deepseek", to: "commander", text: "第二条给 commander" });
    const post = await runInboxHook(raw("PostInvocation", "conv-post"));
    assert.equal(post.terminationBehavior, "force_continue");
    assert.ok(Array.isArray(post.injectSteps));
    assert.match(post.injectSteps[0].systemMessage.systemMessage, /第二条给 commander/);
    const board = readBoard(repo);
    assert.equal(board.messages.length, 2);
    assert.ok(board.messages.every((m) => m.readBy.includes("commander")));
  });
});

test("inbox hook: write failure leaves board messages unread, claims/alerts uncommitted, and the next run re-delivers", async () => {
  await withTempEnv("acm-hook-board-fail-", async ({ dir, hookState }) => {
    const { repo } = seedBoard(dir);
    const boardBefore = fs.readFileSync(boardJsonPath(repo), "utf8");

    const failed = await runInboxHook(raw("Stop", "conv-fail"), {
      write: async () => {
        throw new Error("EPIPE");
      },
    });
    assert.deepEqual(failed, {});
    assert.equal(fs.readFileSync(boardJsonPath(repo), "utf8"), boardBefore, "board untouched after failed write");
    assert.equal(fs.existsSync(hookState), false, "hook state not written after failed write");
    assert.ok(
      readBoard(repo).messages.every((m) => !m.readBy.includes("commander")),
      "messages stay unread after failed write"
    );

    let written = "";
    const retry = await runInboxHook(raw("Stop", "conv-fail"), {
      write: (text) => {
        written = text;
      },
    });
    assert.equal(retry.decision, "continue");
    assert.match(retry.reason, /广播：接口字段已定/);
    assert.match(retry.reason, /直接给 commander 的交接/);
    assert.match(retry.reason, /- new: deepseek \[后端任务\] claims=\[src\]/, "claim delta re-delivered");
    assert.match(retry.reason, /\[REVERT_DETECTED\] legacy\.txt/, "revert alert re-delivered");
    assert.deepEqual(JSON.parse(written), retry);
    assert.ok(commanderReads(readBoard(repo)));
    assert.equal(fs.existsSync(hookState), true);
    const state = JSON.parse(fs.readFileSync(hookState, "utf8"));
    assert.ok(Object.keys(state.repos).length >= 1, "claim/alert seen-state persisted after retry");
    assert.deepEqual(await runInboxHook(raw("Stop", "conv-fail")), {});
  });
});

test("inbox hook: combined inbox notice + board delta are joined inbox-first and both committed on success", async () => {
  await withTempEnv("acm-hook-board-combo-", async ({ dir, hookState }) => {
    const { repo } = seedBoard(dir);
    const ev = inboxAppendEvent({
      conversationId: "conv-combo",
      worker: "deepseek",
      status: "ok",
      preview: "inbox notice here",
    });

    let written = "";
    const out = await runInboxHook(raw("Stop", "conv-combo"), {
      write: (text) => {
        written = text;
      },
    });
    assert.equal(out.decision, "continue");
    const reason = out.reason;
    const inboxAt = reason.indexOf("inbox notice here");
    const boardAt = reason.indexOf("<commander_board_delta>");
    assert.ok(inboxAt >= 0, "inbox notice present");
    assert.ok(boardAt > inboxAt, "board delta comes after the inbox notice");
    assert.ok(reason.includes("\n\n<commander_board_delta>"), "joined with a blank line");
    assert.match(reason, /<\/commander_board_delta>$/);
    assert.match(reason, /直接给 commander 的交接/);
    assert.deepEqual(JSON.parse(written), out);

    const after = inboxGet(ev.id);
    assert.ok(after.deliveredAt, "inbox event acked after successful write");
    assert.equal(after.deliveredVia, "hook:Stop");
    assert.ok(commanderReads(readBoard(repo)), "board delta committed in the same delivery");
    assert.equal(fs.existsSync(hookState), true);
    assert.deepEqual(await runInboxHook(raw("Stop", "conv-combo")), {});
  });
});

test("inbox hook: no delta returns {} / CLI prints nothing and writes no board state; invalid events never scan boards", async () => {
  await withTempEnv("acm-hook-board-empty-", async ({ dir, registry, hookState }) => {
    // Programmatic: empty registry -> {} and no board files written.
    assert.deepEqual(
      await runInboxHook(raw("Stop", "conv-empty"), {
        write: () => {
          throw new Error("must not write when nothing is pending");
        },
      }),
      {}
    );
    assert.equal(fs.existsSync(registry), false, "registry not created");
    assert.equal(fs.existsSync(hookState), false, "hook state not created");

    // Invalid inputs never touch the board module and never write board state.
    let scans = 0;
    const fakeBoard = {
      collectBoardDeltas() {
        scans += 1;
        return { ok: true, changed: false, text: "" };
      },
      commitBoardDeltas() {
        scans += 1;
        return { ok: true, committed: false };
      },
    };
    const deps = { loadBoard: fakeBoard };
    assert.deepEqual(await runInboxHook("not json", deps), {});
    assert.deepEqual(await runInboxHook("[]", deps), {});
    assert.deepEqual(await runInboxHook("", deps), {});
    assert.deepEqual(await runInboxHook(raw("UnknownEvent", "conv-x"), deps), {});
    assert.deepEqual(await runInboxHook(JSON.stringify({ hookEventName: "Stop" }), deps), {});
    assert.deepEqual(await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "   " }), deps), {});
    // Broken inbox module never reaches the board either.
    assert.deepEqual(
      await runInboxHook(raw("Stop", "conv-x"), {
        loadInbox: async () => {
          throw new Error("inbox module missing");
        },
        loadBoard: fakeBoard,
      }),
      {}
    );
    assert.equal(scans, 0, "board module must not be scanned for invalid events");
    assert.equal(fs.existsSync(registry), false);
    assert.equal(fs.existsSync(hookState), false);

    // CLI: valid event, empty registry -> zero stdout, exit 0, no board files written.
    const child = await runCli(raw("Stop", "conv-cli-empty"));
    assert.equal(child.code, 0, child.stderr);
    assert.equal(child.stdout, "", "nothing to inject prints nothing at all");
    assert.equal(fs.existsSync(registry), false, "CLI created no registry");
    assert.equal(fs.existsSync(hookState), false, "CLI created no hook state");
  });
});

test("inbox hook: missing/broken board module fails open to inbox-only behavior", async () => {
  await withTempEnv("acm-hook-board-broken-", async ({ hookState }) => {
    const ev = inboxAppendEvent({
      conversationId: "conv-broken",
      worker: "deepseek",
      status: "ok",
      preview: "inbox only notice",
    });
    const out = await runInboxHook(raw("Stop", "conv-broken"), {
      loadBoard: async () => {
        throw new Error("board module missing");
      },
    });
    assert.equal(out.decision, "continue");
    assert.match(out.reason, /inbox only notice/);
    assert.doesNotMatch(out.reason, /<commander_board_delta>/);
    assert.doesNotMatch(out.reason, /\n\n/);
    assert.ok(inboxGet(ev.id).deliveredAt, "inbox claim still acked");
    assert.equal(fs.existsSync(hookState), false, "no board state written by a broken board module");

    // Module object without the delta API.
    const ev2 = inboxAppendEvent({
      conversationId: "conv-broken2",
      worker: "deepseek",
      status: "ok",
      preview: "still only inbox",
    });
    const out2 = await runInboxHook(raw("Stop", "conv-broken2"), { loadBoard: { notADeltaApi: true } });
    assert.match(out2.reason, /still only inbox/);
    assert.doesNotMatch(out2.reason, /<commander_board_delta>/);
    assert.ok(inboxGet(ev2.id).deliveredAt);

    // Collect throwing / commit throwing.
    const ev3 = inboxAppendEvent({
      conversationId: "conv-broken3",
      worker: "deepseek",
      status: "ok",
      preview: "throwing board",
    });
    const out3 = await runInboxHook(raw("Stop", "conv-broken3"), {
      loadBoard: {
        collectBoardDeltas() {
          throw new Error("boom");
        },
        commitBoardDeltas() {
          throw new Error("must not commit");
        },
      },
    });
    assert.match(out3.reason, /throwing board/);
    assert.doesNotMatch(out3.reason, /<commander_board_delta>/);
    assert.ok(inboxGet(ev3.id).deliveredAt);

    // No inbox events + broken board module -> {}.
    assert.deepEqual(
      await runInboxHook(raw("Stop", "conv-broken-none"), {
        loadBoard: async () => {
          throw new Error("board module missing");
        },
      }),
      {}
    );
  });
});

test("inbox hook: deps seams (loadBoard, boardWorker, boardOpts, noBoard) and loadBoardModule export", async () => {
  await withTempEnv("acm-hook-board-seams-", async ({ dir, hookState, registry }) => {
    const inboxMod = await loadInboxModule();
    const boardMod = await loadBoardModule();
    assert.equal(typeof inboxMod.inboxClaimPending, "function");
    assert.equal(typeof boardMod.collectBoardDeltas, "function");
    assert.equal(typeof boardMod.commitBoardDeltas, "function");

    const repoA = makeRepo(dir, "repo-a");
    const repoB = makeRepo(dir, "repo-b");
    postMessage({ cwd: repoA, from: "deepseek", to: "*", text: "broadcast for any worker" });
    postMessage({ cwd: repoA, from: "deepseek", to: "opencode", text: "only for opencode" });
    postMessage({ cwd: repoB, from: "deepseek", to: "commander", text: "repoB commander note" });

    // boardOpts: point registry/state to copies away from the env defaults.
    const altRegistry = path.join(dir, "alt", "registry.json");
    fs.mkdirSync(path.dirname(altRegistry), { recursive: true });
    fs.copyFileSync(registry, altRegistry);
    const altState = path.join(dir, "alt", "hook-state.json");

    const seamOut = await runInboxHook(raw("Stop", "conv-seam"), {
      boardWorker: "opencode",
      boardOpts: { registryPath: altRegistry, statePath: altState },
    });
    assert.equal(seamOut.decision, "continue");
    assert.match(seamOut.reason, /broadcast for any worker/);
    assert.match(seamOut.reason, /only for opencode/);
    assert.doesNotMatch(seamOut.reason, /repoB commander note/, "boardWorker scopes the delta");
    const boardA = readBoard(repoA);
    assert.ok(boardA.messages.every((m) => m.readBy.includes("opencode")), "boardWorker acked as opencode");
    assert.ok(boardA.messages.every((m) => !m.readBy.includes("commander")));
    assert.deepEqual(readBoard(repoB).messages[0].readBy, [], "other repos untouched for opencode worker");
    assert.equal(fs.existsSync(altState), true, "boardOpts.statePath honored");
    assert.equal(fs.existsSync(hookState), false, "default state path untouched when statePath overridden");

    // loadBoard as a sync function returning the module object.
    postMessage({ cwd: repoB, from: "deepseek", to: "commander", text: "for commander via function seam" });
    const fnOut = await runInboxHook(raw("Stop", "conv-seam2"), { loadBoard: () => boardMod });
    assert.match(fnOut.reason, /for commander via function seam/);
    assert.ok(
      readBoard(repoB).messages.some((m) => /function seam/.test(m.text) && m.readBy.includes("commander")),
      "function seam collects and commits via the default registry"
    );
    assert.equal(fs.existsSync(hookState), true);

    // noBoard skips collection entirely, even with a loader that would throw.
    postMessage({ cwd: repoB, from: "deepseek", to: "commander", text: "left unread while noBoard" });
    assert.deepEqual(
      await runInboxHook(raw("Stop", "conv-seam3"), {
        noBoard: true,
        loadBoard: () => {
          throw new Error("noBoard must not load the board module");
        },
      }),
      {}
    );
    const unread = readBoard(repoB).messages.find((m) => /left unread while noBoard/.test(m.text));
    assert.equal(unread.readBy.includes("commander"), false, "noBoard leaves the message unread");
    // And a default run then delivers that message.
    const defaultOut = await runInboxHook(raw("Stop", "conv-seam4"));
    assert.match(defaultOut.reason, /left unread while noBoard/);
  });
});

test("inbox hook CLI: injects the board delta, commits after stdout succeeds, then prints nothing on the second run", async () => {
  await withTempEnv("acm-hook-board-cli-", async ({ dir, registry, hookState }) => {
    const { repo } = seedBoard(dir);

    const first = await runCli(raw("PreInvocation", "conv-cli"));
    assert.equal(first.code, 0, first.stderr);
    const out = JSON.parse(first.stdout);
    assert.ok(Array.isArray(out.injectSteps));
    assert.equal(out.terminationBehavior, undefined);
    const text = out.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /<commander_board_delta>/);
    assert.match(text, /广播：接口字段已定/);
    assert.match(text, /直接给 commander 的交接/);
    assert.match(text, /- new: deepseek \[后端任务\] claims=\[src\]/);
    assert.match(text, /\[REVERT_DETECTED\] legacy\.txt/);
    assert.ok(commanderReads(readBoard(repo)), "CLI commit marks messages readBy commander");
    assert.equal(fs.existsSync(hookState), true);
    assert.equal(fs.existsSync(registry), true);
    const boardAfter = fs.readFileSync(boardJsonPath(repo), "utf8");
    const stateAfter = fs.readFileSync(hookState, "utf8");

    const second = await runCli(raw("PreInvocation", "conv-cli"));
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout, "", "nothing new -> zero stdout");
    assert.equal(fs.readFileSync(boardJsonPath(repo), "utf8"), boardAfter);
    assert.equal(fs.readFileSync(hookState, "utf8"), stateAfter);
  });
});
