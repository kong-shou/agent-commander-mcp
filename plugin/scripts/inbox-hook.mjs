#!/usr/bin/env node
/**
 * Agent Commander lifecycle hook (Antigravity plugin).
 *
 * Reads the hook event from stdin and injects pending completion notices for
 * that conversation straight into the agent context:
 *   Stop           -> {"decision":"continue","reason": ...}
 *   PreInvocation  -> {"injectSteps":[{"systemMessage":{"systemMessage": ...}}]}
 *   PostInvocation -> same + {"terminationBehavior":"force_continue"}
 *
 * Delivery protocol (P2-8): claim -> inject -> ack.
 *   1. `inboxClaimPending` atomically claims the pending events (an event
 *      already claimed by the idle-wake pump is skipped).
 *   2. The hook output is written to stdout. Only when the write callback
 *      reports success are the claims acked (deliveredAt stamped).
 *   3. If building the output or writing stdout fails (EPIPE etc.), the
 *      claims are released so the next hook invocation retries them.
 *
 * Any error fails open with `{}`. The inbox module is loaded dynamically:
 * `plugin/lib` is a generated copy that may lag behind the adapters, so the
 * hook checks for the claim-protocol exports and falls back to
 * `../../adapters/commander-inbox.mjs` when they are missing.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const HOOK_EVENTS = new Set(["Stop", "PreInvocation", "PostInvocation"]);

function isInboxModule(mod) {
  return Boolean(
    mod &&
      typeof mod.inboxClaimPending === "function" &&
      typeof mod.inboxAckClaim === "function" &&
      typeof mod.inboxReleaseClaim === "function" &&
      typeof mod.formatInboxNotice === "function"
  );
}

/** Prefer the generated plugin/lib copy; fall back to the adapters source. */
export async function loadInboxModule() {
  let lastError = null;
  for (const spec of ["../lib/commander-inbox.mjs", "../../adapters/commander-inbox.mjs"]) {
    try {
      const mod = await import(new URL(spec, import.meta.url).href);
      if (isInboxModule(mod)) return mod;
      lastError = new Error(`inbox module lacks claim protocol exports: ${spec}`);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("inbox module unavailable");
}

async function resolveInbox(deps = {}) {
  const mod =
    typeof deps.loadInbox === "function" ? await deps.loadInbox() : await loadInboxModule();
  if (!isInboxModule(mod)) throw new Error("inbox module lacks claim protocol exports");
  return mod;
}

function claimVia(eventName) {
  return `hook:${eventName}`;
}

function buildOutput(eventName, text) {
  if (eventName === "Stop") return { decision: "continue", reason: text };
  const out = { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  if (eventName === "PostInvocation") out.terminationBehavior = "force_continue";
  return out;
}

function safeReleaseAll(inbox, claims) {
  if (!inbox || !Array.isArray(claims)) return;
  for (const claim of claims) {
    if (!claim) continue;
    try {
      inbox.inboxReleaseClaim(claim.eventId, claim.claimId);
    } catch {}
  }
}

function safeAckAll(inbox, claims) {
  if (!inbox || !Array.isArray(claims)) return;
  for (const claim of claims) {
    if (!claim) continue;
    try {
      inbox.inboxAckClaim(claim.eventId, claim.claimId);
    } catch {}
  }
}

/**
 * Claim the pending events for one raw stdin payload and build the hook
 * output. Returns `{ out, claims, inbox, eventName, conversationId }`.
 * Any failure releases the claims and returns an empty `out`.
 */
export async function buildHookDelivery(rawInput, deps = {}) {
  let inbox = null;
  let claims = [];
  try {
    const input = JSON.parse(rawInput || "{}");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { out: {}, claims: [] };
    }
    const eventName = String(input.hookEventName || "");
    const cid = String(input.conversationId || "").trim();
    if (!cid || !HOOK_EVENTS.has(eventName)) return { out: {}, claims: [] };
    inbox = await resolveInbox(deps);
    const opts = deps.claimOpts && typeof deps.claimOpts === "object" ? deps.claimOpts : {};
    const claimed = inbox.inboxClaimPending(cid, claimVia(eventName), opts);
    const list = Array.isArray(claimed) ? claimed : [];
    claims = list
      .map((ev) => ({ eventId: ev && ev.id, claimId: ev && ev.deliveryClaimId }))
      .filter((claim) => claim.eventId && claim.claimId);
    if (!claims.length) {
      return { out: {}, claims: [], inbox, eventName, conversationId: cid };
    }
    const text = list.map((ev) => inbox.formatInboxNotice(ev)).join("\n\n");
    const out = buildOutput(eventName, text);
    return { out, claims, inbox, eventName, conversationId: cid };
  } catch {
    safeReleaseAll(inbox, claims);
    return { out: {}, claims: [] };
  }
}

/** Ack every claim after the output was injected. Best-effort, never throws. */
export function ackHookDelivery(delivery) {
  if (!delivery) return;
  safeAckAll(delivery.inbox, delivery.claims);
}

/** Release every claim after the output could not be injected. */
export function releaseHookDelivery(delivery) {
  if (!delivery) return;
  safeReleaseAll(delivery.inbox, delivery.claims);
}

/**
 * Programmatic hook entry: claim -> write/inject -> ack. Returns the hook
 * output object (`{}` when nothing is pending or on any failure).
 *
 * `deps.loadInbox` may inject a module for tests; `deps.write(text)` may be
 * sync or async and represents stdout delivery. Without `deps.write`,
 * successful output construction counts as injected and the claims are acked
 * immediately. When `deps.write` rejects, claims are released and `{}` is
 * returned so the next round retries.
 */
export async function runInboxHook(rawInput, deps = {}) {
  const delivery = await buildHookDelivery(rawInput, deps);
  if (!delivery || !Array.isArray(delivery.claims) || !delivery.claims.length) {
    return delivery && delivery.out ? delivery.out : {};
  }
  if (typeof deps.write === "function") {
    try {
      await deps.write(`${JSON.stringify(delivery.out)}\n`);
    } catch {
      releaseHookDelivery(delivery);
      return {};
    }
  }
  ackHookDelivery(delivery);
  return delivery.out;
}

function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(raw);
    };
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        raw += chunk;
      });
      process.stdin.on("error", finish);
      process.stdin.on("end", finish);
      process.stdin.on("close", finish);
    } catch {
      finish();
    }
  });
}

