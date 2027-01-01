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
    const waitForEditor = async (timeoutMs = 6000) =>
      Boolean(await waitFor(() => findEditor(), timeoutMs, 120));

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
      const projects = collectProjects();

      if (!forceCreate) {
        const existing = projects.find((p) =>
          p.folders.some((f) => normalizePath(f.workspace) === targetNorm)
        );
        if (existing) {
          const folder = existing.folders.find((f) => normalizePath(f.workspace) === targetNorm);
          return {
            ok: true,
            existed: true,
            workspace: (folder && folder.workspace) || dirPath,
            workspaceId: existing.projectId,
            projectId: existing.projectId,
            title: existing.name,
            name: existing.name,
          };
        }

        // P0-2: with zero folder/workspace bindings on the list we cannot prove
        // the project is missing, so opening the create dialog would manufacture
        // a duplicate project. Report the precise, actionable error instead.
        const hasPathBindings = projects.some((p) => {
          const folders = Array.isArray(p.folders) ? p.folders : [];
          if (folders.some((f) => String((f && f.workspace) || "").trim())) return true;
          return Boolean(String(p.workspacePath || "").trim());
        });
        if (projects.length > 0 && !hasPathBindings) {
          const scene = probeScene();
          return {
            ok: false,
            error: "workspace_path_unavailable",
            workspace: dirPath,
            path: dirPath,
            projectCount: projects.length,
            candidates: candidateList(projects),
            url: scene.url,
            sidebarVisible: scene.sidebarVisible,
            hint:
              "Project list exposes no folder/workspace bindings; refusing to create a duplicate project. Pass workspaceId directly, set forceCreate:true to create anyway, or wait for the project list to render folders.",
          };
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

      const baseName =
        dirPath
          .replace(/[\\/]+$/g, "")
          .split(/[\\/]/)
          .filter(Boolean)
          .pop() || dirPath;
      const folderObj = {
        workspace: dirPath,
        folderName: baseName,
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

      let createdProject = null;
      const foundDeadline = now() + 3000;
      while (now() < foundDeadline) {
        const projects = collectProjects();
        createdProject =
          projects.find((p) => p.folders.some((f) => normalizePath(f.workspace) === targetNorm)) ||
          (title ? projects.find((p) => p.name === title) : null) ||
          null;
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
          warnings,
        };
      }
      return {
        ok: true,
        existed: false,
        workspace: dirPath,
        workspaceId: createdProject.projectId,
        projectId: createdProject.projectId,
        title: createdProject ? createdProject.name : title || baseName,
        name: createdProject ? createdProject.name : title || baseName,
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
      const base = {
        workspaceId: projectId,
        projectId,
        title: project.name || String(opts.title || opts.workspaceTitle || ""),
        workspacePath: project.workspacePath || String(opts.path || opts.workspacePath || ""),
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
        if (workspacePath) {
          const created = await createWorkspace({
            path: workspacePath,
            title: workspaceTitle,
            forceCreate: opts.forceCreate,
          });
          if (!created.ok) return created;
          workspaceId = created.workspaceId || created.projectId || workspaceId;
          workspacePath = created.workspace || workspacePath;
          workspaceTitle = created.title || workspaceTitle;
          workspaceCreated = created.existed === false;
          existed = created.existed;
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
        const opened = await openWorkspace({ workspaceId });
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
      try {
        btn.click();
      } catch (err) {
        return { ok: false, error: "new_chat_click_failed", chatMode };
      }
      const ready = await waitFor(
        () => {
          const editor = findEditor();
          if (!editor) return null;
          const curSession = parseSessionId(location.href);
          if (isPlainChatPath() || (curSession && curSession !== beforeSession)) return editor;
          return null;
        },
        6000,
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
        clicked: selector,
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
