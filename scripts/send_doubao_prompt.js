async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500, skipWrite = false } = options;
  const rawConfirmWait = Number(options.confirmWaitMs);
  const confirmWaitMs =
    Number.isFinite(rawConfirmWait) && rawConfirmWait >= 0 ? rawConfirmWait : 1500;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const href = () => String(location.href || "");
  const parseSessionId = (u) => {
    const m = String(u || "").match(/\/chat\/(\d+)(?:[/?#]|$)/);
    return m ? m[1] : null;
  };
  const parseWorkspaceId = (u) => {
    const m = String(u || "").match(/\/chat\/workspace\/(\d+)(?:[/?#]|$)/);
    return m ? m[1] : null;
  };

  const text = typeof prompt === "string" ? prompt : "";
  if (!text.trim()) {
    return { ok: false, sent: false, reason: "empty_prompt" };
  }

  const buttons = () => Array.from(document.querySelectorAll("button"));
  const bodyText = () => String((document.body && document.body.innerText) || "");
  const bodyTail = () => bodyText().slice(-4000);
  const isStopRunning = () =>
    buttons().some(
      (b) =>
        !b.disabled &&
        /停止|中断|Stop|Cancel/i.test(attr(b, "aria-label") + attr(b, "data-testid") + txt(b))
    );
  const isBodyRunning = () => /继续处理任务中|正在思考|正在生成/.test(bodyTail());
  const isProgressRunning = () => {
    const t = bodyTail();
    return (
      /已处理\s*(?:\d+\s*(?:小时|分钟|分|秒)\s*)+/.test(t) && !/共用时/.test(t)
    );
  };

  if (isStopRunning() || isBodyRunning() || isProgressRunning()) {
    return { ok: false, reason: "running", message: "Doubao is currently generating a response." };
  }

  // ---------------------------------------------------------------------------
  // P0-1 editable-only editor resolution.
  //
  // The real Doubao composer nests a tiptap/ProseMirror editing surface inside
  // wrapper containers:
  //   [data-testid="chat_input"]
  //     [data-testid="chat_input_input"]      <- plain wrapper, NOT editable
  //       .ProseMirror[contenteditable=true]  <- the only writable node
  // Selecting the wrapper and writing `textContent` destroys the editor (React
  // re-render drops the caret, the send button stays disabled, and the page can
  // end up with a duplicated/detached draft). Only nodes that are provably
  // editable are candidates, and the composer subtree always wins.
  // ---------------------------------------------------------------------------
  const CHAT_INPUT_SCOPE = '[data-testid="chat_input"]';
  const EDITOR_SELECTORS = [
    '[data-testid="chat_input"] .ProseMirror',
    '[data-testid="chat_input"] [contenteditable="true"]',
    '[data-testid="chat_input"] textarea',
    '.ProseMirror[contenteditable="true"]',
    '.ProseMirror',
    'textarea',
    '[contenteditable="true"]',
  ];

  const isEditableNode = (el) => {
    if (!el) return false;
    if (String(el.tagName || "").toUpperCase() === "TEXTAREA") return true;
    if (el.isContentEditable === true) return true;
    if (typeof el.getAttribute !== "function") {
      // Opaque node (legacy DOM shim / element stub without attributes): it
      // cannot be proven non-editable, so do not refuse a previously working
      // document shape just because it exposes no attribute reader.
      return true;
    }
    const ce = String(el.getAttribute("contenteditable") || "").toLowerCase();
    return ce === "true";
  };

  const isVisible = (el) => {
    if (!el) return false;
    if (el.hidden === true) return false;
    if (typeof el.getClientRects === "function") {
      try {
        if (el.getClientRects().length === 0) return false;
      } catch {
        /* fall through: assume visible when measurement is unavailable */
      }
    }
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(el);
        if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      } catch {
        /* ignore */
      }
    }
    return true;
  };

  const isDisabledNode = (el) => {
    if (!el) return true;
    if (el.disabled === true) return true;
    const marked = String(
      attr(el, "aria-disabled") || attr(el, "data-disabled") || ""
    ).toLowerCase();
    return marked === "true";
  };

  const resolveEditor = () => {
    const rejected = [];
    for (const selector of EDITOR_SELECTORS) {
      let node = null;
      try {
        node = document.querySelector(selector);
      } catch {
        node = null;
      }
      if (!node) continue;
      if (isEditableNode(node)) return { editor: node, editorSelector: selector, rejected };
      rejected.push(selector);
    }
    return { editor: null, editorSelector: null, rejected };
  };

  const sendOnly = options.sendOnly === true;
  const resolved = resolveEditor();
  const editor = resolved.editor;
  const editorSelector = resolved.editorSelector;
  const rejectedSelectors = resolved.rejected;

  const composerPresent = () => {
    try {
      return Boolean(
        document.querySelector(CHAT_INPUT_SCOPE) ||
          document.querySelector('[data-testid="chat_input_input"]')
      );
    } catch {
      return false;
    }
  };
  // Footprint of the whole composer subtree. Needed when the live client renders
  // the composer as a canvas-backed guidance surface with no editable node: the
  // only observable "draft was taken / cleared" signal is this subtree's text.
  const composerTextLen = () => {
    try {
      const el = document.querySelector(CHAT_INPUT_SCOPE);
      return el ? String(el.textContent || "").length : 0;
    } catch {
      return 0;
    }
  };

  const diagnosticsBase = () => ({
    url: href(),
    editorSelector: editorSelector || null,
    editorEditable: Boolean(editor && isEditableNode(editor)),
    rejectedSelectors: rejectedSelectors.length ? rejectedSelectors.slice() : undefined,
  });

  if (!editor && !sendOnly) {
    // Distinguish "no composer at all" from the real-client shape where the
    // composer exists but exposes no DOM-editable node (the live client can
    // render it as a canvas-backed guidance surface). The latter must still be
    // reported as editor_not_editable — it is the exact state in which the old
    // `textContent` fallback destroyed the wrapper.
    const composerFound = composerPresent();
    // A wrapper was found but it is not editable -> explicit, non-destructive
    // refusal. Nothing was written and nothing was clicked.
    if (rejectedSelectors.length || composerFound) {
      return {
        ok: false,
        sent: false,
        reason: "editor_not_editable",
        message:
          "Doubao composer exposes no editable node (only non-editable containers); refusing to write textContent into them.",
        ...diagnosticsBase(),
        composerFound,
        editableNodeCount: 0,
        sendButtonFound: false,
        writeTextLength: 0,
        writeStrategy: "none",
        clicked: "none",
        signals: {
          url_changed: false,
          editor_cleared: false,
          response_count: false,
          running: false,
        },
      };
    }
    return {
      ok: false,
      sent: false,
      reason: "textbox_not_found",
      ...diagnosticsBase(),
      composerFound: false,
      editableNodeCount: 0,
      sendButtonFound: false,
      writeTextLength: 0,
      writeStrategy: "none",
      clicked: "none",
    };
  }

  const editorEditable = Boolean(editor) && isEditableNode(editor);
  if (!sendOnly && !editorEditable) {
    return {
      ok: false,
      sent: false,
      reason: "editor_not_editable",
      message: "Resolved composer node is not editable; refusing destructive write.",
      ...diagnosticsBase(),
      composerFound: composerPresent(),
      editableNodeCount: 0,
      sendButtonFound: false,
      writeTextLength: 0,
      writeStrategy: "none",
      clicked: "none",
    };
  }

  const editorText = () => {
    if (!editor) return "";
    if (editor.value !== undefined) return String(editor.value).trim();
    return String(editor.innerText || editor.textContent || "").trim();
  };

  // Keyboard fallback target. In sendOnly mode the DOM-editable node may not
  // exist at all (canvas-backed composer), so the focused element — which the
  // adapter focused through a real CDP click — is the correct receiver.
  const editorKeyTarget = () => {
    if (editor) return editor;
    try {
      if (document.activeElement && document.activeElement !== document.body) return document.activeElement;
    } catch {
      /* ignore */
    }
    return document.body || null;
  };

  // Send button lookup is scoped to the composer container first: a global
  // `document.querySelectorAll("button")` sweep can hit sidebar / toolbar
  // controls whose label merely contains "send". The button must also be
  // visible and enabled, otherwise the caller gets send_not_confirmed instead
  // of a blind Enter keydown into the wrong element.
  const composerRoot = () => {
    try {
      const root = document.querySelector(CHAT_INPUT_SCOPE);
      if (root) return root;
    } catch {
      /* ignore */
    }
    try {
      if (editor && typeof editor.closest === "function") {
        const scoped = editor.closest(CHAT_INPUT_SCOPE);
        if (scoped) return scoped;
      }
    } catch {
      /* ignore */
    }
    return null;
  };

  const labelOf = (el) => attr(el, "aria-label") + attr(el, "data-testid") + txt(el);
  const looksLikeSend = (el) =>
    /send|发送/i.test(labelOf(el)) && !/stop|停止/i.test(attr(el, "aria-label") + txt(el));

  const findSendBtn = () => {
    const scopes = [];
    const root = composerRoot();
    if (root) scopes.push(root);
    scopes.push(document);
    for (const scope of scopes) {
      let list = [];
      try {
        list = Array.from(scope.querySelectorAll("button"));
      } catch {
        list = [];
      }
      const hit = list.find((b) => looksLikeSend(b) && isVisible(b) && !isDisabledNode(b));
      if (hit) return hit;
    }
    return null;
  };

  // Record the pre-send baseline on the page we are actually sending into
  // (same selectors/fallback as check_doubao_status.js so wake detection lines up).
  const getMessages = () => {
    let messages = Array.from(document.querySelectorAll('[data-testid="receive_message"]'));
    if (messages.length === 0) {
      messages = Array.from(document.querySelectorAll('[class*="message-content"], [class*="markdown"]'));
    }
    return messages;
  };
  const messagesBefore = getMessages();
  let lastNonEmpty = "";
  for (let i = messagesBefore.length - 1; i >= 0; i--) {
    const t = txt(messagesBefore[i]);
    if (t) {
      lastNonEmpty = t;
      break;
    }
  }
  const responseCountBefore = messagesBefore.length;
  const lastResponseTailBefore = lastNonEmpty.slice(-4000);
  const urlBefore = href();
  const sessionIdBefore = parseSessionId(urlBefore);
  const workspaceIdBefore = parseWorkspaceId(urlBefore);

  const meta = {
    responseCountBefore,
    lastResponseTailBefore,
    sessionId: sessionIdBefore,
    workspaceId: options.workspaceId || workspaceIdBefore || null,
    workspaceTitle: options.workspaceTitle || null,
    workspaceCreated: options.workspaceCreated === true,
    switchedConversation: options.switchedConversation === true,
    newChat: options.newChat === true,
    chatMode: options.chatMode || null,
  };

  const diagnostics = (extra = {}) => ({
    editorSelector: editorSelector || null,
    editorEditable,
    editorTag: String((editor && editor.tagName) || ""),
    sendButtonFound: extra.sendButtonFound === true,
    writeTextLength: extra.writeTextLength || 0,
    writeStrategy: extra.writeStrategy || "none",
    clicked: extra.clicked || "none",
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => !["sendButtonFound", "writeTextLength", "writeStrategy", "clicked"].includes(k))),
  });

  if (dryRun) {
    const draft = editor.value !== undefined ? String(editor.value).trim() : txt(editor);
    const sendBtnDry = findSendBtn();
    return {
      ok: true,
      dryRun: true,
      textboxReady: true,
      hasDraft: draft.length > 0,
      sendBtnReady: Boolean(sendBtnDry && !isDisabledNode(sendBtnDry)),
      ...meta,
      ...diagnostics({ sendButtonFound: Boolean(sendBtnDry) }),
    };
  }

  // ---------------------------------------------------------------------------
  // Write. `execCommand("insertText")` is trusted because it goes through the
  // same editing pipeline as real typing. When it fails we DO NOT fall back to
  // `editor.textContent = text` (that detaches the ProseMirror node and breaks
  // the composer). We report write_failed with retryWithCdp so the adapter can
  // escalate to CDP Input.insertText against a focused editable node.
  // ---------------------------------------------------------------------------
  const setNativeValue = (el, value) => {
    try {
      const win = (el.ownerDocument && el.ownerDocument.defaultView) || null;
      const Proto =
        String(el.tagName || "").toUpperCase() === "TEXTAREA"
          ? (win && win.HTMLTextAreaElement) ||
            (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement : null)
          : (win && win.HTMLInputElement) ||
            (typeof HTMLInputElement !== "undefined" ? HTMLInputElement : null);
      const desc = Proto ? Object.getOwnPropertyDescriptor(Proto.prototype, "value") : null;
      if (desc && typeof desc.set === "function") {
        desc.set.call(el, value);
        return true;
      }
    } catch {
      /* fall through to plain assignment */
    }
    try {
      el.value = value;
      return true;
    } catch {
      return false;
    }
  };

  const dispatchInput = (el, value) => {
    try {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
    } catch {
      try {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } catch {
        /* ignore */
      }
    }
    try {
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {
      /* ignore */
    }
  };

  const writeEditor = (el, value) => {
    if (!isEditableNode(el)) return null;
    try {
      if (typeof el.focus === "function") el.focus();
    } catch {
      /* ignore */
    }

    if (String(el.tagName || "").toUpperCase() === "TEXTAREA") {
      if (clearExisting) setNativeValue(el, "");
      if (!setNativeValue(el, value)) return null;
      dispatchInput(el, value);
      return "textarea_native_setter";
    }

    // Place the caret inside the editable surface before insertText, otherwise
    // execCommand is a no-op on an unfocused contenteditable.
    let caretReady = false;
    try {
      const doc = el.ownerDocument || document;
      const win = (doc && doc.defaultView) || null;
      const sel =
        (typeof getSelection === "function" && getSelection()) ||
        (win && typeof win.getSelection === "function" && win.getSelection()) ||
        null;
      if (sel && doc && typeof doc.createRange === "function") {
        const range = doc.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        if (typeof sel.removeAllRanges === "function") sel.removeAllRanges();
        if (typeof sel.addRange === "function") sel.addRange(range);
        caretReady = true;
      }
    } catch {
      caretReady = false;
    }

    if (clearExisting) {
      try {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      } catch {
        /* ignore */
      }
    }

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, value) === true;
    } catch {
      inserted = false;
    }
    if (!inserted) return null;
    dispatchInput(el, value);
    return caretReady ? "execCommand_insertText" : "execCommand_insertText_unfocused";
  };

  let writeStrategy = "none";
  let writeTextLength = 0;
  if (skipWrite) {
    // The adapter already typed the text through CDP Input.insertText.
    writeStrategy = "cdp_insert_text";
    writeTextLength = text.length;
    // If the CDP typing never landed, an empty editor must not be mistaken for
    // "prompt was accepted and cleared" later on. Report it as write_failed so
    // the adapter can retype instead of reporting a phantom success.
    if (!sendOnly && editorText().length === 0) {
      return {
        ok: false,
        sent: false,
        reason: "write_failed",
        message: "skipWrite was requested but the editor is still empty: the CDP insertText did not land.",
        retryWithCdp: true,
        skipWriteNotLanded: true,
        ...meta,
        ...diagnostics({ sendButtonFound: Boolean(findSendBtn()) }),
        signals: {
          url_changed: false,
          editor_cleared: false,
          response_count: false,
          running: false,
        },
      };
    }
  } else if (text.length > 0) {
    if (!isEditableNode(editor)) {
      return {
        ok: false,
        sent: false,
        reason: "editor_not_editable",
        message: "Editor became non-editable before write; refusing destructive write.",
        ...meta,
        ...diagnostics(),
      };
    }
    const strategy = writeEditor(editor, text);
    if (!strategy) {
      return {
        ok: false,
        sent: false,
        reason: "write_failed",
        message:
          "execCommand insertText did not reach the editable surface; no destructive fallback was applied.",
        retryWithCdp: true,
        ...meta,
        ...diagnostics({ sendButtonFound: Boolean(findSendBtn()) }),
      };
    }
    writeStrategy = strategy;
    writeTextLength = text.length;
  }

  const deadline = Date.now() + waitMs;
  let sendBtn = findSendBtn();
  while (!sendBtn && Date.now() < deadline) {
    await sleep(80);
    sendBtn = findSendBtn();
  }
  const sendButtonFound = Boolean(sendBtn);
  // `editor_cleared` must mean "there was a draft and now there is not", not
  // "the editor happens to be empty". Without this baseline an empty composer
  // confirms every send and turns a dropped prompt into a fake success.
  const editorEmptyBeforeSend = editorText().length === 0;
  const composerLenBeforeSend = sendOnly ? composerTextLen() : 0;

  let clicked = "none";
  if (sendBtn && !isDisabledNode(sendBtn)) {
    try {
      sendBtn.click();
      clicked = "button";
    } catch {
      clicked = "button_click_error";
    }
  } else if (editorEditable || (sendOnly && editorKeyTarget())) {
    // Only an editable composer (or, in sendOnly mode, the browser's currently
    // focused element) gets the keyboard fallback: sending Enter into a random
    // non-editable container is a blind keystroke.
    try {
      editorKeyTarget().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })
      );
      clicked = "enter";
    } catch {
      clicked = "enter_dispatch_error";
    }
  }

  // A click or synthetic Enter is only a trigger: prove that the page actually
  // accepted the prompt before reporting sent:true so wake isn't armed on a
  // silently dropped message. All four signals are always measured (never
  // short-circuited) so a failure report says exactly which ones were cold.
  const signals = {
    url_changed: false,
    editor_cleared: false,
    response_count: false,
    running: false,
  };
  const SIGNAL_ORDER = ["url_changed", "editor_cleared", "response_count", "running"];
  const measureSignals = () => {
    signals.url_changed = href() !== urlBefore;
    signals.editor_cleared = sendOnly
      ? composerLenBeforeSend > 0 && composerTextLen() === 0
      : !editorEmptyBeforeSend && editorText().length === 0;
    signals.response_count = getMessages().length > responseCountBefore;
    signals.running = isStopRunning() || isBodyRunning() || isProgressRunning();
    return signals;
  };

  const confirmDeadline = Date.now() + confirmWaitMs;
  let confirmedBy = null;
  while (true) {
    measureSignals();
    for (const key of SIGNAL_ORDER) {
      if (signals[key]) {
        confirmedBy = key;
        break;
      }
    }
    if (confirmedBy) break;
    if (Date.now() >= confirmDeadline) break;
    await sleep(60);
  }

  const signalSnapshot = () => ({
    url_changed: signals.url_changed,
    editor_cleared: signals.editor_cleared,
    response_count: signals.response_count,
    running: signals.running,
  });

  if (!confirmedBy) {
    return {
      ok: false,
      sent: false,
      reason: "send_not_confirmed",
      sentLength: text.length,
      ...meta,
      sessionId: parseSessionId(href()) || sessionIdBefore || null,
      workspaceId: options.workspaceId || parseWorkspaceId(href()) || workspaceIdBefore || null,
      url: href(),
      urlBefore,
      ...diagnostics({ sendButtonFound, writeTextLength, writeStrategy, clicked }),
      signals: signalSnapshot(),
      confirmWaitMs,
      retryWithCdp: clicked === "none" || !sendButtonFound,
    };
  }

  // When sending from the blank new-chat page (/chat or /chat/) or from a
  // project workspace homepage (/chat/workspace/<id>), Doubao redirects to
  // /chat/<newSessionId> once the server assigns the new conversation id.
  let startedFromNewChatOrWorkspace = false;
  try {
    const beforePath = new URL(urlBefore).pathname;
    startedFromNewChatOrWorkspace =
      /^\/chat\/?$/.test(beforePath) || /^\/chat\/workspace\/\d+(?:\/|$)/.test(beforePath);
  } catch {
    startedFromNewChatOrWorkspace = false;
  }

  let sessionId = sessionIdBefore;
  if (startedFromNewChatOrWorkspace) {
    const sessionDeadline = Date.now() + 2000;
    while (Date.now() < sessionDeadline) {
      const cur = parseSessionId(href());
      if (cur) {
        sessionId = cur;
        break;
      }
      await sleep(100);
    }
  }
  await sleep(60);
  const urlAfter = href();
  sessionId = parseSessionId(urlAfter) || sessionId;
  const workspaceId = options.workspaceId || parseWorkspaceId(urlAfter) || workspaceIdBefore || null;

  return {
    ok: true,
    sent: true,
    sentLength: text.length,
    confirmedBy,
    ...meta,
    sessionId: sessionId || null,
    workspaceId: workspaceId || null,
    url: urlAfter,
    urlBefore,
    sessionChanged: Boolean(sessionId && sessionId !== sessionIdBefore),
    ...diagnostics({ sendButtonFound, writeTextLength, writeStrategy, clicked }),
    signals: signalSnapshot(),
  };
}
