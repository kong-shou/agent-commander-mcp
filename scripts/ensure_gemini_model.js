async (options = {}) => {
  const opts = options && typeof options === "object" ? options : {};
  const num = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  };
  const menuWaitMs = num(opts.menuWaitMs, 1200, 40, 8000);
  const pollMs = num(opts.pollMs, 40, 5, 500);
  const selectionWaitMs = num(opts.selectionWaitMs, 120, 0, 2000);
  const cacheTtlMs = num(opts.cacheTtlMs, 10 * 60 * 1000, 0, 24 * 60 * 60 * 1000);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const safeQueryAll = (root, selector) => {
    try {
      if (root && typeof root.querySelectorAll === "function") {
        const list = root.querySelectorAll(selector);
        return list ? Array.from(list) : [];
      }
    } catch {}
    return [];
  };
  const safeQueryOne = (root, selector) => {
    try {
      if (root && typeof root.querySelector === "function") {
        return root.querySelector(selector);
      }
    } catch {}
    return null;
  };
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => {
    try {
      return (el && el.getAttribute && el.getAttribute(name)) || "";
    } catch {
      return "";
    }
  };
  const normalize = (value) =>
    String(value === undefined || value === null ? "" : value)
      .replace(/\u00A0/g, " ")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const classText = (el) => {
    const cls = el && el.className;
    if (typeof cls === "string") return cls;
    return attr(el, "class");
  };
  const collectDescendants = (root) => {
    const out = [];
    const seen = new Set();
    const walk = (node, depth) => {
      if (!node || depth > 24) return;
      const children =
        node.children && typeof node.children.length === "number"
          ? Array.from(node.children)
          : node.childNodes && typeof node.childNodes.length === "number"
            ? Array.from(node.childNodes)
            : [];
      for (const child of children) {
        if (!child || seen.has(child)) continue;
        seen.add(child);
        out.push(child);
        walk(child, depth + 1);
      }
    };
    walk(root, 0);
    return out;
  };
  const isVisible = (el) => {
    if (!el) return false;
    if (el.hidden === true) return false;
    if (attr(el, "aria-hidden") === "true") return false;
    const style = el.style || {};
    if (style.display === "none" || style.visibility === "hidden") return false;
    try {
      if (typeof el.getClientRects === "function") {
        const rects = el.getClientRects();
        if (!rects || rects.length === 0) return false;
      }
    } catch {}
    return true;
  };
  const dispatch = (el, event) => {
    try {
      if (el && typeof el.dispatchEvent === "function" && event) {
        el.dispatchEvent(event);
        return true;
      }
    } catch {}
    return false;
  };
  const makeEvent = (type, init = {}) => {
    try {
      if (type.startsWith("key") && typeof KeyboardEvent === "function") {
        return new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
      }
      if (type.startsWith("mouse") || type === "click" || type === "pointerdown") {
        if (typeof MouseEvent === "function") {
          return new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
        }
      }
      if (typeof Event === "function") {
        return new Event(type, { bubbles: true, cancelable: true, ...init });
      }
    } catch {}
    return null;
  };
  const clickElement = (el) => {
    if (!el) return false;
    try {
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    } catch {}
    try {
      if (typeof el.click === "function") {
        el.click();
        return true;
      }
    } catch {}
    return dispatch(el, makeEvent("click"));
  };
  const hoverElement = (el) => {
    if (!el) return;
    const coords = {};
    try {
      if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect) {
          coords.clientX = Math.round(rect.left + rect.width / 2);
          coords.clientY = Math.round(rect.top + rect.height / 2);
        }
      }
    } catch {}
    const pointerInit = { bubbles: true, cancelable: true, pointerType: "mouse", isPrimary: true, ...coords };
    try {
      if (typeof PointerEvent === "function" && typeof el.dispatchEvent === "function") {
        el.dispatchEvent(new PointerEvent("pointerover", pointerInit));
        el.dispatchEvent(new PointerEvent("pointerenter", { ...pointerInit, bubbles: false }));
        el.dispatchEvent(new PointerEvent("pointermove", pointerInit));
      }
    } catch {}
    dispatch(el, makeEvent("mouseover", coords));
    dispatch(el, makeEvent("mouseenter", coords));
    dispatch(el, makeEvent("mousemove", coords));
    const labelEl = safeQueryOne(el, ".label");
    if (labelEl && labelEl !== el) {
      try {
        if (typeof PointerEvent === "function" && typeof labelEl.dispatchEvent === "function") {
          labelEl.dispatchEvent(new PointerEvent("pointerover", pointerInit));
        }
      } catch {}
      dispatch(labelEl, makeEvent("mouseover", coords));
    }
  };

  // --- Model / thinking vocabulary -----------------------------------------
  const MODEL_DEFS = [
    { key: "carbon", label: "Carbon", rank: 3, re: /carbon|\b碳\b|碳/i },
    { key: "neon", label: "Neon", rank: 2, re: /neon|氖/i },
    { key: "helium", label: "Helium", rank: 1, re: /helium|氦/i },
    { key: "auto", label: "Auto", rank: 0, re: /\bauto\b|自动/i },
  ];
  const SUBLABEL_MODELS = [
    { key: "carbon", re: /code\s*&\s*complex\s*work|code\s*and\s*complex/i },
    { key: "neon", re: /deeper\s*analysis/i },
    { key: "helium", re: /everyday\s*help/i },
  ];
  const THINKING_DEFS = [
    { key: "high", label: "High", rank: 3, re: /\bhigh\b|高/i },
    { key: "medium", label: "Medium", rank: 2, re: /\bmedium\b|中/i },
    { key: "low", label: "Low", rank: 1, re: /\blow\b|低/i },
  ];
  const isThinkingTriggerText = (text) =>
    /thinking\s*(level|mode)|思考等级|思考强度|思考深度/i.test(text);
  const NON_MODEL_OPTION_RE =
    /\b(upload(?:\s*&\s*tools)?|add\s*files?|tools?|settings?|thinking\s*(?:level|mode))\b|上传|添加文件|工具|设置|思考等级|思考强度|思考深度/i;
  const isNonModelOptionText = (text) => NON_MODEL_OPTION_RE.test(String(text || ""));
  const modelKeyFromText = (text) => {
    for (const def of MODEL_DEFS) {
      if (def.re.test(text)) return def;
    }
    for (const def of SUBLABEL_MODELS) {
      if (def.re.test(text)) return MODEL_DEFS.find((m) => m.key === def.key);
    }
    return null;
  };
  const thinkingKeyFromText = (text) => {
    for (const def of THINKING_DEFS) {
      if (def.re.test(text)) return def;
    }
    return null;
  };
  const modelDefByKey = (key) => MODEL_DEFS.find((m) => m.key === key) || null;
  const thinkingDefByKey = (key) => THINKING_DEFS.find((t) => t.key === key) || null;

  // --- Target parsing -------------------------------------------------------
  const parseTargetModel = (value) => {
    const raw = normalize(value).toLowerCase();
    if (!raw || raw === "best" || raw === "auto" || raw === "default" || raw === "自动") {
      return { mode: "best", key: null, label: "best" };
    }
    if (raw === "he" || raw === "helium" || raw === "氦" || /helium|氦/.test(raw)) {
      return { mode: "specific", key: "helium", label: "Helium" };
    }
    if (raw === "ne" || raw === "neon" || raw === "氖" || /neon|氖/.test(raw)) {
      return { mode: "specific", key: "neon", label: "Neon" };
    }
    if (raw === "carbon" || raw === "碳" || /carbon|碳/.test(raw)) {
      return { mode: "specific", key: "carbon", label: "Carbon" };
    }
    return { mode: "best", key: null, label: "best" };
  };
  const parseTargetThinking = (value) => {
    const raw = normalize(value).toLowerCase();
    if (!raw) return "high";
    if (/^(high|高)$/.test(raw) || /high|高/.test(raw)) return "high";
    if (/^(medium|med|中)$/.test(raw) || /medium|\bmed\b|中/.test(raw)) return "medium";
    if (/^(low|低)$/.test(raw) || /low|低/.test(raw)) return "low";
    return "high";
  };
  const rawTargetModel = opts.model;
  const rawTargetThinking =
    opts.thinkingLevel !== undefined
      ? opts.thinkingLevel
      : opts.reasoningEffort !== undefined
        ? opts.reasoningEffort
        : typeof opts.thinking === "string"
          ? opts.thinking
          : "";
  const targetModel = parseTargetModel(rawTargetModel);
  const targetThinkingKey = parseTargetThinking(rawTargetThinking);
  const targetThinkingDef = thinkingDefByKey(targetThinkingKey);

  // Real Gemini (2026+) renders the model picker as:
  //   .cdk-overlay-pane > .container > .popover-menu >
  //     gem-menu[role="menu"][data-test-id="gem-mode-menu"]
  //       > gem-menu-item[role="menuitemradio"] (label .label + .sublabel)
  //       > gem-menu-item[role="menuitem"][aria-haspopup="true"] "Thinking level"
  // The "Thinking level" submenu is a second gem-menu[role="menu"] referenced by
  // the trigger's aria-controls, rendered lazily on hover.
  const MODEL_MENU_SELECTOR = [
    'gem-menu[data-test-id="gem-mode-menu"]',
    '[data-test-id="gem-mode-menu"]',
    '.popover-menu gem-menu[role="menu"]',
    '.popover-menu [role="menu"]',
  ].join(", ");
  const MENU_ROOT_SELECTOR = [
    '[role="menu"]',
    '[role="listbox"]',
    '[role="dialog"]',
    "gem-menu",
    ".cdk-overlay-pane",
    ".mat-mdc-menu-panel",
    ".mat-menu-panel",
    '[class*="model-menu"]',
    '[class*="model-picker"]',
    '[class*="mode-menu"]',
  ].join(", ");
  const ITEM_SELECTOR = [
    "gem-menu-item",
    '[role="menuitemradio"]',
    '[role="menuitemcheckbox"]',
    '[role="menuitem"]',
    '[role="option"]',
    "button",
    "li",
  ].join(", ");

  const MODEL_BUTTON_SELECTORS = [
    'button[data-test-id="bard-mode-menu-button"]',
    'button[aria-label*="模式选择器"]',
    'button[aria-label*="mode picker" i]',
    'button[aria-label*="model" i]',
    'button[aria-label*="模型" i]',
    '[role="button"][aria-label*="模式选择器"]',
    '[role="button"][aria-label*="model" i]',
  ];
  const findModelButton = () => {
    for (const selector of MODEL_BUTTON_SELECTORS) {
      const hit = safeQueryOne(document, selector);
      if (hit && isVisible(hit)) return hit;
    }
    const buttons = [
      ...safeQueryAll(document, "button"),
      ...safeQueryAll(document, '[role="button"]'),
    ];
    const seen = new Set();
    for (const btn of buttons) {
      if (!btn || seen.has(btn) || !isVisible(btn)) continue;
      seen.add(btn);
      const label = normalize(`${txt(btn)} ${attr(btn, "aria-label")}`);
      if (modelKeyFromText(label) || thinkingKeyFromText(label)) return btn;
    }
    return null;
  };

  const parseCurrent = (btn) => {
    const text = normalize(`${txt(btn)} ${attr(btn, "aria-label")}`);
    const model = modelKeyFromText(text);
    const thinking = thinkingKeyFromText(text);
    return {
      modelKey: model ? model.key : "",
      modelLabel: model ? model.label : "",
      thinkingKey: thinking ? thinking.key : "",
      thinkingLabel: thinking ? thinking.label : "",
      text,
    };
  };
  const snapshot = (state) => ({
    model: state && (state.modelLabel || state.modelKey) ? state.modelLabel || state.modelKey : null,
    thinking:
      state && (state.thinkingLabel || state.thinkingKey)
        ? state.thinkingLabel || state.thinkingKey
        : null,
  });

  // Discovery cache: ONLY remembers which model was last confirmed as the
  // strongest *available* model. It is never trusted on its own — every send
  // re-reads the real button text first and requires BOTH model AND thinking
  // to match the target before taking a zero-click fast path.
  const cacheHost =
    typeof window !== "undefined" && window && typeof window === "object" ? window : null;
  const CACHE_KEY = "__commanderGeminiModelBest";
  const readCache = () => {
    if (!cacheHost) return null;
    try {
      const value = cacheHost[CACHE_KEY];
      if (!value || typeof value !== "object") return null;
      const at = Number(value.at);
      if (!Number.isFinite(at)) return null;
      if (cacheTtlMs >= 0 && Date.now() - at > cacheTtlMs) return null;
      if (!value.modelKey) return null;
      return value;
    } catch {
      return null;
    }
  };
  const writeCache = (value) => {
    if (!cacheHost) return;
    try {
      cacheHost[CACHE_KEY] = { ...value, at: Date.now() };
    } catch {}
  };

  // --- Lock / disabled detection -------------------------------------------
  const isDisabled = (el) => {
    if (!el) return true;
    if (el.disabled === true) return true;
    let node = el;
    let depth = 0;
    while (node && depth < 4) {
      if (attr(node, "aria-disabled") === "true") return true;
      if (attr(node, "data-disabled") === "true") return true;
      if (node.disabled === true) return true;
      const cls = classText(node);
      if (/(?:^|[\s_-])disabled(?:$|[\s_-])/i.test(cls)) return true;
      node = node.parentNode || node.parentElement || null;
      depth += 1;
    }
    return false;
  };
  const hasLockToken = (value) => {
    const text = String(value || "");
    if (!text) return false;
    if (/(?:^|[-_\s])lock(?:$|[-_\s])/i.test(text)) return true;
    if (/lock[_-]?(?:icon|outline|filled)/i.test(text)) return true;
    return false;
  };
  const hasLockIcon = (el) => {
    if (!el) return false;
    const check = (node) => {
      if (!node) return false;
      const attrs = [
        attr(node, "data-icon"),
        attr(node, "data-test-id"),
        attr(node, "data-testid"),
        attr(node, "icon"),
        attr(node, "fonticon"),
        classText(node),
      ].join(" ");
      if (hasLockToken(attrs)) return true;
      const tag = String(node.tagName || node.nodeName || "").toLowerCase();
      if (tag.includes("mat-icon")) {
        const iconText = normalize(txt(node)).toLowerCase();
        if (iconText === "lock" || iconText === "lock_outline" || iconText === "lock-filled") {
          return true;
        }
      }
      return false;
    };
    if (check(el)) return true;
    for (const child of collectDescendants(el)) {
      if (check(child)) return true;
    }
    try {
      if (typeof el.querySelector === "function") {
        const icon = el.querySelector(
          '[data-icon*="lock" i], [data-test-id*="lock" i], [class*="lock" i], mat-icon'
        );
        if (icon && check(icon)) return true;
      }
    } catch {}
    return false;
  };
  const isAvailableOption = (el) => !!el && isVisible(el) && !isDisabled(el) && !hasLockIcon(el);
  const isSelectedOption = (el) => {
    if (!el) return false;
    const ariaChecked = attr(el, "aria-checked");
    if (ariaChecked === "true") return true;
    if (attr(el, "aria-selected") === "true") return true;
    if (/(?:^|\s)selected(?:\s|$)/.test(classText(el))) return true;
    for (const node of collectDescendants(el)) {
      if (/^selected$/i.test(attr(node, "aria-label"))) return true;
      const iconName = attr(node, "data-mat-icon-name") || attr(node, "fonticon");
      if (iconName === "check") return true;
    }
    return false;
  };
  const hasSecondaryThinkingText = (btn) => {
    if (!btn) return false;
    const secondary = safeQueryOne(btn, ".picker-secondary-text");
    if (secondary && normalize(txt(secondary))) return true;
    return false;
  };

  // --- Menu inspection -----------------------------------------------------
  const rawItemsInRoot = (root) => {
    if (!root) return [];
    const found = safeQueryAll(root, ITEM_SELECTOR);
    if (found.length) return found;
    const out = [];
    for (const el of collectDescendants(root)) {
      const role = attr(el, "role");
      const tag = String(el.tagName || "").toLowerCase();
      if (role || tag === "button" || tag === "li" || typeof el.click === "function") {
        out.push(el);
      }
    }
    return out;
  };
  const isRelevantMenuText = (text) => {
    if (!text) return false;
    if (isThinkingTriggerText(text)) return true;
    if (isNonModelOptionText(text)) return false;
    return !!(modelKeyFromText(text) || thinkingKeyFromText(text));
  };
  const getMenuRoots = () => {
    const roots = [];
    const seen = new Set();
    const add = (root) => {
      if (!root || seen.has(root) || !isVisible(root)) return;
      seen.add(root);
      roots.push(root);
    };
    for (const root of safeQueryAll(document, MODEL_MENU_SELECTOR)) add(root);
    for (const root of safeQueryAll(document, MENU_ROOT_SELECTOR)) {
      if (!root || seen.has(root) || !isVisible(root)) continue;
      let relevant = false;
      for (const el of rawItemsInRoot(root)) {
        if (el === modelBtn) continue;
        const text = normalize(`${txt(el)} ${attr(el, "aria-label")}`);
        if (isRelevantMenuText(text)) {
          relevant = true;
          break;
        }
      }
      // Ignore unrelated always-visible menus (e.g. Gemini's persistent
      // "Upload files / Add from Drive" MAT-ACTION-LIST with role="menu").
      if (relevant) add(root);
    }
    return roots;
  };
  const collectOptions = (collectOpts = {}) => {
    const requireRoot = collectOpts && collectOpts.requireRoot === true;
    const roots = getMenuRoots();
    if (!roots.length) return [];
    const candidates = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el) || !isVisible(el)) return;
      seen.add(el);
      candidates.push(el);
    };
    for (const root of roots) {
      for (const el of rawItemsInRoot(root)) add(el);
    }
    if (requireRoot && !candidates.length) return [];
    const items = [];
    for (const el of candidates) {
      if (el === modelBtn) continue;
      const text = normalize(`${txt(el)} ${attr(el, "aria-label")}`);
      if (!text) continue;
      items.push({ el, text });
    }
    return items;
  };
  const menuIsOpen = () => getMenuRoots().length > 0 && collectOptions({ requireRoot: true }).length > 0;
  const waitFor = async (predicate, timeoutMs = menuWaitMs) => {
    const deadline = Date.now() + timeoutMs;
    let value = predicate();
    while (!value && Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
      value = predicate();
    }
    return value;
  };

  const modelOptionInfo = (item, index) => {
    if (!item) return null;
    if (isThinkingTriggerText(item.text)) return null;
    if (isNonModelOptionText(item.text)) return null;
    const known = modelKeyFromText(item.text);
    if (!known) return null;
    return {
      key: known.key,
      label: known.label,
      rank: known.rank,
      order: index,
      el: item.el,
      available: isAvailableOption(item.el),
      locked: !!hasLockIcon(item.el),
      disabled: isDisabled(item.el),
    };
  };
  const collectModelOptions = () => {
    const items = collectOptions({ requireRoot: true });
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
      const info = modelOptionInfo(items[i], i);
      if (info) out.push(info);
    }
    return out;
  };

  let current = { modelKey: "", modelLabel: "", thinkingKey: "", thinkingLabel: "", text: "" };
  let switchedModel = false;
  let switchedThinking = false;
  let menuOpened = false;
  let modelBtn = null;

  const closeMenus = () => {
    const active = (() => {
      try {
        return document.activeElement || document.body;
      } catch {
        return null;
      }
    })();
    for (const target of [active, document, document.body]) {
      dispatch(target, makeEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27 }));
      dispatch(target, makeEvent("keyup", { key: "Escape", code: "Escape", keyCode: 27, which: 27 }));
    }
    if (menuIsOpen()) {
      const body = document.body;
      if (body) {
        dispatch(body, makeEvent("mousedown", { button: 0 }));
        dispatch(body, makeEvent("click", { button: 0 }));
      }
    }
  };

  const openMainMenu = async () => {
    if (menuIsOpen()) {
      const items = collectOptions({ requireRoot: true });
      if (items.length) return items;
    }
    clickElement(modelBtn);
    menuOpened = true;
    const waitForItems = () =>
      waitFor(() => {
        const items = collectOptions({ requireRoot: true });
        return items.length ? items : null;
      });
    let items = await waitForItems();
    if (!items && attr(modelBtn, "aria-expanded") !== "true") {
      clickElement(modelBtn);
      items = await waitForItems();
    }
    return items;
  };

  function collectThinkingOptions(triggerEl) {
    const subRoot = (() => {
      if (!triggerEl) return null;
      const id = attr(triggerEl, "aria-controls");
      if (!id) return null;
      let el = null;
      try {
        if (typeof document.getElementById === "function") el = document.getElementById(id);
      } catch {}
      if (!el) el = safeQueryOne(document, `[id="${String(id).replace(/"/g, '\\"')}"]`);
      return el && isVisible(el) ? el : null;
    })();
    const items = subRoot
      ? rawItemsInRoot(subRoot)
          .filter(isVisible)
          .map((el) => ({ el, text: normalize(`${txt(el)} ${attr(el, "aria-label")}`) }))
      : collectOptions({ requireRoot: true });
    const out = [];
    const seen = new Set();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || !item.el || seen.has(item.el)) continue;
      if (item.el === modelBtn || item.el === triggerEl) continue;
      if (isThinkingTriggerText(item.text)) continue;
      if (isNonModelOptionText(item.text)) continue;
      if (modelKeyFromText(item.text)) continue;
      const def = thinkingKeyFromText(item.text);
      if (!def) continue;
      const labelEl = safeQueryOne(item.el, ".label");
      if (labelEl) {
        const labelText = normalize(txt(labelEl));
        const labelDef = thinkingKeyFromText(labelText);
        if (!labelDef || labelDef.key !== def.key) continue;
        if (modelKeyFromText(labelText)) continue;
      }
      seen.add(item.el);
      out.push({
        key: def.key,
        label: def.label,
        rank: def.rank,
        el: item.el,
        available: isAvailableOption(item.el),
        locked: !!hasLockIcon(item.el),
        disabled: isDisabled(item.el),
      });
    }
    return out;
  }

  try {
    modelBtn = findModelButton();
    if (!modelBtn) {
      return {
        ok: false,
        switched: false,
        reason: "model_button_not_found",
        current: null,
      };
    }
    current = parseCurrent(modelBtn);
    const before = snapshot(current);

    // --- Fast path: ONLY when the REAL button text explicitly matches BOTH
    // the target model and the target thinking level. Any mismatch (including
    // a button that does not display the thinking level) forces a menu check.
    const cache = readCache();
    let expectedModelKey = targetModel.key;
    let usedCacheForModel = false;
    if (!expectedModelKey) {
      if (current.modelKey === "carbon") {
        expectedModelKey = "carbon";
      } else if (cache && cache.modelKey) {
        expectedModelKey = String(cache.modelKey);
        usedCacheForModel = true;
      }
    }
    if (
      expectedModelKey &&
      current.modelKey &&
      current.thinkingKey &&
      current.modelKey === expectedModelKey &&
      current.thinkingKey === targetThinkingKey
    ) {
      return {
        ok: true,
        switched: false,
        cached: usedCacheForModel,
        model: current.modelLabel || expectedModelKey,
        thinking: current.thinkingLabel || targetThinkingKey,
        targetModel: expectedModelKey,
        targetThinking: targetThinkingKey,
        before,
        after: before,
        previous: before,
        current: before,
      };
    }

    // --- Open menu & pick the requested (or strongest available) model -----
    const initialItems = await openMainMenu();
    if (!initialItems || !initialItems.length) {
      return {
        ok: false,
        switched: false,
        reason: "model_menu_not_found",
        targetModel: expectedModelKey || targetModel.label,
        targetThinking: targetThinkingKey,
        before,
        after: before,
        current: before,
      };
    }
    const modelOptions = collectModelOptions();
    if (!modelOptions.length) {
      return {
        ok: false,
        switched: false,
        reason: "no_model_options",
        targetModel: expectedModelKey || targetModel.label,
        targetThinking: targetThinkingKey,
        before,
        after: before,
        current: before,
      };
    }
    const availableModels = modelOptions.filter((opt) => opt.available);
    if (!availableModels.length) {
      return {
        ok: false,
        switched: false,
        reason: "no_available_model",
        targetModel: expectedModelKey || targetModel.label,
        targetThinking: targetThinkingKey,
        before,
        after: before,
        current: before,
      };
    }
    availableModels.sort((a, b) => b.rank - a.rank || a.order - b.order);

    let bestModel = null;
    let modelFallback = false;
    if (targetModel.mode === "specific") {
      bestModel = availableModels.find((opt) => opt.key === targetModel.key) || null;
      if (!bestModel) {
        bestModel = availableModels[0];
        modelFallback = true;
      }
    } else {
      bestModel = availableModels[0];
    }
    const modelAlreadyCurrent =
      bestModel.key === current.modelKey ||
      normalize(bestModel.label).toLowerCase() === normalize(current.modelLabel).toLowerCase();
    if (!modelAlreadyCurrent) {
      if (!clickElement(bestModel.el)) {
        return {
          ok: false,
          switched: false,
          reason: "model_click_failed",
          targetModel: bestModel.key,
          targetThinking: targetThinkingKey,
          before,
          after: before,
          current: before,
        };
      }
      switchedModel = true;
      await sleep(selectionWaitMs);
      current = {
        ...current,
        modelKey: bestModel.key,
        modelLabel: bestModel.label,
      };
    }

    // --- Open Thinking level submenu ---------------------------------------
    const menuItems = await openMainMenu();
    if (!menuItems || !menuItems.length) {
      return {
        ok: false,
        switched: switchedModel,
        reason: "model_menu_closed_unexpectedly",
        targetModel: bestModel.key,
        targetThinking: targetThinkingKey,
        before,
        after: snapshot(current),
        current: snapshot(current),
      };
    }
    const findThinkingTrigger = (items) =>
      items.find((item) => isThinkingTriggerText(item.text) && item.el !== modelBtn) || null;
    const trigger = findThinkingTrigger(menuItems);
    if (!trigger) {
      const directThinking = collectThinkingOptions(null);
      if (!directThinking.length) {
        return {
          ok: false,
          switched: switchedModel,
          reason: "thinking_menu_trigger_not_found",
          targetModel: bestModel.key,
          targetThinking: targetThinkingKey,
          before,
          after: snapshot(current),
          current: snapshot(current),
        };
      }
    } else {
      const triggerEl = trigger.el;
      const collectSub = () => {
        const list = collectThinkingOptions(triggerEl);
        return list.length ? list : null;
      };
      // Real Gemini renders the "Thinking level" submenu lazily (hover or
      // click). Try a short hover window first, then click the trigger.
      hoverElement(triggerEl);
      let thinkingOptions = await waitFor(collectSub, Math.min(menuWaitMs, 250));
      if (!thinkingOptions) {
        clickElement(triggerEl);
        menuOpened = true;
        thinkingOptions = await waitFor(collectSub);
      }
      if (!thinkingOptions) {
        clickElement(triggerEl);
        thinkingOptions = await waitFor(collectSub);
      }
      if (!thinkingOptions || !thinkingOptions.length) {
        return {
          ok: false,
          switched: switchedModel,
          reason: "thinking_menu_not_found",
          targetModel: bestModel.key,
          targetThinking: targetThinkingKey,
          before,
          after: snapshot(current),
          current: snapshot(current),
        };
      }
    }

    const thinkingOptions = collectThinkingOptions(trigger ? trigger.el : null);
    const availableThinking = thinkingOptions.filter((opt) => opt.available);
    if (!availableThinking.length) {
      return {
        ok: false,
        switched: switchedModel,
        reason: "no_available_thinking_level",
        targetModel: bestModel.key,
        targetThinking: targetThinkingKey,
        before,
        after: snapshot(current),
        current: snapshot(current),
      };
    }
    availableThinking.sort((a, b) => b.rank - a.rank);
    let chosenThinking = availableThinking.find((opt) => opt.key === targetThinkingKey) || null;
    let thinkingFallback = false;
    if (!chosenThinking) {
      chosenThinking = availableThinking[0];
      thinkingFallback = true;
    }
    const selectedThinkingKnown = availableThinking.some((opt) => isSelectedOption(opt.el));
    const thinkingAlreadyCurrent = selectedThinkingKnown
      ? isSelectedOption(chosenThinking.el)
      : chosenThinking.key === current.thinkingKey;
    if (!thinkingAlreadyCurrent) {
      if (!clickElement(chosenThinking.el)) {
        return {
          ok: false,
          switched: switchedModel,
          reason: "thinking_click_failed",
          targetModel: bestModel.key,
          targetThinking: targetThinkingKey,
          before,
          after: snapshot(current),
          current: snapshot(current),
        };
      }
      switchedThinking = true;
      await sleep(selectionWaitMs);
      current = {
        ...current,
        thinkingKey: chosenThinking.key,
        thinkingLabel: chosenThinking.label,
      };
    }

    // --- Close menus & re-read the REAL button text to confirm --------------
    closeMenus();
    menuOpened = false;
    const confirmed = await waitFor(
      () => {
        const btn = findModelButton();
        if (!btn) return null;
        const parsed = parseCurrent(btn);
        if (parsed.modelKey !== bestModel.key) return null;
        if (parsed.thinkingKey === chosenThinking.key) return parsed;
        // Gemini hides the secondary thinking text on the trigger button when
        // thinking level is "Low", so an absent secondary label means Low.
        if (chosenThinking.key === "low" && !parsed.thinkingKey && !hasSecondaryThinkingText(btn)) {
          return { ...parsed, thinkingKey: "low", thinkingLabel: "Low" };
        }
        return null;
      },
      Math.max(200, Math.min(menuWaitMs, 1500))
    );
    let afterState = confirmed;
    if (!afterState) {
      const btn = findModelButton();
      afterState = btn
        ? parseCurrent(btn)
        : {
            ...current,
            modelKey: current.modelKey,
            modelLabel: current.modelLabel,
            thinkingKey: current.thinkingKey,
            thinkingLabel: current.thinkingLabel,
          };
    }
    const after = snapshot(afterState);
    const verified =
      afterState.modelKey === bestModel.key &&
      (afterState.thinkingKey === chosenThinking.key ||
        (chosenThinking.key === "low" &&
          !afterState.thinkingKey &&
          !hasSecondaryThinkingText(findModelButton())));

    if (targetModel.mode !== "specific") {
      writeCache({
        modelKey: bestModel.key,
        modelLabel: bestModel.label,
      });
    } else if (cache && !modelFallback && bestModel.key === targetModel.key) {
      // Explicit successful selection also refreshes the discovered best tier.
      writeCache({
        modelKey: bestModel.key,
        modelLabel: bestModel.label,
      });
    }

    const switched = switchedModel || switchedThinking;
    const fallback = modelFallback || thinkingFallback;
    return {
      ok: verified,
      ...(verified ? {} : { reason: "selection_not_applied" }),
      switched,
      verified,
      ...(fallback ? { fallback: true } : {}),
      ...(modelFallback ? { modelFallback: true } : {}),
      ...(thinkingFallback ? { thinkingFallback: true } : {}),
      model: bestModel.label,
      thinking: chosenThinking.label,
      targetModel: bestModel.key,
      targetThinking: chosenThinking.key,
      requestedModel: targetModel.mode === "specific" ? targetModel.key : "best",
      requestedThinking: targetThinkingKey,
      switchedModel,
      switchedThinking,
      before,
      after,
      previous: before,
      current: after,
    };
  } catch (err) {
    return {
      ok: false,
      switched: switchedModel || switchedThinking,
      reason: "model_selection_error",
      error: String((err && err.message) || err || "model selection failed"),
      targetModel: targetModel.mode === "specific" ? targetModel.key : "best",
      targetThinking: targetThinkingKey,
      before: snapshot(current),
      after: snapshot(current),
      current: snapshot(current),
    };
  } finally {
    if (menuOpened) {
      try {
        closeMenus();
      } catch {}
    }
  }
}