/**
 * CLI flow: claim/build first, then write stdout and only ack inside the
 * write callback when it reports success. EPIPE is handled through the
 * stdout "error" listener: claims are released and the process does not crash.
 */
async function main() {
  let delivery = { out: {}, claims: [], inbox: null };
  try {
    const raw = await readStdin();
    delivery = await buildHookDelivery(raw);
  } catch {
    delivery = { out: {}, claims: [], inbox: null };
  }
  const text = `${JSON.stringify(delivery.out || {})}\n`;
  await new Promise((resolve) => {
    let settled = false;
    const onError = () => finish(false);
    // Keep the error listener installed for the process lifetime: Node may
    // emit "error" (EPIPE) after the write callback already reported failure,
    // and an unhandled "error" event would crash the hook process.
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (ok) ackHookDelivery(delivery);
      else releaseHookDelivery(delivery);
      resolve();
    };
    try {
      process.stdout.on("error", onError);
      process.stdout.write(text, (err) => finish(!err));
    } catch {
      finish(false);
    }
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(SCRIPT_PATH);
const isMain =
  Boolean(invokedPath) &&
  (process.platform === "win32"
    ? invokedPath.toLowerCase() === selfPath.toLowerCase()
    : invokedPath === selfPath);

if (isMain) {
  main().catch(() => {});
}
