async (options = {}) => {
  const { includeQuota = true } = options;
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";

  const buttons = Array.from(document.querySelectorAll("button"));
  const stopBtn = buttons.some(
    (b) => !b.disabled && /停止回答|Stop response|停止生成/.test(attr(b, "aria-label") + txt(b))
  );
  const sendButton = buttons.find(
    (b) => /发送|Send/.test(attr(b, "aria-label") + txt(b))
  );
  const canSend = !!(sendButton && !sendButton.disabled);

  const textbox = document.querySelector(
    'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
  );
  const draftText = textbox ? txt(textbox) : "";

  const modelBtn = document.querySelector(
    'button[aria-label*="模式选择器"], button[aria-label*="model" i]'
  );
  const busyNodes = document.querySelectorAll('[busy], [aria-busy="true"]').length;

  const responses = Array.from(
    document.querySelectorAll("message-content, model-response, .model-response-text")
  );
  const lastResp = responses.length ? txt(responses[responses.length - 1]) : "";
  const tail = lastResp.slice(-4000);

  // Detect latest Gemini-Bridge command status line if present in the DOM.
  let lastBridgeOp = null;
  const walk = (root) => {
    if (!root || !root.querySelectorAll) return;
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.childNodes.length === 1 && el.childNodes[0].nodeType === 3) {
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
    const SIG = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
    const prefixMatch = location.pathname.match(/^(\/u\/\d+)(?:\/|$)/);
    const prefix = prefixMatch ? prefixMatch[1] : "";
    const base = `${location.origin}${prefix}/_/BardChatUi/graphql`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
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
      clearTimeout(timer);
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
