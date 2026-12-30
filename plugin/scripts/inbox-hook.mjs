#!/usr/bin/env node
/**
 * Agent Commander lifecycle hook (Antigravity plugin).
 *
 * Reads the hook event from stdin and injects undelivered completion notices
 * for that conversation straight into the agent context:
 *   Stop           -> {"decision":"continue","reason": ...}
 *   PreInvocation  -> {"injectSteps":[{"systemMessage":{"systemMessage": ...}}]}
 *   PostInvocation -> same + {"terminationBehavior":"force_continue"}
 *
 * Events are drained atomically, so each notice is injected at most once and
 * the idle-wake pump skips it. Any error fails open with `{}`.
 */
import { formatInboxNotice, inboxDrainPending } from "../lib/commander-inbox.mjs";

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  raw += chunk;
});
process.stdin.on("end", () => {
  let out = {};
  try {
    const input = JSON.parse(raw || "{}");
    const eventName = input.hookEventName || "";
    const cid = input.conversationId || "";
    if (cid && (eventName === "Stop" || eventName === "PreInvocation" || eventName === "PostInvocation")) {
      const pending = inboxDrainPending(cid, `hook:${eventName}`);
      if (pending.length) {
        const text = pending.map(formatInboxNotice).join("\n\n");
        if (eventName === "Stop") {
          out = { decision: "continue", reason: text };
        } else {
          out = { injectSteps: [{ systemMessage: { systemMessage: text } }] };
          if (eventName === "PostInvocation") out.terminationBehavior = "force_continue";
        }
      }
    }
  } catch {
    out = {};
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
});
