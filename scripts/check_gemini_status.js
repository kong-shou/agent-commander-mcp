async (options = {}) => {
  const { includeQuota = true } = options;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const queryOne = (selector) => {
    try {
      return document.querySelector ? document.querySelector(selector) : null;
    } catch {
      return null;
    }
  };
  const queryAll = (selector) => {
    try {
      if (!document.querySelectorAll) return [];
      const list = document.querySelectorAll(selector);
      return list ? Array.from(list) : [];
    } catch {
      return [];
    }
  };

  const buttons = queryAll("button");
  const responses = queryAll("message-content, model-response, .model-response-text");
  const lastResp = responses.length ? txt(responses[responses.length - 1]) : "";
  const tail = lastResp.slice(-4000);
  const stopBtn = buttons.some(
    (b) => !b.disabled && /停止回答|Stop response|停止生成/.test(attr(b, "aria-label") + txt(b))
  );
  const sendButton = buttons.find(
    (b) => /发送|Send/.test(attr(b, "aria-label") + txt(b))
  );
  const canSend = !!(sendButton && !sendButton.disabled);

  const textbox = queryOne(
    'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
  );
  const draftText = textbox ? txt(textbox) : "";

  const href = String(location.href || "");
  let accountPath = "";
  try {
    if (typeof location.pathname === "string" && location.pathname) {
      accountPath = location.pathname;
    }
  } catch {}
  if (!accountPath) {
    try {
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) && typeof URL === "function") {
        accountPath = new URL(href).pathname;
      } else {
        accountPath = href.split(/[?#]/)[0];
      }
    } catch {
      accountPath = href.split(/[?#]/)[0];
    }
  }
  const accountMatch = accountPath.match(/\/u\/(\d+)\/app(?=\/|$)/i);
  const parsedAccountIndex = accountMatch ? Number(accountMatch[1]) : 0;
  const accountIndex =
    Number.isSafeInteger(parsedAccountIndex) && parsedAccountIndex >= 0
      ? parsedAccountIndex
      : 0;

  const isElementVisible = (el) => {
    if (!el) return false;
    if (el.hidden === true) return false;
    if (attr(el, "aria-hidden") === "true") return false;
    const style = el.style || {};
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (typeof el.getBoundingClientRect === "function") {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && (Number(rect.width) <= 0 || Number(rect.height) <= 0)) {
          return false;
        }
      } catch {}
    }
    return true;
  };
  const editorAvailable = !!(
    textbox &&
    textbox.disabled !== true &&
    attr(textbox, "aria-disabled") !== "true" &&
    attr(textbox, "contenteditable") !== "false" &&
    isElementVisible(textbox)
  );

  const CONVERSATION_SELECTOR =
    "message-content, model-response, .model-response-text, user-query, .user-query, query-container, .query-content, conversation-container, .conversation-container, .conversation, chat-history, .chat-history, [data-test-id*='conversation']";
  const AUTH_CONTAINER_SELECTOR =
    '[role="alert"], [role="dialog"], [aria-modal="true"], .mat-mdc-snack-bar-label, .mat-snack-bar-container, .error-container, .error-message, .auth-error, .auth-modal, .login-error, [class*="auth-error"], [class*="login-error"], [data-test-id*="error"]';
  const normalizeSpace = (value) =>
    String(value || "")
      .replace(/\u00A0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const isConversationNode = (el) => {
    if (!el) return false;
    const tag = String(el.tagName || el.nodeName || "").toUpperCase();
    if (
      tag === "MESSAGE-CONTENT" ||
      tag === "MODEL-RESPONSE" ||
      tag === "USER-QUERY" ||
      tag === "CONVERSATION-CONTAINER" ||
      tag === "QUERY-CONTAINER" ||
      tag === "CHAT-HISTORY"
    ) {
      return true;
    }
    const cls = typeof el.className === "string" ? el.className : attr(el, "class");
    const testId = attr(el, "data-test-id");
    const id = attr(el, "id");
    return /(?:^|[\s_-])(?:conversation(?:-container)?|message-content|model-response|user-query|query-content|chat-history)(?:$|[\s_-])/i.test(
      `${cls} ${id} ${testId}`
    );
  };
  const isInConversationArea = (el) => {
    let node = el;
    let depth = 0;
    while (node && depth < 64) {
      if (isConversationNode(node)) return true;
      node = node.parentElement || node.parentNode || null;
      depth += 1;
    }
    return false;
  };
  const conversationNodes = queryAll(CONVERSATION_SELECTOR);

  // Structured Gemini tool-limit notice detection.
  //
  // Only dedicated system/alert/banner nodes OUTSIDE the assistant response
  // body (message-content / .model-response-text) may mark a hard tool-limit
  // signal. A normal answer that merely quotes or explains "工具调用已达上限"
  // lives inside message-content and must never trip toolLimitUi (P1-16).
  const TOOL_LIMIT_UI_TEXT_RE =
    /工具调用(?:次数)?已达上限|已达到?\s*工具调用(?:次数)?上限|tool[ _-]?call\s+limit/i;
  const TOOL_LIMIT_UI_SELECTOR = [
    "system-message",
    ".system-message",
    ".system-notice",
    '[role="alert"]',
    '[role="status"]',
    '[role="dialog"]',
    "[aria-live]",
    ".mat-mdc-snack-bar-label",
    ".mat-snack-bar-container",
    ".error-container",
    ".error-message",
    ".error-banner",
    '[class*="system-error"]',
    '[class*="tool-limit"]',
    '[data-test-id*="error"]',
    '[data-test-id*="system"]',
  ].join(", ");
  const isResponseBodyNode = (el) => {
    if (!el) return false;
    const tag = String(el.tagName || el.nodeName || "").toUpperCase();
    if (tag === "MESSAGE-CONTENT") return true;
    const cls = typeof el.className === "string" ? el.className : attr(el, "class");
    const testId = attr(el, "data-test-id");
    return /(?:^|[\s_-])(?:message-content|model-response-text)(?:$|[\s_-])/i.test(
      `${cls} ${testId}`
    );
  };
  const isInResponseBodyArea = (el) => {
    let node = el;
    let depth = 0;
    while (node && depth < 64) {
      if (isResponseBodyNode(node)) return true;
      node = node.parentElement || node.parentNode || null;
      depth += 1;
    }
    return false;
  };
  const containsResponseBody = (el) => {
    if (!el || typeof el.querySelector !== "function") return false;
    try {
      return !!el.querySelector("message-content, .model-response-text");
    } catch {
      return false;
    }
  };
  let toolLimitUi = false;
  const toolLimitUiNodes = queryAll(TOOL_LIMIT_UI_SELECTOR);
  for (let i = 0; i < toolLimitUiNodes.length; i += 1) {
    const el = toolLimitUiNodes[i];
    if (!isElementVisible(el)) continue;
    if (isInResponseBodyArea(el) || containsResponseBody(el)) continue;
    const noticeText = normalizeSpace(txt(el));
    if (!noticeText || noticeText.length > 500) continue;
    if (TOOL_LIMIT_UI_TEXT_RE.test(noticeText)) {
      toolLimitUi = true;
      break;
    }
  }

  const bodyText = (() => {
    try {
      if (!document.body) return "";
      return String(document.body.innerText || document.body.textContent || "");
    } catch {
      return "";
    }
  })();
  // Text-based auth evidence is ONLY collected when the editor is unavailable.
  // A usable editor short-circuits every text heuristic: prompts/history/answers
  // frequently contain phrases like "请先登录" or "session expired".
  let authEvidenceText = "";
  if (!editorAvailable) {
    let filteredBody = normalizeSpace(bodyText);
    const excludedTexts = [];
    for (let i = 0; i < conversationNodes.length; i += 1) {
      const nodeText = normalizeSpace(txt(conversationNodes[i]));
      if (nodeText) excludedTexts.push(nodeText);
    }
    for (let i = 0; i < responses.length; i += 1) {
      const nodeText = normalizeSpace(txt(responses[i]));
      if (nodeText) excludedTexts.push(nodeText);
    }
    // Remove complete conversation/user/model blocks first (longest first so
    // nested nodes do not leave fragments behind), then individual messages.
    const uniqueExcluded = Array.from(new Set(excludedTexts)).sort(
      (a, b) => b.length - a.length
    );
    for (let i = 0; i < uniqueExcluded.length; i += 1) {
      filteredBody = filteredBody.split(uniqueExcluded[i]).join(" ");
    }
    const authContainers = queryAll(AUTH_CONTAINER_SELECTOR);
    const containerText = authContainers
      .filter((el) => isElementVisible(el) && !isInConversationArea(el))
      .map((el) => normalizeSpace(txt(el)))
      .filter(Boolean)
      .join(" ");
    authEvidenceText = normalizeSpace(`${containerText} ${filteredBody}`);
  }
  const controlNodes = new Set(buttons);
  try {
    const extraControls = queryAll('a, [role="button"], input[type="submit"]');
    for (let i = 0; i < extraControls.length; i += 1) {
      controlNodes.add(extraControls[i]);
    }
  } catch {}
  const signInLabelRe = /^(?:重新登录|登录|登入|sign\s*in(?:\s+.*)?|log\s*in(?:\s+.*)?)$/i;
  const hasSignInButton = Array.from(controlNodes).some((el) => {
    if (!el || el.disabled === true || attr(el, "aria-disabled") === "true") return false;
    if (!isElementVisible(el)) return false;
    if (isInConversationArea(el)) return false;
    const labels = [txt(el), attr(el, "aria-label"), attr(el, "value")]
      .map((value) => String(value || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    return labels.some((label) => signInLabelRe.test(label));
  });

  const urlNeedsLogin =
    /accounts\.google\.com|servicelogin|signin|rejected/i.test(href);
  const sessionExpiredText =
    /会话已过期|登录已过期|重新登录|session\s*(?:has\s*)?expired|re-?login|please\s+sign\s+in\s+again/i.test(
      authEvidenceText
    );
  const loginRequiredText =
    /无法登录|请(?:先)?登录|登录以继续|sign\s+in\s+to\s+continue|not\s+signed\s+in|signed\s+out/i.test(
      authEvidenceText
    );
  const accountErrorText =
    /账号错误|账号异常|账户错误|账户异常|账号不可用|账户不可用|无法访问(?:您的)?账号|无法访问此账号|account\s+(?:error|disabled|unavailable|suspended)|there\s+was\s+an?\s+error\s+(?:with|loading)\s+your\s+account/i.test(
      authEvidenceText
    );

  let usable = true;
  let authReason = null;
  if (urlNeedsLogin) {
    usable = false;
    authReason = "login_required";
  } else if (!editorAvailable && sessionExpiredText) {
    usable = false;
    authReason = "session_expired";
  } else if (!editorAvailable && loginRequiredText) {
    usable = false;
    authReason = "login_required";
  } else if (!editorAvailable && accountErrorText) {
    usable = false;
    authReason = "account_error";
  } else if (hasSignInButton && !editorAvailable) {
    usable = false;
    authReason = "login_required";
  } else if (!editorAvailable) {
    usable = false;
    authReason = "editor_unavailable";
  }

  const modelBtn = queryOne(
    'button[aria-label*="模式选择器"], button[aria-label*="model" i]'
  );
  const busyNodes = queryAll('[busy], [aria-busy="true"]').length;

  // Detect latest Gemini-Bridge command status line if present in the DOM.
  let lastBridgeOp = null;
  const walk = (root) => {
    if (!root || !root.querySelectorAll) return;
    let all = [];
    try {
      all = root.querySelectorAll("*") || [];
    } catch {
      return;
    }
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.shadowRoot) walk(el.shadowRoot);
      if (
        el &&
        el.childNodes &&
        el.childNodes.length === 1 &&
        el.childNodes[0] &&
        el.childNodes[0].nodeType === 3 &&
        typeof el.childNodes[0].nodeValue === "string"
      ) {
        const v = el.childNodes[0].nodeValue.trim();
        if (v && /^drive-\S+\s*·/.test(v)) {
          lastBridgeOp = v.slice(0, 80);
        }
      }
    }
  };
  walk(document);

  // Independently query Gemini's official GraphQL usage endpoint using session cookies.
  const formatReset = (iso) => {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const pad2 = (n) => String(n).padStart(2, "0");
    const hhmm = `${d.getHours()}:${pad2(d.getMinutes())}`;
    const diffMs = d.getTime() - Date.now();
    if (diffMs > 0) {
      const totalMin = Math.ceil(diffMs / 60000);
      const days = Math.floor(totalMin / 1440);
      const hours = Math.floor((totalMin % 1440) / 60);
      const mins = totalMin % 60;
      if (days > 0) {
        return `${days}d ${hours}h (${d.getMonth() + 1}-${d.getDate()} ${hhmm})`;
      }
      if (hours > 0) {
        return `${hours}h ${mins}m (${hhmm})`;
      }
      return `${mins}m (${hhmm})`;
    }
    return `${d.getMonth() + 1}-${d.getDate()} ${hhmm}`;
  };

  const fetchOfficialQuota = async () => {
    if (typeof fetch !== "function" || typeof AbortController !== "function") return null;
    const SIG = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
    const prefixMatch = String(location.pathname || accountPath || "").match(
      /^(\/u\/\d+)(?:\/|$)/
    );
    const prefix = prefixMatch ? prefixMatch[1] : "";
    let origin = String(location.origin || "");
    if (!origin) {
      try {
        origin = new URL(href).origin;
      } catch {
        origin = "https://gemini.google.com";
      }
    }
    const base = `${origin}${prefix}/_/BardChatUi/graphql`;
    let timer = null;
    try {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), 5000);
      const xsrfRes = await fetch(`${base}/xsrfToken`, {
        credentials: "include",
        signal: controller.signal,
      });
      if (!xsrfRes.ok) return null;
      const token = (await xsrfRes.text()).trim();
      if (!token) return null;

      const queryRes = await fetch(`${base}/schemas/GEMINI_WEB_GRAPHQL/executeQuery`, {
        method: "POST",
        credentials: "include",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Framework-XSRF-Token": token,
        },
        body: JSON.stringify({
          querySignature: SIG,
          variables: {
            includeUsageLimits: true,
            g1Request: { entrypoints: ["GEMINI_USAGE_SETTINGS_UPGRADE_BANNER"] },
            workspaceRequest: {
              recommendationsForSurfaceRequests: [
                {
                  recommendationSurface: { rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL", version: "1" },
                  maxRecommendationCount: 1,
                },
              ],
            },
          },
        }),
        signal: controller.signal,
      });
      if (!queryRes.ok) return null;
      const raw = (await queryRes.text()).replace(/^\)\]\}'\s*/, "").trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      const usageInfo = first?.data?.viewer?.if_can_see_usage_limits?.rpcs?.getUsageInfo;
      if (!usageInfo || !Array.isArray(usageInfo.pools)) return null;

      const toSummary = (pool) => {
        if (!pool || typeof pool.percentageUsed !== "number") return null;
        const usedPercent = Math.min(100, Math.max(0, Math.round(pool.percentageUsed * 100)));
        const remainingPercent = Math.max(0, 100 - usedPercent);
        const resetAt = pool.gxu?.windowRefreshesAt || null;
        return {
          usedPercent,
          remainingPercent,
          resetAt,
          resetIn: formatReset(resetAt),
        };
      };

      const fiveHour = toSummary(usageInfo.pools.find((p) => p?.poolType === "GXU_FIVE_HOURLY"));
      const weekly = toSummary(usageInfo.pools.find((p) => p?.poolType === "GXU_WEEKLY"));
      return {
        tier: usageInfo.subscriptionTier || null,
        fiveHour,
        weekly,
      };
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const quotaInfo = includeQuota ? await fetchOfficialQuota() : null;
  const quotaPercent = quotaInfo?.fiveHour?.remainingPercent ?? null;
  const weeklyPercent = quotaInfo?.weekly?.remainingPercent ?? null;
  const rawMinQuota = Number(options.minQuotaPercent);
  const hasMinQuota =
    options.minQuotaPercent !== undefined &&
    options.minQuotaPercent !== null &&
    Number.isFinite(rawMinQuota) &&
    rawMinQuota >= 0;
  const lowThreshold = hasMinQuota ? rawMinQuota : 15;
  const lowQuota =
    (quotaPercent !== null &&
      (hasMinQuota ? quotaPercent < lowThreshold : quotaPercent <= lowThreshold)) ||
    (weeklyPercent !== null &&
      (hasMinQuota ? weeklyPercent < lowThreshold : weeklyPercent <= lowThreshold));

  const hasPendingPermission =
    /要允许\s*Gemini\s*使用/.test(document.body ? document.body.innerText : "") &&
    buttons.some((b) => !b.disabled && /允许一次|始终允许/.test(txt(b)));
  // Only a structured UI notice OR a response that STARTS with the real
  // limit wording counts. A normal answer that quotes/mentions it mid-body
  // must never trigger tool_limit (P1-16).
  const TOOL_LIMIT_LEADING_RE =
    /^\s*(?:工具调用(?:次数)?已达上限|已达到?\s*工具调用(?:次数)?上限|tool call limit reached|you(?:['’]ve| have) reached the tool[ -]call limit)(?=$|[\s，,。.！!：:；;、）)])/i;
  const hasToolLimitText = TOOL_LIMIT_LEADING_RE.test(normalizeSpace(lastResp));
  const hasToolLimit = toolLimitUi || hasToolLimitText;
  const hasError = /出现错误|出了点问题|Something went wrong/i.test(tail);

  let state = "idle";
  if (hasPendingPermission) state = "waiting_permission";
  else if (stopBtn || busyNodes > 0 || (lastBridgeOp && /运行中/.test(lastBridgeOp))) state = "running";
  else if (hasToolLimit) state = "tool_limit";
  else if (hasError) state = "error";
  const sessionMatch = String(location.href || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
  const sessionId = sessionMatch ? sessionMatch[1] : null;

  return {
    state,
    title: document.title,
    url: location.href,
    accountIndex,
    usable,
    authReason,
    sessionId,
    model: modelBtn ? txt(modelBtn) || attr(modelBtn, "aria-label") : null,
    quotaPercent,
    lowQuota,
    quotaReset: quotaInfo?.fiveHour?.resetIn ?? null,
    weeklyPercent,
    weeklyReset: quotaInfo?.weekly?.resetIn ?? null,
    tier: quotaInfo?.tier ?? null,
    lastBridgeOp,
    textboxReady: !!textbox,
    hasDraft: draftText.length > 0,
    canSend,
    stopBtn,
    busyNodes,
    hasPendingPermission,
    hasToolLimit,
    toolLimitUi,
    toolLimitStructured: toolLimitUi,
    toolLimitSignal: toolLimitUi ? "ui" : hasToolLimitText ? "leading" : null,
    hasError,
    responseCount: responses.length,
    lastResponseTail: tail,
  };
}
