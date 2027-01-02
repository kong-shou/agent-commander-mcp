() => {
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const href = String(location.href || "");
  const sessionMatch = href.match(/\/chat\/(\d+)(?:[/?#]|$)/);
  const workspaceMatch = href.match(/\/chat\/workspace\/(\d+)(?:[/?#]|$)/);
  const sessionId = sessionMatch ? sessionMatch[1] : null;
  const workspaceId = workspaceMatch ? workspaceMatch[1] : null;

  // Editor locating is shared with send_doubao_prompt.js / doubao_control.js:
  // only provably editable nodes count, and the composer subtree wins over
  // global matches. `[data-testid="chat_input_input"]` is a plain wrapper, so it
  // is never returned as the editor (it used to be, which made status report a
  // ready textbox while send wrote into a non-editable container).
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
    if (typeof el.getAttribute !== "function") return true;
    return String(el.getAttribute("contenteditable") || "").toLowerCase() === "true";
  };
  let editor = null;
  let editorSelector = null;
  for (const selector of EDITOR_SELECTORS) {
    let node = null;
    try {
      node = document.querySelector(selector);
    } catch {
      node = null;
    }
    if (!node) continue;
    if (isEditableNode(node)) {
      editor = node;
      editorSelector = selector;
      break;
    }
  }
  const editorEditable = isEditableNode(editor);
  const draftText = editor ? (editor.value !== undefined ? String(editor.value).trim() : txt(editor)) : "";

  const buttons = Array.from(document.querySelectorAll("button"));
  const stopBtn = buttons.some(
    (b) =>
      !b.disabled &&
      /停止|中断|Stop|Cancel/i.test(attr(b, "aria-label") + attr(b, "data-testid") + txt(b))
  );
  const sendBtn = buttons.find(
    (b) =>
      /send|发送/i.test(attr(b, "aria-label") + attr(b, "data-testid") + txt(b)) &&
      !/stop|停止/i.test(attr(b, "aria-label") + txt(b))
  );

  // Prefer explicit receive_message nodes, then fall back to generic message/markdown containers.
  let messages = Array.from(document.querySelectorAll('[data-testid="receive_message"]'));
  if (messages.length === 0) {
    messages = Array.from(
      document.querySelectorAll('[class*="message-content"], [class*="markdown"]')
    );
  }

  let lastNonEmpty = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = txt(messages[i]);
    if (t) {
      lastNonEmpty = t;
      break;
    }
  }
  const tail = lastNonEmpty.slice(-4000);

  // Scan the live page body independently from the last non-empty
  // receive_message node: Work often shows progress in a separate placeholder
  // while the most recent text-bearing message is still an older response.
  const bodyText = String((document.body && document.body.innerText) || "");
  const bodyTail = bodyText.slice(-4000);

  // In-progress placeholder replies: while a task runs in the background Doubao
  // fills the response bubble with a bare status line ("正在工作中",
  // "正在联网搜索", ...). Only a standalone placeholder counts — a complete
  // report that merely contains these words is still idle.
  const PLACEHOLDER_MAX_CHARS = 60;
  const placeholderLineRe =
    /^(?:正在工作中|正在思考|思考中|正在联网搜索|联网搜索中|正在搜索|搜索中|正在生成|生成中|正在处理中|处理中|继续处理任务中|正在执行工具|执行工具中|正在调用工具|调用工具中|Working(?:\s+on\s+it)?|Thinking|Searching|Generating|Processing|Loading)(?:\s*(?:\.|。|…|·)+)?$/i;
  const normalizePlaceholderLine = (line) =>
    String(line || "")
      .replace(/^[\s\-•*·]+/, "")
      .replace(/[\s\-•*·]+$/, "");
  const isPlaceholderLine = (line) => placeholderLineRe.test(normalizePlaceholderLine(line));
  const textLines = (text) =>
    String(text || "")
      .split(/\r?\n/)
      .map(normalizePlaceholderLine)
      .filter(Boolean);
  const isPlaceholderReply = (text) => {
    const raw = String(text || "").trim();
    if (!raw || raw.length > PLACEHOLDER_MAX_CHARS) return false;
    const lines = textLines(raw);
    return lines.length > 0 && lines.every(isPlaceholderLine);
  };
  const tailLines = textLines(bodyTail).slice(-4);
  const bodyHasSharedTime = /共用时/.test(bodyTail);
  const replyPlaceholder = isPlaceholderReply(lastNonEmpty);
  const bodyPlaceholder =
    !bodyHasSharedTime && !isPlaceholderReply(lastNonEmpty) && tailLines.some(isPlaceholderLine);
  const bodyBusy = replyPlaceholder || bodyPlaceholder;
  // Match seconds, minutes (分/分钟), and hours (小时) — e.g. "已处理 2 分 59 秒" —
  // so Doubao Work tasks running longer than 60s are not mistaken for idle.
  const progressRe = /已处理\s*(?:\d+\s*(?:小时|分钟|分|秒)\s*)+/;
  const bodyHasProgress = progressRe.test(bodyTail);
  const legacyProgress =
    progressRe.test(tail) && !/共用时/.test(tail);
  const progressBusy =
    (bodyHasProgress && !bodyHasSharedTime) ||
    (!bodyHasProgress && !bodyHasSharedTime && legacyProgress);
  const state = stopBtn || bodyBusy || progressBusy ? "running" : "idle";

  return {
    state,
    title: document.title,
    url: href,
    // Multi-view identity (`?viewId=101` on doubao-launcher/chat): lets a wake
    // monitor prove it is reading the view that issued the request.
    viewId: (() => {
      const m = String(href || "").match(/[?&#]viewId=([^&#\s]+)/i);
      if (!m) return null;
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    })(),
    sessionId,
    workspaceId,
    inWorkspace: Boolean(workspaceId),
    textboxReady: !!editor,
    editorSelector,
    editorEditable,
    hasDraft: draftText.length > 0,
    canSend: !!(sendBtn && !sendBtn.disabled),
    stopBtn,
    responseCount: messages.length,
    lastResponseTail: tail,
  };
}
