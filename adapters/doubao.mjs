import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpClient, evalInTarget, readScript } from "./gemini-web.mjs";

const DEFAULT_DOUBAO_PORT = 9223;
const DEFAULT_DOUBAO_EXE = "D:\\Doubao\\app\\Doubao.exe";

function resolveDoubaoActivePortPath() {
  if (process.env.DOUBAO_DEVTOOLS_ACTIVE_PORT) {
    return process.env.DOUBAO_DEVTOOLS_ACTIVE_PORT;
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Doubao", "User Data", "DevToolsActivePort");
}

function getDoubaoCdpPort() {
  return Number(process.env.DOUBAO_CDP_PORT || DEFAULT_DOUBAO_PORT);
}

function isDoubaoRunning() {
  if (process.platform !== "win32") return false;
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "@(Get-Process -Name 'Doubao' -ErrorAction SilentlyContinue).Count"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    );
    return Number(out.trim()) > 0;
  } catch {
    return false;
  }
}

async function probeDoubaoHttp(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  if (res && res.ok) {
    const data = await res.json();
    if (data?.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
  }
  return null;
}

function launchDoubaoDetached(exePath, port) {
  if (process.platform !== "win32") {
    throw new Error(`Auto-launch is only implemented on Windows. Launch Doubao with --remote-debugging-port=${port}.`);
  }
  const cmdLine = `"${exePath}" --remote-debugging-port=${port}`;
  const psScript = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}' } | Out-Null`;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
    stdio: ["ignore", "ignore", "ignore"],
  });
}

async function waitForDoubaoWs(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ws = await probeDoubaoHttp(port);
    if (ws) return ws;
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

async function resolveDoubaoWsUrl() {
  if (process.env.DOUBAO_WS_URL) return process.env.DOUBAO_WS_URL;

  const portFile = resolveDoubaoActivePortPath();
  if (fs.existsSync(portFile)) {
    const lines = fs
      .readFileSync(portFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 2) {
      const wsPath = lines[1].startsWith("/") ? lines[1] : `/${lines[1]}`;
      return `ws://127.0.0.1:${lines[0]}${wsPath}`;
    }
  }

  const port = getDoubaoCdpPort();
  const existing = await probeDoubaoHttp(port);
  if (existing) return existing;

  const autoLaunch = process.env.DOUBAO_AUTO_LAUNCH !== "0";
  const exePath = process.env.DOUBAO_EXE || DEFAULT_DOUBAO_EXE;
  if (autoLaunch && fs.existsSync(exePath)) {
    if (isDoubaoRunning()) {
      throw new Error(
        `Doubao is already running without CDP port ${port}. Exit Doubao completely (including system tray) and retry.`
      );
    }
    launchDoubaoDetached(exePath, port);
    const launchedWs = await waitForDoubaoWs(port, 15000);
    if (launchedWs) return launchedWs;
  }

  throw new Error(
    `Doubao CDP endpoint not reachable. Start Doubao with: "${exePath}" --remote-debugging-port=${port} (or set DOUBAO_WS_URL).`
  );
}

export function createDoubaoAdapter(scriptsDir) {
  const statusScriptPath = path.join(scriptsDir, "check_doubao_status.js");
  const sendScriptPath = path.join(scriptsDir, "send_doubao_prompt.js");
  const cdp = new CdpClient(() => resolveDoubaoWsUrl());

  async function listTabs() {
    const result = await cdp.send("Target.getTargets");
    const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
    return infos
      .filter((t) => t.type === "page")
      .map((t) => ({ targetId: t.targetId, title: t.title || "", url: t.url || "" }));
  }

  async function resolveTarget({ targetId, urlContains } = {}) {
    const tabs = await listTabs();
    if (tabs.length === 0) throw new Error("No open page target found in Doubao desktop client.");
    if (targetId) {
      const exact = tabs.find((t) => t.targetId === targetId);
      if (!exact) throw new Error(`Doubao targetId=${targetId} not found.`);
      return exact;
    }
    if (urlContains) {
      const matched = tabs.find((t) => t.url.includes(urlContains) || t.title.includes(urlContains));
      if (!matched) throw new Error(`No Doubao target matching "${urlContains}" found.`);
      return matched;
    }
    return (
      tabs.find((t) => /doubao|豆包/i.test(t.url + t.title) && !/devtools/i.test(t.url)) ||
      tabs.find((t) => !/devtools|about:blank/i.test(t.url)) ||
      tabs[0]
    );
  }

  return {
    name: "doubao",
    kind: "desktop-cdp",
    describe() {
      const exePath = process.env.DOUBAO_EXE || DEFAULT_DOUBAO_EXE;
      const exeExists = fs.existsSync(exePath);
      const activePortExists = Boolean(process.env.DOUBAO_WS_URL) || fs.existsSync(resolveDoubaoActivePortPath());
      const port = getDoubaoCdpPort();
      return {
        worker: "doubao",
        kind: "desktop-cdp",
        available: activePortExists || exeExists,
        executableFound: exeExists,
        cdpPort: port,
        autoLaunch: process.env.DOUBAO_AUTO_LAUNCH !== "0",
        note: activePortExists
          ? "Doubao CDP endpoint detected."
          : exeExists
          ? `Will auto-launch "${exePath}" --remote-debugging-port=${port} when Doubao is closed.`
          : `Set DOUBAO_EXE or DOUBAO_WS_URL to enable Doubao CDP control.`,
      };
    },
    listTabs,
    async status(args = {}) {
      const target = await resolveTarget(args);
      const fnSrc = readScript(statusScriptPath);
      const data = await evalInTarget(cdp, target.targetId, `(${fnSrc})()`, 10000);
      return { worker: "doubao", targetId: target.targetId, ...data };
    },
    async send(args = {}) {
      const target = await resolveTarget(args);
      const fnSrc = readScript(sendScriptPath);
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      const options = {
        dryRun: Boolean(args.dryRun),
        clearExisting: args.clearExisting !== false,
        waitMs: typeof args.waitMs === "number" ? args.waitMs : 1500,
      };
      const data = await evalInTarget(
        cdp,
        target.targetId,
        `(${fnSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)})`,
        Math.max(10000, options.waitMs + 5000)
      );
      return { worker: "doubao", targetId: target.targetId, ...data };
    },
    close() {
      cdp.close();
    },
  };
}
