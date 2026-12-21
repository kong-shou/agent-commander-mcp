import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";

const DEFAULT_DSH_CWD = "D:\\dsh-work\\小鲸鱼2号";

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

export function createDeepSeekAdapter() {
  const jobs = new Map();
  let lastJobId = null;
  let seq = 1;

  function findBinary() {
    if (process.env.DSH_BIN) return process.env.DSH_BIN;
    return resolveCommand("dsh");
  }

  function snapshotJob(job) {
    return {
      jobId: job.id,
      state: job.state,
      cwd: job.cwd,
      promptPreview: job.prompt.slice(0, 120),
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      stdoutTail: job.stdout.slice(-600),
      stderrTail: job.stderr.slice(-400),
    };
  }

  return {
    name: "deepseek",
    kind: "cli-headless",
    describe() {
      const bin = findBinary();
      return {
        worker: "deepseek",
        kind: "cli-headless",
        available: Boolean(bin),
        binary: bin,
        activeJobs: Array.from(jobs.values()).filter((j) => j.state === "running").length,
        note: bin
          ? "Uses native `dsh headless` CLI in background jobs (no UI scraping needed)."
          : "Install DeepSeek Harness CLI (`dsh`) or set DSH_BIN.",
      };
    },
    async status(args = {}) {
      const bin = findBinary();
      const targetId = args.jobId || lastJobId;
      if (!targetId || !jobs.has(targetId)) {
        return {
          worker: "deepseek",
          available: Boolean(bin),
          binary: bin,
          state: "idle",
          jobCount: jobs.size,
          lastJob: null,
        };
      }
      return {
        worker: "deepseek",
        available: Boolean(bin),
        binary: bin,
        ...snapshotJob(jobs.get(targetId)),
      };
    },
    async send(args = {}) {
      const bin = findBinary();
      if (!bin) {
        return { worker: "deepseek", ok: false, reason: "dsh_not_found" };
      }
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        return { worker: "deepseek", ok: false, reason: "empty_prompt" };
      }
      const fallbackCwd = fs.existsSync(DEFAULT_DSH_CWD) ? DEFAULT_DSH_CWD : process.cwd();
      const cwd =
        typeof args.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : process.env.DSH_DEFAULT_CWD || fallbackCwd;
      if (args.dryRun) {
        return {
          worker: "deepseek",
          ok: true,
          dryRun: true,
          binary: bin,
          cwd,
          command: `dsh headless <prompt:${prompt.length} chars>`,
        };
      }

      const jobId = `dsh_${seq++}`;
      const job = {
        id: jobId,
        state: "running",
        cwd,
        prompt,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        stdout: "",
        stderr: "",
      };
      jobs.set(jobId, job);
      lastJobId = jobId;

      const isPs1 = process.platform === "win32" && /\.ps1$/i.test(bin);
      const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
      const child = isPs1
        ? spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bin, "headless", prompt], {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : isCmd
        ? spawn("cmd.exe", ["/c", bin, "headless", prompt], {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn(bin, ["headless", prompt], {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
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
        worker: "deepseek",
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
