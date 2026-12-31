async (options = {}) => {
  const opts = options && typeof options === "object" ? options : {};
  const readMs = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const bootWaitMs = readMs(opts.bootWaitMs, 8000);
  const ticketWaitMs = readMs(opts.ticketWaitMs, 10000);
  const bindWaitMs = readMs(opts.bindWaitMs, 8000);
  const pollRaw = Number(opts.pollMs);
  const pollMs = Number.isFinite(pollRaw) && pollRaw > 0 ? Math.min(1000, Math.max(1, pollRaw)) : 120;
  const dryRun = opts.dryRun === true;
  const TICKET_RE = /(?:GB-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";

  const collectButtons = (root, out = [], seen = new Set()) => {
    if (!root || seen.has(root)) return out;
    seen.add(root);
    let all = [];
    try {
      all = root.querySelectorAll ? Array.from(root.querySelectorAll("*")) : [];
    } catch {
      all = [];
    }
    try {
      const buttons = root.querySelectorAll ? root.querySelectorAll("button") : [];
      for (let i = 0; i < buttons.length; i += 1) {
        const b = buttons[i];
        if (b && !out.includes(b)) out.push(b);
      }
    } catch {}
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el && el.shadowRoot) collectButtons(el.shadowRoot, out, seen);
    }
    return out;
  };

  const findActivateButton = () => {
    const buttons = collectButtons(document);
    for (let i = 0; i < buttons.length; i += 1) {
      if (attr(buttons[i], "data-action") === "activate-connector") return buttons[i];
    }
    return null;
  };
  const findTextbox = () =>
    document.querySelector(
      'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
    );
  const findSendButton = (exclude) => {
    const buttons = collectButtons(document);
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i];
      if (b === exclude) continue;
      if (/发送|Send/.test(attr(b, "aria-label") + txt(b))) return b;
    }
    return null;
  };
  const isRunning = () => {
    const buttons = collectButtons(document);
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i];
      if (b && !b.disabled && /停止回答|Stop response|停止生成/.test(attr(b, "aria-label") + txt(b))) {
        return true;
      }
    }
    return false;
  };
  const responseCount = () => {
    try {
      return document.querySelectorAll("message-content, model-response, .model-response-text").length;
    } catch {
      return 0;
    }
  };
  const extractSessionId = (url) => {
    const match = String(url || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
    return match ? match[1] : null;
  };

  const bootDeadline = Date.now() + bootWaitMs;
  let btn = findActivateButton();
  while (!btn && Date.now() < bootDeadline) {
    await sleep(Math.min(pollMs, Math.max(1, bootDeadline - Date.now())));
    btn = findActivateButton();
  }
  if (!btn) {
    return { ok: true, skipped: true, reason: "bridge_button_not_found" };
  }
  if (attr(btn, "data-activated") === "true") {
    return { ok: true, alreadyActivated: true, skipped: true };
  }

  const responseCountBefore = responseCount();
  const boxBefore = findTextbox();
  const draftBefore = boxBefore ? txt(boxBefore) : "";
  if (dryRun) {
    return { ok: true, dryRun: true, foundButton: true, alreadyActivated: false };
  }
  // A matching ticket that already existed before the activate click is user
  // content (or a stale draft), never a freshly injected bridge ticket.
  if (TICKET_RE.test(draftBefore)) {
    return { ok: false, reason: "existing_ticket_draft" };
  }
  btn.click();

  const ticketDeadline = Date.now() + ticketWaitMs;
  let ticket = "";
  let sendBtn = null;
  while (Date.now() < ticketDeadline) {
    const box = findTextbox();
    const draft = box ? txt(box) : "";
    const match = draft.match(TICKET_RE);
    const isNewTicket =
      !!match && draft !== draftBefore && !TICKET_RE.test(draftBefore);
    const currentBtn = findActivateButton() || btn;
    if (attr(currentBtn, "data-activated") === "true" && !match) {
      return { ok: true, activated: true, sent: false };
    }
    if (isNewTicket) {
      ticket = match[0];
      const candidate = findSendButton(btn);
      if (candidate && !candidate.disabled) {
        sendBtn = candidate;
        break;
      }
    }
    await sleep(Math.min(pollMs, Math.max(1, ticketDeadline - Date.now())));
  }
  if (!ticket) {
    return { ok: false, reason: "ticket_timeout" };
  }
  // The ticket may arrive just before ticketWaitMs expires while Angular is
  // still enabling the Send button. Give it an additional bounded wait.
  if (!sendBtn) {
    const sendDeadline = Date.now() + Math.max(ticketWaitMs, bindWaitMs);
    while (Date.now() < sendDeadline) {
      const candidate = findSendButton(btn);
      if (candidate && !candidate.disabled) {
        sendBtn = candidate;
        break;
      }
      await sleep(Math.min(pollMs, Math.max(1, sendDeadline - Date.now())));
    }
  }
  if (!sendBtn) {
    return { ok: false, reason: "send_button_not_ready" };
  }

  sendBtn.click();
  const bindDeadline = Date.now() + bindWaitMs;
  let url = String(location.href || "");
  let sessionId = extractSessionId(url);
  while (!sessionId && Date.now() < bindDeadline) {
    url = String(location.href || "");
    sessionId = extractSessionId(url);
    if (sessionId) break;
    const box = findTextbox();
    const draft = box ? txt(box) : "";
    const replyDone =
      responseCount() > responseCountBefore && !isRunning() && !TICKET_RE.test(draft);
    if (replyDone) break;
    await sleep(Math.min(pollMs, Math.max(1, bindDeadline - Date.now())));
  }
  url = String(location.href || "");
  sessionId = extractSessionId(url) || sessionId || null;
  return {
    ok: true,
    activated: true,
    sent: true,
    ticketFound: true,
    sessionId,
    url,
  };
}
