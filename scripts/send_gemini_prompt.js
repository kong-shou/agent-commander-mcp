async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500, singleLine = false } = options;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const normalizeDraft = (value) =>
    String(value === undefined || value === null ? "" : value)
      .replace(/\u00A0/g, " ")
      .replace(/\r\n?/g, "\n")
      .trim();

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

  let isMultiline = false;
  isMultiline = text.includes("\n");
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
  const actualDraft = normalizeDraft(actualDraftRaw);
  const draftLength = actualDraftRaw.length;
  const draftMatches = clearExisting
    ? actualDraft === expectedText
    : actualDraft.includes(expectedText);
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
  };
}
