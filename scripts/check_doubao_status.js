() => {
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";

  const editor = document.querySelector(
    '.ProseMirror[contenteditable="true"], [data-testid="chat_input_input"], textarea'
  );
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
  const tail = lastNonEmpty.slice(-300);

  const bodyBusy = /继续处理任务中|正在思考|正在生成/.test((document.body?.innerText || "").slice(-500));
  const state = stopBtn || bodyBusy ? "running" : "idle";

  return {
    state,
    title: document.title,
    url: location.href,
    textboxReady: !!editor,
    hasDraft: draftText.length > 0,
    canSend: !!(sendBtn && !sendBtn.disabled),
    stopBtn,
    responseCount: messages.length,
    lastResponseTail: tail,
  };
}
