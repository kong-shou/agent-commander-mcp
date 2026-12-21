async (prompt, options = {}) => {
  const { dryRun = false, clearExisting = true, waitMs = 1500 } = options;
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
    return { ok: false, reason: "running", message: "Gemini is currently generating a response." };
  }

  const textbox = document.querySelector(
    'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
  );
  if (!textbox) {
    return { ok: false, reason: "textbox_not_found" };
  }

  const responseCountBefore = document.querySelectorAll(
    "message-content, model-response, .model-response-text"
  ).length;

  const text = typeof prompt === "string" ? prompt : "";
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      textboxReady: true,
      hasDraft: txt(textbox).length > 0,
      sendBtnReady: !!(findSendBtn() && !findSendBtn().disabled),
      responseCountBefore,
    };
  }

  if (text.length > 0) {
    textbox.focus();
    if (clearExisting) {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    }
    const inserted = document.execCommand("insertText", false, text);
    if (!inserted) {
      textbox.textContent = text;
    }
    textbox.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    textbox.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Wait for Angular to swap the microphone button for the enabled Send button.
  const deadline = Date.now() + waitMs;
  let sendBtn = findSendBtn();
  while ((!sendBtn || sendBtn.disabled) && Date.now() < deadline) {
    await sleep(80);
    sendBtn = findSendBtn();
  }

  if (!sendBtn || sendBtn.disabled) {
    return {
      ok: false,
      reason: "send_button_not_ready",
      draftLength: txt(textbox).length,
      responseCountBefore,
    };
  }

  sendBtn.click();
  await sleep(150);

  return {
    ok: true,
    sent: true,
    sentLength: text.length || txt(textbox).length,
    responseCountBefore,
  };
}
