async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500, singleLine = false } = options;
  const connectorName =
    typeof options.connectorName === "string" && options.connectorName.trim()
      ? options.connectorName.trim()
      : "Gemini Bridge";
  const requireConnector = options.requireConnector === true;
  const attachConnector = options.attachConnector === true || requireConnector;
  const rawMentionWait = Number(options.mentionWaitMs);
  const mentionWaitMs =
    Number.isFinite(rawMentionWait) && rawMentionWait >= 0
      ? Math.min(10000, rawMentionWait)
      : 800;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const normalizeDraft = (value) =>
    String(value === undefined || value === null ? "" : value)
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\u00A0/g, " ")
      .replace(/\u3000/g, " ")
      .replace(/\u2026/g, "...")
      .replace(/[\u2018\u2019\u02BC]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2010-\u2015\u2212]/g, "-")
      .replace(/\r\n?/g, "\n")
      .replace(/\s+/g, " ")
      .trim();
  const normalizeLabel = (value) =>
    String(value === undefined || value === null ? "" : value)
      .replace(/\u00A0/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const connectorLabel = normalizeLabel(connectorName);
  const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionPattern = new RegExp(
    `@?\\s*${escapeRegExp(connectorName).replace(/\s+/g, "\\s+")}`,
    "gi"
  );
  const stripConnectorMention = (value) =>
    normalizeDraft(
      String(value === undefined || value === null ? "" : value).replace(mentionPattern, " ")
    );

  let text = typeof prompt === "string" ? prompt : "";
  text = text.replace(/\r\n?/g, "\n");
  if (singleLine) {
    text = text.replace(/\n+/g, " ");
  }
  const expectedText = normalizeDraft(text);
  if (!expectedText) {
    const existingBox = document.querySelector(
      'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
    );
    return {
      ok: false,
      reason: "empty_prompt",
      draftLength: existingBox ? txt(existingBox).length : 0,
    };
  }

  const buttons = () => Array.from(document.querySelectorAll("button"));
  const findSendBtn = () =>
    buttons().find((b) => /发送|Send/.test(attr(b, "aria-label") + txt(b)));
  const isRunning = () =>
    buttons().some(
      (b) => !b.disabled && /停止回答|Stop response|停止生成/.test(attr(b, "aria-label") + txt(b))
    );

  if (isRunning()) {
    return {
      ok: false,
      reason: "running",
      message: "Gemini is currently generating a response.",
      draftLength: 0,
    };
  }

  const textbox = document.querySelector(
    'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
  );
  if (!textbox) {
    return { ok: false, reason: "textbox_not_found", draftLength: 0 };
  }

  const safeQueryAll = (root, selector) => {
    try {
      if (root && typeof root.querySelectorAll === "function") {
        return Array.from(root.querySelectorAll(selector));
      }
    } catch {}
    return [];
  };
  const collectDescendants = (root) => {
    const out = [];
    const walk = (node) => {
      if (!node) return;
      const children =
        node.children && typeof node.children.length === "number"
          ? Array.from(node.children)
          : node.childNodes && typeof node.childNodes.length === "number"
            ? Array.from(node.childNodes)
            : [];
      for (const child of children) {
        if (!child) continue;
        out.push(child);
        walk(child);
      }
    };
    walk(root);
    return out;
  };
  const isChipLike = (el) => {
    if (!el) return false;
    const tag = String(el.tagName || "").toLowerCase();
    const cls = typeof el.className === "string" ? el.className : attr(el, "class");
    const hints = [
      tag,
      cls,
      attr(el, "role"),
      attr(el, "data-test-id"),
      attr(el, "data-mention"),
      attr(el, "data-connector"),
      attr(el, "data-connector-name"),
      attr(el, "aria-label"),
    ].join(" ");
    if (/mention|chip|connector/i.test(hints)) return true;
    return attr(el, "contenteditable") === "false";
  };
  const chipLabelOf = (el) =>
    normalizeLabel(
      [
        txt(el),
        attr(el, "aria-label"),
        attr(el, "data-mention"),
        attr(el, "data-connector-name"),
      ].join(" ")
    );
  const CHIP_SELECTOR =
    'mention-chip, [data-mention], [data-connector], [data-connector-name], .mention-chip, .connector-chip, [class*="mention-chip"], [class*="connector-chip"]';
  const hasConnectorChip = () => {
    const inside = collectDescendants(textbox);
    const global = safeQueryAll(document, CHIP_SELECTOR);
    const seen = new Set();
    for (const el of [...inside, ...global]) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const label = chipLabelOf(el);
      if (label === connectorLabel || label === `@${connectorLabel}`) return true;
      if (!isChipLike(el)) continue;
      if (label.includes(connectorLabel)) return true;
    }
    const boxLabel = normalizeLabel(txt(textbox));
    if (boxLabel.includes(`@${connectorLabel}`)) return true;
    return false;
  };
  const matchesExpectedDraft = (actualRaw) => {
    const actual = normalizeDraft(actualRaw);
    const direct = clearExisting ? actual === expectedText : actual.includes(expectedText);
    if (direct) return true;
    if (!hasConnectorChip()) return false;
    const actualNoMention = stripConnectorMention(actual);
    const expectedNoMention = stripConnectorMention(expectedText);
    if (!expectedNoMention) return actualNoMention === "";
    return clearExisting
      ? actualNoMention === expectedNoMention
      : actualNoMention.includes(expectedNoMention);
  };
  const MENU_ROOT_SELECTOR =
    '[role="listbox"], [role="menu"], .cdk-overlay-pane, .mat-mdc-menu-panel, .mat-menu-panel, [class*="mention-menu"], [class*="connector-menu"], [data-test-id*="mention-menu"], [data-test-id*="connector-menu"]';
  const OPTION_SELECTOR =
    '[role="option"], [role="menuitem"], [role="menuitemradio"], .mention-option, .connector-option, [data-test-id*="mention-item"], [data-test-id*="connector-item"]';
  const optionTextOf = (el) => {
    const label = txt(el) || attr(el, "aria-label");
    return String(label || "").replace(/\s+/g, " ").trim();
  };
  const collectConnectorOptions = () => {
    let raw = safeQueryAll(document, OPTION_SELECTOR);
    if (!raw.length) {
      for (const root of safeQueryAll(document, MENU_ROOT_SELECTOR)) {
        const nested = safeQueryAll(
          root,
          '[role="option"], [role="menuitem"], [role="menuitemradio"], button, li, [data-test-id]'
        );
        if (nested.length) raw = raw.concat(nested);
        else raw = raw.concat(collectDescendants(root));
      }
    }
    const seen = new Set();
    const options = [];
    for (const el of raw) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const text = optionTextOf(el);
      if (!text) continue;
      options.push({ el, text, key: normalizeLabel(text) });
    }
    return options;
  };
  const availableConnectorNames = (options) => {
    const names = [];
    const seen = new Set();
    for (const option of options) {
      if (!option || !option.text || seen.has(option.text)) continue;
      seen.add(option.text);
      names.push(option.text);
    }
    return names;
  };
  const findConnectorOption = (options) =>
    options.find((option) => option.key === connectorLabel) ||
    options.find((option) => option.key.includes(connectorLabel)) ||
    null;
  const triggerMentionMenu = async () => {
    try {
      if (typeof textbox.focus === "function") textbox.focus();
    } catch {}
    moveCursorToEnd();
    let inserted = false;
    try {
      if (typeof document.execCommand === "function") {
        inserted = document.execCommand("insertText", false, "@");
      }
    } catch {
      inserted = false;
    }
    if (!inserted) {
      try {
        const p = document.createElement("p");
        p.textContent = "@";
        textbox.appendChild(p);
      } catch {}
    }
    try {
      dispatchDraftEvents("insertText", "@");
    } catch {}
    const deadline = Date.now() + mentionWaitMs;
    let options = collectConnectorOptions();
    while (!findConnectorOption(options) && Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(40, deadline - Date.now())));
      options = collectConnectorOptions();
    }
    return options;
  };
  const clickOption = (option) => {
    const el = option && option.el;
    if (!el) return false;
    try {
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    } catch {}
    try {
      if (typeof el.click === "function") {
        el.click();
        return true;
      }
    } catch {}
    try {
      if (typeof el.dispatchEvent === "function" && typeof Event === "function") {
        el.dispatchEvent(new Event("click", { bubbles: true }));
        return true;
      }
    } catch {}
    return false;
  };
  const removeTrailingAt = () => {
    const current = txt(textbox);
    if (!current.endsWith("@")) return false;
    try {
      if (typeof document.execCommand === "function") {
        return document.execCommand("delete", false, null) === true;
      }
    } catch {}
    return false;
  };
  const attachConnectorChip = async () => {
    const options = await triggerMentionMenu();
    const availableConnectors = availableConnectorNames(options);
    const option = findConnectorOption(options);
    if (!option) {
      return { ok: false, reason: "connector_not_found", availableConnectors };
    }
    const clicked = clickOption(option);
    if (!clicked) {
      return { ok: false, reason: "connector_not_found", availableConnectors };
    }
    const deadline = Date.now() + mentionWaitMs;
    while (Date.now() < deadline) {
      if (hasConnectorChip()) {
        return { ok: true, availableConnectors };
      }
      await sleep(Math.max(1, Math.min(40, deadline - Date.now())));
    }
    return { ok: false, reason: "connector_not_found", availableConnectors };
  };

  const RESPONSE_SELECTOR = "message-content, model-response, .model-response-text";
  const collectResponses = () => Array.from(document.querySelectorAll(RESPONSE_SELECTOR));
  const responsesBefore = collectResponses();
  const responseCountBefore = responsesBefore.length;
  const lastResponseTailBefore = responsesBefore.length
    ? txt(responsesBefore[responsesBefore.length - 1]).slice(-4000)
    : "";

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      textboxReady: true,
      hasDraft: txt(textbox).length > 0,
      sendBtnReady: !!(findSendBtn() && !findSendBtn().disabled),
      responseCountBefore,
      lastResponseTailBefore,
      draftLength: txt(textbox).length,
      connectorName,
      connectorAttached: hasConnectorChip(),
    };
  }

  const removeBlankClass = () => {
    try {
      if (textbox.classList && typeof textbox.classList.remove === "function") {
        textbox.classList.remove("ql-blank");
      } else if (typeof textbox.className === "string") {
        textbox.className = textbox.className
          .replace(/\bql-blank\b/g, "")
          .replace(/\s+/g, " ")
          .trim();
      }
    } catch {}
  };

  const clearEditor = () => {
    try {
      if (typeof textbox.focus === "function") textbox.focus();
    } catch {}
    try {
      if (typeof document.execCommand === "function") {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
    } catch {}
    try {
      while (textbox.firstChild) textbox.removeChild(textbox.firstChild);
    } catch {
      try {
        textbox.textContent = "";
      } catch {}
    }
  };

  const moveCursorToEnd = () => {
    try {
      if (typeof textbox.focus === "function") textbox.focus();
      const selection =
        typeof document.getSelection === "function"
          ? document.getSelection()
          : typeof window !== "undefined" && window.getSelection
            ? window.getSelection()
            : null;
      if (!selection || typeof document.createRange !== "function") return;
      const range = document.createRange();
      if (typeof range.selectNodeContents === "function") range.selectNodeContents(textbox);
      else if (typeof range.selectNode === "function") range.selectNode(textbox);
      if (typeof range.collapse === "function") range.collapse(false);
      if (typeof selection.removeAllRanges === "function") selection.removeAllRanges();
      if (typeof selection.addRange === "function") selection.addRange(range);
    } catch {}
  };

  const dispatchDraftEvents = (inputType, data) => {
    try {
      const init = { bubbles: true, inputType };
      if (data !== undefined) init.data = data;
      const event =
        typeof InputEvent === "function"
          ? new InputEvent("input", init)
          : new Event("input", { bubbles: true });
      textbox.dispatchEvent(event);
    } catch {}
    try {
      textbox.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {}
  };

  const existingDraftNodes = clearExisting
    ? []
    : Array.from(textbox.childNodes || textbox.children || []);

  const restoreExistingDraft = () => {
    if (clearExisting) {
      clearEditor();
      return;
    }
    try {
      while (textbox.firstChild) textbox.removeChild(textbox.firstChild);
      for (let i = 0; i < existingDraftNodes.length; i += 1) {
        textbox.appendChild(existingDraftNodes[i]);
      }
    } catch {}
  };

  const writeParagraphs = (value, inputType, data, append = false) => {
    if (!append) {
      while (textbox.firstChild) textbox.removeChild(textbox.firstChild);
    }
    const lines = String(value).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const p = document.createElement("p");
      if (line === "") {
        const br = document.createElement("br");
        p.appendChild(br);
      } else {
        p.textContent = line;
      }
      textbox.appendChild(p);
    }
    removeBlankClass();
    moveCursorToEnd();
    dispatchDraftEvents(inputType, data);
  };

  const tryPasteFallback = () => {
    try {
      const DT =
        typeof DataTransfer !== "undefined"
          ? DataTransfer
          : typeof globalThis !== "undefined"
            ? globalThis.DataTransfer
            : null;
      const CE =
        typeof ClipboardEvent !== "undefined"
          ? ClipboardEvent
          : typeof globalThis !== "undefined"
            ? globalThis.ClipboardEvent
            : null;
      if (typeof DT !== "function" || typeof CE !== "function") return false;
      const dataTransfer = new DT();
      if (!dataTransfer || typeof dataTransfer.setData !== "function") return false;
      dataTransfer.setData("text/plain", text);
      let pasteEvent;
      try {
        pasteEvent = new CE("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dataTransfer,
        });
      } catch {
        pasteEvent = new CE("paste", { bubbles: true, cancelable: true });
      }
      if (!pasteEvent.clipboardData) {
        try {
          pasteEvent.clipboardData = dataTransfer;
        } catch {}
      }
      if (!pasteEvent.clipboardData) {
        try {
          Object.defineProperty(pasteEvent, "clipboardData", {
            value: dataTransfer,
            configurable: true,
          });
        } catch {}
      }
      if (typeof textbox.focus === "function") textbox.focus();
      return textbox.dispatchEvent(pasteEvent) !== false;
    } catch {
      return false;
    }
  };

  const waitForSendBtn = async () => {
    const wait = Math.max(0, Number(waitMs) || 0);
    const deadline = Date.now() + wait;
    let sendBtn = findSendBtn();
    while ((!sendBtn || sendBtn.disabled) && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await sleep(Math.max(1, Math.min(80, remaining)));
      sendBtn = findSendBtn();
    }
    return sendBtn;
  };

  const isMultiline = text.includes("\n");
  const writePrompt = () => {
    if (isMultiline) {
      if (clearExisting) clearEditor();
      writeParagraphs(text, "insertFromPaste", undefined, !clearExisting);
    } else {
      textbox.focus();
      if (clearExisting) {
        try {
          if (typeof document.execCommand === "function") {
            document.execCommand("selectAll", false, null);
            document.execCommand("delete", false, null);
          }
        } catch {}
      } else {
        moveCursorToEnd();
      }
      let inserted = false;
      try {
        if (typeof document.execCommand === "function") {
          inserted = document.execCommand("insertText", false, text);
        }
      } catch {
        inserted = false;
      }
      if (!inserted) {
        writeParagraphs(text, "insertText", text, !clearExisting);
      } else {
        dispatchDraftEvents("insertText", text);
      }
    }
  };
  const preservedChips = [];
  {
    const seen = new Set();
    for (const el of [...collectDescendants(textbox), ...safeQueryAll(document, CHIP_SELECTOR)]) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (!isChipLike(el)) continue;
      if (!chipLabelOf(el).includes(connectorLabel)) continue;
      preservedChips.push(el);
    }
  }
  writePrompt();
  if (preservedChips.length && !hasConnectorChip()) {
    for (const chip of preservedChips) {
      try {
        textbox.appendChild(chip);
      } catch {}
    }
  }

  // Wait for Angular to swap the microphone button for the enabled Send button.
  let sendBtn = await waitForSendBtn();
  if ((!sendBtn || sendBtn.disabled) && isMultiline) {
    restoreExistingDraft();
    moveCursorToEnd();
    if (tryPasteFallback()) {
      removeBlankClass();
      sendBtn = await waitForSendBtn();
    }
  }

  const actualDraftRaw = txt(textbox);
  const draftLength = actualDraftRaw.length;
  const draftMatches = matchesExpectedDraft(actualDraftRaw);
  if (!draftMatches) {
    return {
      ok: false,
      reason: "draft_mismatch",
      draftLength,
      responseCountBefore,
    };
  }
  if (!sendBtn || sendBtn.disabled) {
    return {
      ok: false,
      reason: "send_button_not_ready",
      draftLength,
      responseCountBefore,
    };
  }

  const draftMatchesAfterRewrite = () => matchesExpectedDraft(txt(textbox));
  let connectorAttached = hasConnectorChip();
  let connectorAction = connectorAttached
    ? "already_present"
    : attachConnector
      ? "not_attempted"
      : "not_requested";
  let availableConnectors = null;
  if (attachConnector && !connectorAttached) {
    const attachResult = await attachConnectorChip();
    if (attachResult && attachResult.ok === true) {
      connectorAttached = true;
      connectorAction = "inserted";
    } else {
      availableConnectors = Array.isArray(attachResult?.availableConnectors)
        ? attachResult.availableConnectors
        : [];
      removeTrailingAt();
      if (requireConnector) {
        return {
          ok: false,
          sent: false,
          reason: "connector_not_found",
          connectorName,
          availableConnectors,
          draftLength: txt(textbox).length,
          responseCountBefore,
        };
      }
      connectorAction = "not_found";
      if (!draftMatchesAfterRewrite()) {
        writePrompt();
      }
    }
  }

  const rawConfirmWait = Number(options.confirmWaitMs);
  const confirmWaitMs =
    options.confirmWaitMs !== undefined &&
    options.confirmWaitMs !== null &&
    Number.isFinite(rawConfirmWait) &&
    rawConfirmWait >= 0
      ? rawConfirmWait
      : Math.max(400, Math.min(3000, Number(waitMs) || 0));
  sendBtn.click();
  const confirmDeadline = Date.now() + confirmWaitMs;
  let responseCountAfter = responseCountBefore;
  let confirmed = false;
  while (true) {
    responseCountAfter = collectResponses().length;
    if (responseCountAfter > responseCountBefore || isRunning()) {
      confirmed = true;
      break;
    }
    if (Date.now() >= confirmDeadline) break;
    await sleep(Math.max(1, Math.min(80, confirmDeadline - Date.now())));
  }

  if (!confirmed) {
    return {
      ok: false,
      sent: false,
      reason: "send_not_confirmed",
      draftLength,
      responseCountBefore,
      responseCountAfter,
      url: String(location.href || ""),
      connectorName,
      connectorAttached,
      connectorAction,
      ...(availableConnectors ? { availableConnectors } : {}),
    };
  }

  return {
    ok: true,
    sent: true,
    sentLength: text.length || draftLength,
    responseCountBefore,
    responseCountAfter,
    lastResponseTailBefore,
    draftLength,
    url: String(location.href || ""),
    connectorName,
    connectorAttached,
    connectorAction,
    ...(availableConnectors ? { availableConnectors } : {}),
  };
}
