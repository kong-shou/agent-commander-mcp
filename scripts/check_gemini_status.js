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

  const bodyText = (() => {
    try {
      if (!document.body) return "";
      return String(document.body.innerText || document.body.textContent || "");
    } catch {
      return "";
    }
  })();
  let authPageText = bodyText;
  for (let i = 0; i < responses.length; i += 1) {
    const responseText = txt(responses[i]);
    if (responseText && authPageText.includes(responseText)) {
      authPageText = authPageText.replace(responseText, " ");
    }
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
    const labels = [txt(el), attr(el, "aria-label"), attr(el, "value")]
      .map((value) => String(value || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    return labels.some((label) => signInLabelRe.test(label));
  });

  const urlNeedsLogin =
    /accounts\.google\.com|servicelogin|signin|rejected/i.test(href);
  const sessionExpiredText =
    /会话已过期|登录已过期|重新登录|session\s*(?:has\s*)?expired|re-?login|please\s+sign\s+in\s+again/i.test(
      authPageText
    );
  const loginRequiredText =
    /无法登录|请(?:先)?登录|登录以继续|sign\s+in\s+to\s+continue|not\s+signed\s+in|signed\s+out/i.test(
      authPageText
    );
  const accountErrorText =
    /账号错误|账号异常|账户错误|账户异常|账号不可用|账户不可用|无法访问(?:您的)?账号|无法访问此账号|account\s+(?:error|disabled|unavailable|suspended)|there\s+was\s+an?\s+error\s+(?:with|loading)\s+your\s+account/i.test(
      authPageText
    );

  let usable = true;
  let authReason = null;
  if (urlNeedsLogin) {
    usable = false;
    authReason = "login_required";
  } else if (sessionExpiredText) {
    usable = false;
    authReason = "session_expired";
  } else if (loginRequiredText) {
    usable = false;
    authReason = "login_required";
  } else if (accountErrorText) {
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
  const lowQuota = quotaPercent !== null && quotaPercent <= 15;

  const hasPendingPermission =
    /要允许\s*Gemini\s*使用/.test(document.body ? document.body.innerText : "") &&
    buttons.some((b) => !b.disabled && /允许一次|始终允许/.test(txt(b)));
  const hasToolLimit = /工具调用已达上限|tool call limit/i.test(tail);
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
    weeklyPercent: quotaInfo?.weekly?.remainingPercent ?? null,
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
    hasError,
    responseCount: responses.length,
    lastResponseTail: tail,
  };
}
