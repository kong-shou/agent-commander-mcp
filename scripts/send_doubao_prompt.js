async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500 } = options;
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
  const findSendBtn = () =>
    buttons().find(
      (b) =>
        /send|发送/i.test(attr(b, "aria-label") + attr(b, "data-testid") + txt(b)) &&
        !/stop|停止/i.test(attr(b, "aria-label") + txt(b))
    );

  if (isStopRunning() || isBodyRunning() || isProgressRunning()) {
    return { ok: false, reason: "running", message: "Doubao is currently generating a response." };
  }

  const editor = document.querySelector(
    '.ProseMirror[contenteditable="true"], .ProseMirror, [data-testid="chat_input_input"], textarea'
  );
  if (!editor) {
    return { ok: false, reason: "textbox_not_found" };
  }
  const editorText = () => {
    if (!editor) return "";
    if (editor.value !== undefined) return String(editor.value).trim();
    return String(editor.innerText || editor.textContent || "").trim();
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

  if (dryRun) {
    const draft = editor.value !== undefined ? String(editor.value).trim() : txt(editor);
    return {
      ok: true,
      dryRun: true,
      textboxReady: true,
      hasDraft: draft.length > 0,
      sendBtnReady: !!(findSendBtn() && !findSendBtn().disabled),
      ...meta,
    };
  }

  if (text.length > 0) {
    editor.focus();
    if (editor.tagName === "TEXTAREA") {
      if (clearExisting) editor.value = "";
      editor.value = text;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      if (clearExisting) {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
      if (!document.execCommand("insertText", false, text)) {
        editor.textContent = text;
      }
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    }
    editor.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const deadline = Date.now() + waitMs;
  let sendBtn = findSendBtn();
  while ((!sendBtn || sendBtn.disabled) && Date.now() < deadline) {
    await sleep(80);
    sendBtn = findSendBtn();
  }

  if (sendBtn && !sendBtn.disabled) {
    sendBtn.click();
  } else {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  }

  // A click or synthetic Enter is only a trigger: prove that the page actually
  // accepted the prompt before reporting sent:true so wake isn't armed on a
  // silently dropped message.
  const confirmDeadline = Date.now() + confirmWaitMs;
  let confirmedBy = null;
  while (true) {
    if (href() !== urlBefore) {
      confirmedBy = "url_changed";
      break;
    }
    if (editorText().length === 0) {
      confirmedBy = "editor_cleared";
      break;
    }
    if (getMessages().length > responseCountBefore) {
      confirmedBy = "response_count";
      break;
    }
    if (isStopRunning() || isBodyRunning() || isProgressRunning()) {
      confirmedBy = "running";
      break;
    }
    if (Date.now() >= confirmDeadline) break;
    await sleep(60);
  }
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
  };
}
