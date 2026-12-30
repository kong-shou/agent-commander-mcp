async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500, singleLine = false } = options;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  const responsesBefore = Array.from(
    document.querySelectorAll("message-content, model-response, .model-response-text")
  );
  const responseCountBefore = responsesBefore.length;
  const lastResponseTailBefore = responsesBefore.length
    ? txt(responsesBefore[responsesBefore.length - 1]).slice(-4000)
    : "";

  let text = typeof prompt === "string" ? prompt : "";
  text = text.replace(/\r\n?/g, "\n");
  if (singleLine) {
    text = text.replace(/\n+/g, " ");
  }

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

  let wroteDraft = false;

  const writeParagraphs = (value, inputType, data) => {
    while (textbox.firstChild) textbox.removeChild(textbox.firstChild);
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
    wroteDraft = true;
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
  if (text.length > 0) {
    isMultiline = text.includes("\n");
    if (isMultiline) {
      clearEditor();
      writeParagraphs(text, "insertFromPaste");
    } else {
      textbox.focus();
      if (clearExisting) {
        try {
          if (typeof document.execCommand === "function") {
            document.execCommand("selectAll", false, null);
            document.execCommand("delete", false, null);
          }
        } catch {}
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
        writeParagraphs(text, "insertText", text);
      } else {
        wroteDraft = true;
        dispatchDraftEvents("insertText", text);
      }
    }
  }

  // Wait for Angular to swap the microphone button for the enabled Send button.
  let sendBtn = await waitForSendBtn();
  if ((!sendBtn || sendBtn.disabled) && isMultiline) {
    clearEditor();
    moveCursorToEnd();
    if (tryPasteFallback()) {
      removeBlankClass();
      sendBtn = await waitForSendBtn();
    }
  }

  const draftLength = wroteDraft ? txt(textbox).length || text.length : txt(textbox).length;
  if (!sendBtn || sendBtn.disabled) {
    return {
      ok: false,
      reason: "send_button_not_ready",
      draftLength,
      responseCountBefore,
    };
  }

  sendBtn.click();
  await sleep(150);

  return {
    ok: true,
    sent: true,
    sentLength: text.length || draftLength,
    responseCountBefore,
    lastResponseTailBefore,
    draftLength,
    url: String(location.href || ""),
  };
}
