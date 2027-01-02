async (action, args = {}) => {
  try {
    const A = args && typeof args === "object" ? args : {};
    const rawAction = String(action || "").trim();
    const aliasMap = {
      projects: "workspaces",
      create_project: "create_workspace",
      open_project: "open_workspace",
      views: "tabs",
    };
    const act = aliasMap[rawAction] || rawAction;
    const txt = (el) => ((el && (el.innerText || el.textContent)) || "").trim();
    const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const now = () => Date.now();
    const warnings = [];
    const isVisible = (el) => {
      if (!el) return false;
      try {
        if (el.hidden) return false;
        if (typeof el.getClientRects === "function") return el.getClientRects().length > 0;
        return true;
      } catch {
        return true;
      }
    };

    const normalizePath = (p) => {
      let s = String(p || "").trim();
      if (!s) return "";
      const windowsLike = /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\");
      s = s.replace(/\\/g, "/").replace(/\/+$/, "");
      if (windowsLike) s = s.toLowerCase();
      return s;
    };
    const normalizeName = (value) =>
      String(value || "")
        .trim()
        .toLowerCase()
        .replace(/\.[a-z0-9]{1,8}$/i, "")
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
    const pathBaseName = (p) =>
      String(p || "")
        .replace(/[\\/]+$/g, "")
        .split(/[\\/]/)
        .filter(Boolean)
        .pop() || "";

    // The live Doubao client does not expose folderPath anywhere in the sidebar
    // fiber or project-detail panel (only projectId/name and a display-only
    // work-directory label). A lightweight local path -> workspaceId cache keeps
    // repeat dispatches from creating duplicate projects, and every view also
    // mirrors the binding in localStorage (same-origin fallback).
    const WORKSPACE_MAP_KEY = "agent-commander:doubao:workspace-map:v1";
    const normalizeWorkspaceMapEntry = (key, value) => {
      const norm = normalizePath(key);
      if (!norm) return null;
      if (
        value &&
        typeof value === "object" &&
        value.workspaceId !== undefined &&
        value.workspaceId !== null &&
        String(value.workspaceId).trim() !== ""
      ) {
        return {
          normPath: norm,
          workspaceId: String(value.workspaceId).trim(),
          path: String(value.path || key || ""),
          title: String(value.title || value.name || ""),
        };
      }
      if (typeof value === "string" || typeof value === "number") {
        const id = String(value).trim();
        if (id) return { normPath: norm, workspaceId: id, path: String(key || ""), title: "" };
      }
      return null;
    };
    const normalizeWorkspaceMap = (input) => {
      const out = {};
      if (!input || typeof input !== "object" || Array.isArray(input)) return out;
      for (const [key, value] of Object.entries(input)) {
        const entry = normalizeWorkspaceMapEntry(key, value);
        if (entry) out[entry.normPath] = entry;
      }
      return out;
    };
    const readStoredWorkspaceMap = () => {
      try {
        if (
          typeof localStorage === "undefined" ||
          !localStorage ||
          typeof localStorage.getItem !== "function"
        ) {
          return {};
        }
        const raw = localStorage.getItem(WORKSPACE_MAP_KEY);
        if (!raw) return {};
        return normalizeWorkspaceMap(JSON.parse(raw));
      } catch {
        return {};
      }
    };
    const getWorkspaceMap = (incoming) => {
      const stored = readStoredWorkspaceMap();
      const supplied = normalizeWorkspaceMap(incoming);
      return { ...stored, ...supplied };
    };
    const rememberWorkspaceBinding = (pathValue, workspaceId, title) => {
      const entry = normalizeWorkspaceMapEntry(pathValue, {
        workspaceId,
        path: pathValue,
        title,
      });
      if (!entry) return null;
      try {
        if (
          typeof localStorage !== "undefined" &&
          localStorage &&
          typeof localStorage.getItem === "function" &&
          typeof localStorage.setItem === "function"
        ) {
          const current = readStoredWorkspaceMap();
          current[entry.normPath] = entry;
          localStorage.setItem(WORKSPACE_MAP_KEY, JSON.stringify(current));
        }
      } catch {}
      return entry;
    };
    const parseSessionId = (href = location.href) => {
      const m = String(href || "").match(/\/chat\/(\d+)(?:[/?#]|$)/);
      return m ? m[1] : null;
    };
    const parseWorkspaceId = (href = location.href) => {
      const m = String(href || "").match(/\/chat\/workspace\/(\d+)(?:[/?#]|$)/);
      return m ? m[1] : null;
    };
    // Multi-view surfaces carry their identity in `?viewId=101` (seen on
    // doubao-launcher/chat). Never throws on odd hrefs.
    const parseViewId = (href = location.href) => {
      const m = String(href || "").match(/[?&#]viewId=([^&#\s]+)/i);
      if (!m) return null;
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    };
    const isPlainChatPath = () => {
      try {
        const p = location.pathname || "";
        return p === "/chat" || p === "/chat/";
      } catch {
        return false;
      }
    };

    const getFiber = (el) => {
      if (!el) return null;
      try {
        const key = Object.keys(el).find(
          (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
        );
        return key ? el[key] : null;
      } catch {
        return null;
      }
    };
    const walkFiber = (start, visit, limit = 30000) => {
      const seen = new Set();
      const stack = start ? [start] : [];
      let count = 0;
      while (stack.length && count < limit) {
        const f = stack.pop();
        if (!f || typeof f !== "object" || seen.has(f)) continue;
        seen.add(f);
        count++;
        try {
          visit(f);
        } catch {}
        if (f.child) stack.push(f.child);
        if (f.sibling) stack.push(f.sibling);
      }
    };

    const collectProjects = () => {
      const map = new Map();
      const addProject = (proj) => {
        if (!proj || typeof proj !== "object") return;
        if (proj.projectId === undefined || proj.projectId === null) return;
        const id = String(proj.projectId);
        const cur = map.get(id) || { projectId: id, name: "", folders: [], conversationIds: [] };
        if (proj.name) cur.name = String(proj.name);
        if (Array.isArray(proj.folders)) {
          for (const f of proj.folders) {
            if (!f || typeof f !== "object") continue;
            const norm = normalizePath(f.workspace);
            const exists = cur.folders.some(
              (x) =>
                (x.projectFolderId !== undefined &&
                  f.projectFolderId !== undefined &&
                  x.projectFolderId === f.projectFolderId &&
                  normalizePath(x.workspace) === norm) ||
                (normalizePath(x.workspace) && normalizePath(x.workspace) === norm)
            );
            if (!exists) {
              cur.folders.push({
                projectFolderId: f.projectFolderId,
                projectId: f.projectId !== undefined ? f.projectId : id,
                folderDeviceId: f.folderDeviceId,
                folderDeviceName: f.folderDeviceName,
                folderName: f.folderName,
                workspace: f.workspace,
                isPrimary: Boolean(f.isPrimary),
              });
            } else if (f.isPrimary) {
              for (const x of cur.folders) {
                if (normalizePath(x.workspace) === norm) x.isPrimary = true;
              }
            }
          }
        }
        if (Array.isArray(proj.conversationIds)) {
          for (const c of proj.conversationIds) {
            if (c !== undefined && c !== null && !cur.conversationIds.includes(c)) {
              cur.conversationIds.push(c);
            }
          }
        }
        map.set(id, cur);
      };
      const sections = Array.from(
        document.querySelectorAll('section[data-testid="project-grouped-section"]')
      );
      const visitProps = (fiber) => {
        const props = fiber && fiber.memoizedProps;
        if (!props || typeof props !== "object") return;
        if (props.project && typeof props.project === "object") addProject(props.project);
      };
      for (const sec of sections) {
        const fiber = getFiber(sec);
        if (!fiber) continue;
        let up = fiber;
        for (let i = 0; up && i < 6; i++) {
          visitProps(up);
          up = up.return;
        }
        walkFiber(fiber.child || fiber, visitProps);
      }
      if (map.size === 0 && sections.length > 0) {
        for (const sec of sections) {
          let up = getFiber(sec);
          for (let i = 0; up && i < 3; i++) up = up.return;
          if (up) walkFiber(up, visitProps, 40000);
        }
      }
      return Array.from(map.values()).map((p) => {
        const primary = p.folders.find((f) => f.isPrimary) || p.folders[0] || null;
        return {
          projectId: p.projectId,
          workspaceId: p.projectId,
          name: p.name,
          title: p.name,
          folders: p.folders,
          workspacePath: primary ? String(primary.workspace || "") : "",
          directories: p.folders.map((f) => f.workspace).filter(Boolean),
          conversationIds: p.conversationIds,
        };
      });
    };

    const findProject = (projects, query = {}) => {
      const rawId = query.workspaceId !== undefined ? query.workspaceId : query.projectId;
      if (rawId !== undefined && rawId !== null && String(rawId).trim() !== "") {
        const wanted = String(rawId).trim();
        const byId = projects.find((p) => String(p.projectId) === wanted);
        if (byId) return byId;
      }
      const pathNorm = normalizePath(query.path || query.workspacePath);
      if (pathNorm) {
        const byPath = projects.find((p) =>
          p.folders.some((f) => normalizePath(f.workspace) === pathNorm)
        );
        if (byPath) return byPath;
      }
      const title = String(query.title || query.workspaceTitle || query.name || "").trim();
      if (title) {
        const lower = title.toLowerCase();
        const byTitle =
          projects.find((p) => String(p.name || "").trim() === title) ||
          projects.find((p) => String(p.name || "").trim().toLowerCase() === lower) ||
          projects.find((p) => {
            const n = String(p.name || "").trim().toLowerCase();
            return n && (n.includes(lower) || lower.includes(n));
          });
        if (byTitle) return byTitle;
      }
      return null;
    };

    const waitFor = async (fn, timeoutMs = 6000, stepMs = 100) => {
      const end = now() + timeoutMs;
      while (now() < end) {
        let value = null;
        try {
          value = fn();
        } catch {}
        if (value) return value;
        await sleep(stepMs);
      }
      try {
        return fn() || null;
      } catch {
        return null;
      }
    };

    // Shared editor contract with send_doubao_prompt.js / check_doubao_status.js:
    // only provably editable nodes qualify, composer subtree first. The plain
    // wrapper `[data-testid="chat_input_input"]` must never be returned here, or
    // every control action reports editor ready on a non-writable container.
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
    const resolveEditor = () => {
      for (const selector of EDITOR_SELECTORS) {
        let node = null;
        try {
          node = document.querySelector(selector);
        } catch {
          node = null;
        }
        if (node && isEditableNode(node)) return { editor: node, selector };
      }
      return { editor: null, selector: null };
    };
    const findEditor = () => resolveEditor().editor;

    const navigate = (path) => {
      try {
        const u = new URL(location.href);
        const base = u.origin && u.origin !== "null" ? u.origin : `${u.protocol}//${u.host}`;
        location.href = base + path;
      } catch {
        location.href = String(location.origin || "") + path;
      }
    };
    const scheduleNavigate = (path) => {
      setTimeout(() => {
        try {
          navigate(path);
        } catch {}
      }, 20);
    };

    const projectHomeButtons = () =>
      Array.from(
        document.querySelectorAll(
          'section[data-testid="project-grouped-section"] button[aria-label="项目主页"]'
        )
      );
    const buttonMatchesProject = (btn, project) => {
      let fiber = getFiber(btn);
      for (let i = 0; fiber && i < 40; i++) {
        const props = fiber.memoizedProps;
        if (
          props &&
          props.project &&
          props.project.projectId !== undefined &&
          String(props.project.projectId) === String(project.projectId)
        ) {
          return true;
        }
        fiber = fiber.return;
      }
      if (project.name) {
        let el = btn;
        for (let i = 0; el && i < 8; i++) {
          if (el.matches && el.matches('section[data-testid="project-grouped-section"]')) break;
          if (txt(el).includes(project.name)) return true;
          el = el.parentElement;
        }
      }
      return false;
    };

    const setNativeValue = (el, value) => {
      try {
        const proto =
          el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && typeof desc.set === "function") desc.set.call(el, value);
        else el.value = value;
      } catch {
        el.value = value;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };

    const CREATE_TRIGGER_SELECTORS = [
      '[data-testid="conversation-list-v2-project-create-menu-trigger"]',
      '[data-testid="conversation-list-v2-project-empty-create-blank"]',
      // Semantic fallback: reachable even when the project section mounts late
      // or the testid is renamed per client build.
      '[data-testid="project-grouped-section"] button[aria-label="新建项目"]',
    ];
    const triggerHitKey = (selector) => {
      if (selector.includes("menu-trigger")) return "menuTrigger";
      if (selector.includes("empty-create-blank")) return "emptyCreate";
      if (selector.includes("aria-label")) return "ariaNewProject";
      return selector;
    };
    const findCreateTrigger = () => {
      const hits = { menuTrigger: 0, emptyCreate: 0, ariaNewProject: 0 };
      for (const selector of CREATE_TRIGGER_SELECTORS) {
        let node = null;
        try {
          node = document.querySelector(selector);
        } catch {
          node = null;
        }
        if (!node) continue;
        hits[triggerHitKey(selector)] = 1;
        const disabledAttr =
          typeof node.getAttribute === "function" ? node.getAttribute("aria-disabled") : "";
        const disabled =
          String(disabledAttr || "").toLowerCase() === "true" || node.disabled === true;
        if (!disabled) return { trigger: node, selector, hits };
      }
      return { trigger: null, selector: null, hits };
    };
    const probeScene = () => {
      const url = String(location.href || "");
      let sidebarVisible = false;
      try {
        sidebarVisible = Boolean(
          document.querySelector('[data-testid="project-grouped-section"]') ||
            document.querySelector('[data-testid="conversation-list-v2"]') ||
            document.querySelectorAll('section[data-testid="project-grouped-section"]').length
        );
      } catch {
        sidebarVisible = false;
      }
      return { url, sidebarVisible };
    };
    const candidateList = (projects) =>
      (Array.isArray(projects) ? projects : []).slice(0, 20).map((p) => ({
        workspaceId: p.projectId,
        projectId: p.projectId,
        title: p.name,
      }));

    const createWorkspace = async (opts) => {
      const dirPath = String(opts.path || opts.cwd || "").trim();
      if (!dirPath) return { ok: false, error: "missing_path" };
      const forceCreate = opts.forceCreate === true;
      const title = String(opts.title || opts.name || "").trim();
      const targetNorm = normalizePath(dirPath);
      const baseName = pathBaseName(dirPath);
      const baseNameNorm = normalizeName(baseName);
      const titleNorm = normalizeName(title);
      const projects = collectProjects();
      const workspaceMap = getWorkspaceMap(opts.workspaceMap);
      const projectNameMatches = (project) => {
        const nameNorm = normalizeName(project && project.name);
        if (!nameNorm) return false;
        return Boolean(
          (baseNameNorm && nameNorm === baseNameNorm) || (titleNorm && nameNorm === titleNorm)
        );
      };
      const hasPathBindings = projects.some((p) => {
        const folders = Array.isArray(p.folders) ? p.folders : [];
        if (folders.some((f) => String((f && f.workspace) || "").trim())) return true;
        return Boolean(String(p.workspacePath || "").trim());
      });
      let pathBindingUnverified = false;

      if (!forceCreate) {
        const existing = projects.find((p) =>
          p.folders.some((f) => normalizePath(f.workspace) === targetNorm)
        );
        if (existing) {
          const folder = existing.folders.find((f) => normalizePath(f.workspace) === targetNorm);
          const boundPath = (folder && folder.workspace) || dirPath;
          return {
            ok: true,
            existed: true,
            matchedBy: "folderPath",
            workspace: boundPath,
            workspaceId: existing.projectId,
            projectId: existing.projectId,
            title: existing.name,
            name: existing.name,
            workspaceBinding: rememberWorkspaceBinding(
              boundPath,
              existing.projectId,
              existing.name
            ),
          };
        }

        // Local path -> workspaceId cache (adapter-supplied or localStorage).
        const cached = workspaceMap[targetNorm];
        if (cached && cached.workspaceId) {
          const byCache = projects.find(
            (p) => String(p.projectId) === String(cached.workspaceId)
          );
          if (byCache) {
            const boundPath = cached.path || dirPath;
            return {
              ok: true,
              existed: true,
              matchedBy: "cache",
              workspace: boundPath,
              workspaceId: byCache.projectId,
              projectId: byCache.projectId,
              title: byCache.name || cached.title,
              name: byCache.name || cached.title,
              workspaceBinding: rememberWorkspaceBinding(
                boundPath,
                byCache.projectId,
                byCache.name || cached.title
              ),
            };
          }
        }

        // Sidebar fibers expose project names but not folderPath. When the
        // folder path cannot be matched, fall back to a normalized name match
        // (path basename or requested title) before creating anything.
        const nameMatched = projects.filter(projectNameMatches);
        if (nameMatched.length === 1) {
          const match = nameMatched[0];
          const folder =
            match.folders.find((f) => normalizePath(f.workspace) === targetNorm) ||
            match.folders.find((f) => f && f.isPrimary) ||
            match.folders[0] ||
            null;
          const boundPath = (folder && folder.workspace) || dirPath;
          return {
            ok: true,
            existed: true,
            matchedBy: "name",
            workspace: boundPath,
            workspaceId: match.projectId,
            projectId: match.projectId,
            title: match.name,
            name: match.name,
            workspaceBinding: rememberWorkspaceBinding(boundPath, match.projectId, match.name),
          };
        }
        if (nameMatched.length > 1) {
          const scene = probeScene();
          return {
            ok: false,
            error: "workspace_name_ambiguous",
            workspace: dirPath,
            path: dirPath,
            projectCount: projects.length,
            matchedBy: "name",
            candidates: candidateList(nameMatched),
            url: scene.url,
            sidebarVisible: scene.sidebarVisible,
            hint:
              "Multiple projects share the normalized name of this path; pass workspaceId directly or forceCreate:true to create a separate project deliberately.",
          };
        }

        // No match and the list exposes no folder bindings: we cannot prove the
        // path is unbound, but refusing forever deadlocks every new workspace.
        // Proceed with creation and flag the unverified binding so the caller can
        // see it was a best-effort dedupe decision.
        if (projects.length > 0 && !hasPathBindings) {
          pathBindingUnverified = true;
          warnings.push("workspace_path_binding_unverified");
        }
      }

      // P0-2: the create trigger mounts asynchronously in the real client, so
      // poll (with a semantic aria-label fallback) before giving up.
      const readyTrigger = await waitFor(() => findCreateTrigger().trigger, 7000, 120);
      const triggerInfo = findCreateTrigger();
      const trigger = readyTrigger || triggerInfo.trigger;
      if (!trigger) {
        const scene = probeScene();
        return {
          ok: false,
          error: "create_trigger_not_found",
          selectorHits: triggerInfo.hits,
          triggerSelectors: CREATE_TRIGGER_SELECTORS.slice(),
          sidebarVisible: scene.sidebarVisible,
          url: scene.url,
          waitedMs: 7000,
          candidates: candidateList(projects),
        };
      }
      try {
        trigger.click();
      } catch (err) {
        return { ok: false, error: "create_trigger_click_failed", message: String(err && err.message || err) };
      }

      const folderList = await waitFor(
        () => document.querySelector('[data-testid="project-shared-project-folder-list"]'),
        6000,
        100
      );
      if (!folderList) return { ok: false, error: "create_dialog_not_found" };

      let fiber = getFiber(folderList);
      let handlerFiber = null;
      let guard = 0;
      while (fiber && guard++ < 60) {
        const props = fiber.memoizedProps;
        if (props && props.onFoldersChange) {
          handlerFiber = fiber;
          break;
        }
        fiber = fiber.return;
      }
      if (!handlerFiber) {
        return { ok: false, error: "folder_change_handler_not_found" };
      }

      const handlerProps = handlerFiber.memoizedProps || {};
      let currentDeviceId =
        handlerProps.currentDeviceId !== undefined
          ? handlerProps.currentDeviceId
          : handlerProps.deviceId !== undefined
          ? handlerProps.deviceId
          : "";
      let currentDeviceName =
        handlerProps.currentDeviceName !== undefined
          ? handlerProps.currentDeviceName
          : handlerProps.deviceName !== undefined
          ? handlerProps.deviceName
          : "";
      if (!currentDeviceId || !currentDeviceName) {
        let up = handlerFiber.return;
        let hops = 0;
        while (up && hops++ < 20 && (!currentDeviceId || !currentDeviceName)) {
          const pp = up.memoizedProps;
          if (pp) {
            if (!currentDeviceId && pp.currentDeviceId !== undefined) currentDeviceId = pp.currentDeviceId;
            if (!currentDeviceName && pp.currentDeviceName !== undefined) currentDeviceName = pp.currentDeviceName;
            if (!currentDeviceId && pp.deviceId !== undefined) currentDeviceId = pp.deviceId;
            if (!currentDeviceName && pp.deviceName !== undefined) currentDeviceName = pp.deviceName;
          }
          up = up.return;
        }
      }

      const folderDisplayName = baseName || dirPath;
      const folderObj = {
        workspace: dirPath,
        folderName: folderDisplayName,
        isPrimary: true,
        folderDeviceId: currentDeviceId,
        folderDeviceName: currentDeviceName,
      };

      const hooks = [];
      try {
        const seenHooks = new Set();
        let hook = handlerFiber.memoizedState;
        while (hook && typeof hook === "object" && !seenHooks.has(hook) && hooks.length < 80) {
          seenHooks.add(hook);
          hooks.push(hook);
          if (!hook.next || hook.next === hook) break;
          hook = hook.next;
        }
      } catch {}
      const stateHook = hooks.find(
        (h) =>
          h &&
          h.queue &&
          typeof h.queue.dispatch === "function" &&
          Array.isArray(h.memoizedState)
      );
      let dispatched = false;
      if (stateHook) {
        try {
          stateHook.queue.dispatch([folderObj]);
          dispatched = true;
        } catch (err) {
          warnings.push("dispatch_failed: " + String((err && err.message) || err));
        }
      }
      const refHook = hooks.find(
        (h) =>
          h &&
          h.memoizedState &&
          typeof h.memoizedState === "object" &&
          Array.isArray(h.memoizedState.current)
      );
      let refUpdated = false;
      if (refHook) {
        try {
          refHook.memoizedState.current = [folderObj];
          refUpdated = true;
        } catch (err) {
          warnings.push("ref_update_failed: " + String((err && err.message) || err));
        }
      }
      let callbackCalled = false;
      if (typeof handlerProps.onFoldersChange === "function") {
        try {
          handlerProps.onFoldersChange([folderObj]);
          callbackCalled = true;
        } catch (err) {
          warnings.push("onFoldersChange_failed: " + String((err && err.message) || err));
        }
      }
      if (!dispatched && !refUpdated && !callbackCalled) {
        return { ok: false, error: "folder_hooks_not_found" };
      }

      if (title) {
        const nameInput = await waitFor(
          () => document.querySelector('[data-testid="project-shared-create-project-name-input"]'),
          1500,
          60
        );
        if (nameInput) setNativeValue(nameInput, title);
        else warnings.push("title_input_not_found");
      }

      const instruction = String(opts.instruction || "").trim();
      if (instruction) {
        const instructionInput = await waitFor(() => {
          const selectors = [
            '[data-testid="project-shared-create-project-instruction-input"]',
            '[data-testid*="project-instruction"] textarea',
            '[data-testid*="instruction"] textarea',
            'textarea[placeholder*="指令"]',
          ];
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el && isVisible(el)) return el;
          }
          return null;
        }, 800, 60);
        if (instructionInput) setNativeValue(instructionInput, instruction);
      }

      await sleep(150);
      const beforeCreateIds = new Set(
        collectProjects().map((p) => String(p.projectId))
      );
      const confirmBtn = await waitFor(
        () => document.querySelector('[data-testid="project-shared-create-project-confirm"]'),
        1500,
        60
      );
      if (!confirmBtn) return { ok: false, error: "confirm_button_not_found", workspace: dirPath };
      try {
        confirmBtn.click();
      } catch (err) {
        return { ok: false, error: "confirm_click_failed", workspace: dirPath };
      }

      const closedDeadline = now() + 9000;
      let closed = false;
      while (now() < closedDeadline) {
        const confirm = document.querySelector('[data-testid="project-shared-create-project-confirm"]');
        const list = document.querySelector('[data-testid="project-shared-project-folder-list"]');
        if ((!confirm || !isVisible(confirm)) && (!list || !isVisible(list))) {
          closed = true;
          break;
        }
        await sleep(120);
      }

      const findCreatedProject = (list) => {
        if (!Array.isArray(list)) return null;
        const byPath = list.find((p) =>
          p.folders.some((f) => normalizePath(f.workspace) === targetNorm)
        );
        if (byPath) return byPath;
        const fresh = list.filter((p) => !beforeCreateIds.has(String(p.projectId)));
        const freshTitle = title
          ? fresh.find((p) => String(p.name || "").trim() === title)
          : null;
        if (freshTitle) return freshTitle;
        const freshBase = baseName
          ? fresh.find((p) => normalizeName(p.name) === baseNameNorm)
          : null;
        if (freshBase) return freshBase;
        if (fresh.length === 1) return fresh[0];
        if (fresh.length > 1) {
          return fresh.find((p) => projectNameMatches(p)) || fresh[0];
        }
        return (
          (title ? list.find((p) => String(p.name || "").trim() === title) : null) || null
        );
      };
      let createdProject = null;
      const foundDeadline = now() + 3000;
      while (now() < foundDeadline) {
        createdProject = findCreatedProject(collectProjects());
        if (createdProject) break;
        await sleep(150);
      }

      if (!closed) {
        return {
          ok: false,
          error: "create_confirm_timeout",
          workspace: dirPath,
          workspaceId: createdProject ? createdProject.projectId : null,
          projectId: createdProject ? createdProject.projectId : null,
          warnings,
        };
      }
      if (
        !createdProject ||
        createdProject.projectId === undefined ||
        createdProject.projectId === null ||
        String(createdProject.projectId).trim() === ""
      ) {
        return {
          ok: false,
          error: "create_unconfirmed",
          workspace: dirPath,
          workspaceId: null,
          projectId: null,
          ...(pathBindingUnverified ? { pathBindingUnverified: true } : {}),
          warnings,
        };
      }
      return {
        ok: true,
        existed: false,
        matchedBy: "created",
        workspace: dirPath,
        workspaceId: createdProject.projectId,
        projectId: createdProject.projectId,
        title: createdProject ? createdProject.name : title || baseName,
        name: createdProject ? createdProject.name : title || baseName,
        ...(pathBindingUnverified ? { pathBindingUnverified: true } : {}),
        workspaceBinding: rememberWorkspaceBinding(
          dirPath,
          createdProject.projectId,
          createdProject.name || title || baseName
        ),
        ...(warnings.length ? { warnings } : {}),
      };
    };

    const openWorkspace = async (opts) => {
      const projects = collectProjects();
      let project = findProject(projects, opts);
      const wantedId = opts.workspaceId !== undefined ? opts.workspaceId : opts.projectId;
      if (!project && wantedId !== undefined && wantedId !== null && String(wantedId).trim() !== "") {
        project = {
          projectId: String(wantedId).trim(),
          workspaceId: String(wantedId).trim(),
          name: String(opts.title || opts.workspaceTitle || ""),
          folders: [],
          workspacePath: String(opts.path || opts.workspacePath || ""),
        };
      }
      if (!project) {
        return {
          ok: false,
          error: "workspace_not_found",
          workspaceId: wantedId !== undefined ? wantedId : null,
          hint: projects.slice(0, 20).map((p) => ({ id: p.projectId, title: p.name })),
        };
      }
      const projectId = String(project.projectId);
      const resolvedWorkspacePath =
        project.workspacePath || String(opts.path || opts.workspacePath || "");
      const base = {
        workspaceId: projectId,
        projectId,
        title: project.name || String(opts.title || opts.workspaceTitle || ""),
        workspacePath: resolvedWorkspacePath,
        ...(resolvedWorkspacePath
          ? {
              workspaceBinding: rememberWorkspaceBinding(
                resolvedWorkspacePath,
                projectId,
                project.name || String(opts.title || opts.workspaceTitle || "")
              ),
            }
          : {}),
      };
      if (parseWorkspaceId(location.href) === projectId && findEditor()) {
        return { ok: true, method: "already", ...base, url: location.href, editorReady: true };
      }
      const btn = projectHomeButtons().find((b) => buttonMatchesProject(b, project));
      if (btn) {
        try {
          btn.click();
        } catch {}
        const ready = await waitFor(
          () =>
            parseWorkspaceId(location.href) === projectId && findEditor() ? findEditor() : null,
          2500,
          120
        );
        if (ready) {
          return { ok: true, method: "click", ...base, url: location.href, editorReady: true };
        }
      }
      scheduleNavigate(`/chat/workspace/${encodeURIComponent(projectId)}`);
      return { ok: true, method: "navigate", ...base, url: location.href, navigating: true };
    };

    const openConversation = async (opts) => {
      const sessionId = String(opts.sessionId || opts.conversationId || "").trim();
      if (!sessionId) return { ok: false, error: "missing_session_id" };
      const before = location.href;
      const anchors = Array.from(document.querySelectorAll('a[href^="/chat/"]'));
      let anchor =
        anchors.find((a) => {
          const hrefAttr = attr(a, "href");
          const m = String(hrefAttr || "").match(/^\/chat\/(\d+)(?:[/?#]|$)/);
          return m && m[1] === sessionId && String(hrefAttr || "") === `/chat/${sessionId}`;
        }) || null;
      if (!anchor) {
        anchor =
          anchors.find((a) => {
            const m = String(attr(a, "href") || "").match(/^\/chat\/(\d+)(?:[/?#]|$)/);
            return m && m[1] === sessionId;
          }) || null;
      }
      if (anchor) {
        try {
          anchor.click();
        } catch {}
        const ready = await waitFor(
          () => (parseSessionId(location.href) === sessionId && findEditor() ? findEditor() : null),
          2500,
          120
        );
        if (ready) {
          return {
            ok: true,
            method: "click",
            sessionId,
            url: location.href,
            editorReady: true,
            switched: parseSessionId(before) !== sessionId,
          };
        }
      }
      scheduleNavigate(`/chat/${encodeURIComponent(sessionId)}`);
      return {
        ok: true,
        method: "navigate",
        sessionId,
        url: location.href,
        navigating: true,
        switched: parseSessionId(before) !== sessionId,
      };
    };

    const listConversations = () => {
      const anchors = Array.from(document.querySelectorAll('a[href^="/chat/"]'));
      const seen = new Map();
      for (const a of anchors) {
        const hrefAttr = attr(a, "href");
        const m = String(hrefAttr || "").match(/^\/chat\/(\d+)(?:[/?#]|$)/);
        if (!m) continue;
        const sessionId = m[1];
        const title = txt(a).replace(/\s+/g, " ").trim() || attr(a, "title") || attr(a, "aria-label") || "";
        if (!seen.has(sessionId) || (!seen.get(sessionId).title && title)) {
          seen.set(sessionId, { sessionId, title, href: hrefAttr });
        }
      }
      return Array.from(seen.values());
    };

    const hasClickHandler = (el) => {
      if (!el) return false;
      try {
        if (typeof el.onclick === "function") return true;
      } catch {}
      try {
        const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
        if (key) {
          const props = el[key];
          if (props && typeof props.onClick === "function") return true;
        }
      } catch {}
      return false;
    };
    const clickableSubtree = (root) => {
      const out = [];
      if (!root) return out;
      const queue = [root];
      const seen = new Set();
      let guard = 0;
      while (queue.length && guard++ < 500) {
        const el = queue.shift();
        if (!el || seen.has(el)) continue;
        seen.add(el);
        out.push(el);
        let children = [];
        try {
          children = Array.from(el.children || []);
        } catch {
          children = [];
        }
        for (const child of children) queue.push(child);
      }
      return out;
    };
    // Live Doubao wraps the sidebar row in a plain
    // `[data-testid="create_conversation_button"]` div: the outer wrapper has no
    // onClick, the first child row carries the React handler. Clicking the
    // wrapper is a silent no-op, so resolve the real handler node first.
    const resolveNewChatClickTarget = (root) => {
      if (!root) return null;
      const nodes = clickableSubtree(root);
      const handlerNode = nodes.find((el) => isVisible(el) && hasClickHandler(el));
      if (handlerNode) return { el: handlerNode, reason: "click_handler" };
      const interactive = nodes.find((el) => {
        if (!isVisible(el)) return false;
        try {
          const tag = String(el.tagName || "").toUpperCase();
          const role = String(
            (el.getAttribute && el.getAttribute("role")) || ""
          ).toLowerCase();
          const tabIndex = el.getAttribute && el.getAttribute("tabindex");
          return (
            tag === "BUTTON" ||
            tag === "A" ||
            role === "button" ||
            (tabIndex !== null && tabIndex !== undefined)
          );
        } catch {
          return false;
        }
      });
      if (interactive) return { el: interactive, reason: "interactive_role" };
      return { el: root, reason: "root_fallback" };
    };
    const editorDraftText = (editor) => {
      if (!editor) return "";
      try {
        if (editor.value !== undefined && editor.value !== null) return String(editor.value).trim();
      } catch {}
      try {
        return String(editor.innerText || editor.textContent || "").trim();
      } catch {
        return "";
      }
    };
    const oldMessageNodes = () => {
      try {
        const explicit = Array.from(document.querySelectorAll('[data-testid="receive_message"]'));
        if (explicit.length) return explicit;
        return Array.from(
          document.querySelectorAll('[class*="message-content"], [class*="markdown"]')
        );
      } catch {
        return [];
      }
    };
    const nodeStillMounted = (node) => {
      if (!node) return false;
      try {
        if (node.isConnected === false) return false;
        if (document && typeof document.contains === "function") {
          return document.contains(node);
        }
      } catch {}
      return true;
    };

    const newChat = async (opts) => {
      const chatMode = opts.chatMode === "chat" ? "chat" : "task";
      const wsQuery = {
        workspaceId: opts.workspaceId !== undefined ? opts.workspaceId : opts.projectId,
        workspacePath: opts.workspacePath || opts.path,
        title: opts.workspaceTitle || opts.title,
      };
      const hasWorkspace =
        (wsQuery.workspaceId !== undefined && wsQuery.workspaceId !== null && String(wsQuery.workspaceId).trim() !== "") ||
        Boolean(wsQuery.workspacePath) ||
        Boolean(wsQuery.title);
      if (hasWorkspace) {
        let workspaceId = wsQuery.workspaceId;
        let workspacePath = String(wsQuery.workspacePath || "").trim();
        let workspaceTitle = String(wsQuery.title || "").trim();
        let workspaceCreated = false;
        let existed = null;
        let workspaceBinding = null;
        const hasExplicitWorkspaceId =
          workspaceId !== undefined &&
          workspaceId !== null &&
          String(workspaceId).trim() !== "";
        if (workspacePath && !hasExplicitWorkspaceId) {
          const created = await createWorkspace({
            path: workspacePath,
            title: workspaceTitle,
            forceCreate: opts.forceCreate,
            workspaceMap: opts.workspaceMap,
          });
          if (!created.ok) return created;
          workspaceId = created.workspaceId || created.projectId || workspaceId;
          workspacePath = created.workspace || workspacePath;
          workspaceTitle = created.title || workspaceTitle;
          workspaceCreated = created.existed === false;
          existed = created.existed;
          workspaceBinding = created.workspaceBinding || null;
        }
        if (!workspaceId && workspaceTitle) {
          const match = findProject(collectProjects(), { title: workspaceTitle });
          if (match) {
            workspaceId = match.projectId;
            workspaceTitle = match.name || workspaceTitle;
            workspacePath = workspacePath || match.workspacePath || "";
          }
        }
        if (workspaceId === undefined || workspaceId === null || String(workspaceId).trim() === "") {
          return { ok: false, error: "workspace_not_found", workspacePath, workspaceTitle };
        }
        const opened = await openWorkspace({
          workspaceId,
          ...(workspacePath ? { path: workspacePath } : {}),
        });
        if (!opened.ok && !opened.navigating) return opened;
        return {
          ok: true,
          chatMode,
          mode: "workspace",
          workspaceId: String(opened.workspaceId || workspaceId),
          projectId: String(opened.workspaceId || workspaceId),
          workspaceTitle: workspaceTitle || opened.title || "",
          workspacePath: workspacePath || opened.workspacePath || "",
          workspaceCreated,
          existed,
          newChat: true,
          url: opened.url || location.href,
          ...(workspaceBinding || opened.workspaceBinding
            ? { workspaceBinding: workspaceBinding || opened.workspaceBinding }
            : {}),
          ...(opened.navigating ? { navigating: true } : {}),
        };
      }

      const selector =
        chatMode === "chat"
          ? '[data-testid="create_conversation_button"]'
          : '[data-testid="create_office_task_button"]';
      const btn = document.querySelector(selector);
      if (!btn) {
        return {
          ok: false,
          error: "new_chat_button_not_found",
          chatMode,
          selector,
          url: location.href,
        };
      }
      const beforeSession = parseSessionId(location.href);
      const beforeUrl = location.href;
      const staleMessages = oldMessageNodes().slice(0, 20);
      const target = resolveNewChatClickTarget(btn);
      if (!target || !target.el) {
        return {
          ok: false,
          error: "new_chat_click_target_not_found",
          chatMode,
          selector,
          url: location.href,
        };
      }
      let clickedEl = target.el;
      try {
        clickedEl.click();
      } catch (err) {
        // Some nested rows only react to a bubbling click event.
        try {
          btn.click();
          clickedEl = btn;
        } catch {
          return { ok: false, error: "new_chat_click_failed", chatMode };
        }
      }
      const routeChanged = () => {
        const curSession = parseSessionId(location.href);
        if (isPlainChatPath()) return true;
        if (curSession && curSession !== beforeSession) return true;
        if (location.href !== beforeUrl) {
          return !curSession || curSession !== beforeSession;
        }
        return false;
      };
      let lastState = "waiting";
      const ready = await waitFor(
        () => {
          const editor = findEditor();
          if (!editor) {
            lastState = "editor_missing";
            return null;
          }
          if (!routeChanged()) {
            lastState = "route_unchanged";
            return null;
          }
          if (editorDraftText(editor) !== "") {
            lastState = "editor_not_empty";
            return null;
          }
          if (staleMessages.some(nodeStillMounted)) {
            lastState = "old_messages_present";
            return null;
          }
          lastState = "ready";
          return editor;
        },
        8000,
        120
      );
      return {
        ok: true,
        chatMode,
        mode: "new_chat",
        sessionId: parseSessionId(location.href),
        workspaceId: parseWorkspaceId(location.href),
        previousSessionId: beforeSession,
        url: location.href,
        editorReady: Boolean(ready),
        editorEmpty: Boolean(ready) && lastState === "ready",
        waitState: lastState,
        clicked: selector,
        clickTarget: {
          reason: target.reason,
          tag: String((clickedEl && clickedEl.tagName) || ""),
          role: (clickedEl && clickedEl.getAttribute && clickedEl.getAttribute("role")) || "",
        },
      };
    };

    if (act === "__ready") {
      const timeoutMs = typeof A.timeoutMs === "number" ? A.timeoutMs : 6000;
      const matches = () => {
        if (!findEditor()) return false;
        if (
          A.expectWorkspaceId !== undefined &&
          String(parseWorkspaceId(location.href) || "") !== String(A.expectWorkspaceId)
        ) {
          return false;
        }
        if (
          A.expectSessionId !== undefined &&
          String(parseSessionId(location.href) || "") !== String(A.expectSessionId)
        ) {
          return false;
        }
        if (
          A.rejectSessionId !== undefined &&
          A.rejectSessionId !== null &&
          String(A.rejectSessionId).trim() !== ""
        ) {
          const curSession = parseSessionId(location.href);
          if (
            !isPlainChatPath() &&
            (!curSession || String(curSession) === String(A.rejectSessionId))
          ) {
            return false;
          }
        }
        if (A.expectPlainChat && !isPlainChatPath()) return false;
        return true;
      };
      const end = now() + timeoutMs;
      while (now() < end && !matches()) await sleep(120);
      return {
        ok: true,
        ready: matches(),
        editorReady: Boolean(findEditor()),
        url: location.href,
        title: document.title || "",
        sessionId: parseSessionId(location.href),
        workspaceId: parseWorkspaceId(location.href),
        inWorkspace: Boolean(parseWorkspaceId(location.href)),
        plainChat: isPlainChatPath(),
      };
    }

    if (act === "workspaces") {
      const projects = collectProjects();
      return { ok: true, workspaces: projects, projects, count: projects.length };
    }
    if (act === "create_workspace") {
      return await createWorkspace(A);
    }
    if (act === "open_workspace") {
      return await openWorkspace(A);
    }
    if (act === "new_chat") {
      return await newChat(A);
    }
    if (act === "conversations") {
      return {
        ok: true,
        conversations: listConversations(),
        url: location.href,
        sessionId: parseSessionId(location.href),
        workspaceId: parseWorkspaceId(location.href),
        inWorkspace: Boolean(parseWorkspaceId(location.href)),
      };
    }
    if (act === "open_conversation") {
      return await openConversation(A);
    }
    if (act === "tabs") {
      // Compact per-view identity + editor health. `tabs`/`views` never
      // navigate: they only report where this view is and whether its editor
      // is really mounted (a canvas-only guidance page reports false).
      const probeSelectors = [
        '[data-testid="chat_input"] .ProseMirror',
        '[data-testid="chat_input"] [contenteditable="true"]',
        '[data-testid="chat_input"] textarea',
        'textarea',
        '[contenteditable="true"]',
      ];
      let editor = null;
      for (const selector of probeSelectors) {
        let node = null;
        try {
          node = document.querySelector(selector);
        } catch {
          node = null;
        }
        if (node) {
          editor = node;
          break;
        }
      }
      const editorEditable = Boolean(
        editor &&
          (String(editor.tagName || "").toUpperCase() === "TEXTAREA" ||
            editor.isContentEditable === true ||
            String(editor.getAttribute("contenteditable") || "").toLowerCase() === "true")
      );
      let textboxReady = false;
      if (editorEditable) {
        try {
          textboxReady =
            isVisible(editor) && !editor.disabled && editor.readOnly !== true;
        } catch {
          textboxReady = false;
        }
      }
      return {
        ok: true,
        url: location.href,
        title: document.title || "",
        viewId: parseViewId(location.href),
        sessionId: parseSessionId(location.href),
        workspaceId: parseWorkspaceId(location.href),
        editorEditable,
        textboxReady,
        state: textboxReady ? "ready" : "editor_unavailable",
      };
    }
    return { ok: false, error: "unknown_action", action: rawAction };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}
