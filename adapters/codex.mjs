import { spawn, execFileSync } from "node:child_process";

function resolveCommand(cmd) {
  try {
    const out = execFileSync(process.platform === "win32" ? "where.exe" : "which", [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const list = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform === "win32") {
      return (
        list.find((p) => /\.exe$/i.test(p)) ||
        list.find((p) => /\.(cmd|bat)$/i.test(p)) ||
        list.find((p) => /\.ps1$/i.test(p)) ||
        list[0] ||
        null
      );
    }
    return list[0] || null;
  } catch {
    return null;
  }
}

function appendTail(prev, chunk, maxLen = 4000) {
  const next = prev + chunk;
  return next.length > maxLen ? next.slice(-maxLen) : next;
}

export function createCodexAdapter() {
  const jobs = new Map();
  let lastJobId = null;
  let seq = 1;

  function findBinary() {
    if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
    return resolveCommand("codex");
  }

  return {
    name: "codex",
    kind: "cli-exec",
    describe() {
      const bin = findBinary();
      return {
        worker: "codex",
        kind: "cli-exec",
        available: Boolean(bin),
        binary: bin,
        note: bin
          ? "Uses `codex exec` in background jobs."
          : "Not installed in PATH yet. Install Codex CLI or set CODEX_BIN to activate.",
      };
    },
    async status(args = {}) {
      const bin = findBinary();
      const targetId = args.jobId || lastJobId;
      if (!targetId || !jobs.has(targetId)) {
        return {
          worker: "codex",
          available: Boolean(bin),
          binary: bin,
          state: bin ? "idle" : "unavailable",
          lastJob: null,
        };
      }
      const job = jobs.get(targetId);
      return {
        worker: "codex",
        available: Boolean(bin),
        jobId: job.id,
        state: job.state,
        cwd: job.cwd,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        exitCode: job.exitCode,
        stdoutTail: job.stdout.slice(-4000),
        stderrTail: job.stderr.slice(-2000),
      };
    },
    async send(args = {}) {
      const bin = findBinary();
      if (!bin) {
        return { worker: "codex", ok: false, reason: "codex_not_installed" };
      }
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        return { worker: "codex", ok: false, reason: "empty_prompt" };
      }
      const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : process.cwd();
      if (args.dryRun) {
        return { worker: "codex", ok: true, dryRun: true, binary: bin, cwd };
      }

      const jobId = `codex_${seq++}`;
      const job = {
        id: jobId,
        state: "running",
        cwd,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        stdout: "",
        stderr: "",
      };
      jobs.set(jobId, job);
      lastJobId = jobId;

      const child = spawn(bin, ["exec", prompt], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
      });
      child.stdout.on("data", (buf) => {
        job.stdout = appendTail(job.stdout, buf.toString("utf8"));
      });
      child.stderr.on("data", (buf) => {
        job.stderr = appendTail(job.stderr, buf.toString("utf8"));
      });
      child.on("error", (err) => {
        job.state = "error";
        job.finishedAt = new Date().toISOString();
        job.stderr = appendTail(job.stderr, String(err));
      });
      child.on("close", (code) => {
        job.exitCode = code;
        job.state = code === 0 ? "idle" : "error";
        job.finishedAt = new Date().toISOString();
      });

      return {
        worker: "codex",
        ok: true,
        sent: true,
        jobId,
        state: "running",
        cwd,
        sentLength: prompt.length,
      };
    },
    close() {},
  };
}
