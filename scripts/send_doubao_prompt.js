async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500 } = options;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const buttons = () => Array.from(document.querySelectorAll("button"));
  const isRunning = () =>
    buttons().some(
      (b) =>
        !b.disabled &&
        /停止|中断|Stop|Cancel/i.test(attr(b, "aria-label") + attr(b, "data-testid") + txt(b))
    );
  const findSendBtn = () =>
    buttons().find(
      (b) =>
        /send|发送/i.test(attr(b, "aria-label") + attr(b, "data-testid") + txt(b)) &&
        !/stop|停止/i.test(attr(b, "aria-label") + txt(b))
    );

  if (isRunning()) {
    return { ok: false, reason: "running", message: "Doubao is currently generating a response." };
  }

  const editor = document.querySelector(
    '.ProseMirror[contenteditable="true"], [data-testid="chat_input_input"], textarea'
  );
  if (!editor) {
    return { ok: false, reason: "textbox_not_found" };
  }

  const responseCountBefore = document.querySelectorAll(
    '[data-testid="receive_message"], [class*="message-content"]'
  ).length;

  if (dryRun) {
    const draft = editor.value !== undefined ? String(editor.value).trim() : txt(editor);
    return {
      ok: true,
      dryRun: true,
      textboxReady: true,
      hasDraft: draft.length > 0,
      sendBtnReady: !!(findSendBtn() && !findSendBtn().disabled),
      responseCountBefore,
    };
  }

  const text = typeof prompt === "string" ? prompt : "";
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

  await sleep(150);
  return {
    ok: true,
    sent: true,
    sentLength: text.length,
    responseCountBefore,
  };
}
