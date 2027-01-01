import { spawn, execFileSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

function resolveCommand(cmd, platform = process.platform) {
  try {
    const out = execFileSync(platform === "win32" ? "where.exe" : "which", [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const list = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (platform === "win32") {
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

// The prompt is always fed through stdin ("codex exec -"); argv only ever carries
// this fixed template. On Windows, npm installs codex as a .cmd/.bat shim, which
// must be launched through cmd.exe because CreateProcess cannot execute it
// directly. The /d /s /c command line only contains the resolved executable path
// (quoted) and the fixed "exec -" arguments, and is passed verbatim without a
// shell:true wrapper, so prompt bytes never reach cmd.exe's parser.
function buildSpawnSpec(bin, cwd, platform, env) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `""${bin}" exec -"`],
      options: {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsVerbatimArguments: true,
      },
    };
  }
  return {
    command: bin,
    args: ["exec", "-"],
    options: {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    },
  };
}

export function createCodexAdapter(deps = {}) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const spawnImpl = deps.spawn || spawn;
  const resolveFn = deps.resolveCommand || resolveCommand;
  const findBinary =
    typeof deps.findBinary === "function"
      ? () => deps.findBinary()
      : () => env.CODEX_BIN || resolveFn("codex", platform);

  const jobs = new Map();
  let lastJobId = null;
  let seq = 1;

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

      const sendEnv = args.env && typeof args.env === "object" ? args.env : env;
      const spec = buildSpawnSpec(bin, cwd, platform, sendEnv);
      spec.options.env = sendEnv;
      const child = spawnImpl(spec.command, spec.args, spec.options);

      // Decode stdout/stderr across chunk boundaries: a UTF-8 multi-byte
      // sequence (Chinese, emoji) may be split between two 'data' events, so a
      // per-chunk buf.toString("utf8") would permanently inject U+FFFD.
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdoutFlushed = false;
      let stderrFlushed = false;
      const flushStdout = () => {
        if (stdoutFlushed) return;
        stdoutFlushed = true;
        const rest = stdoutDecoder.end();
        if (rest) job.stdout = appendTail(job.stdout, rest);
      };
      const flushStderr = () => {
        if (stderrFlushed) return;
        stderrFlushed = true;
        const rest = stderrDecoder.end();
        if (rest) job.stderr = appendTail(job.stderr, rest);
      };
      const flushDecoders = () => {
        flushStdout();
        flushStderr();
      };

      if (child.stdout && typeof child.stdout.on === "function") {
        child.stdout.on("data", (buf) => {
          if (stdoutFlushed) return;
          const text = stdoutDecoder.write(buf);
          if (text) job.stdout = appendTail(job.stdout, text);
        });
        child.stdout.on("end", flushStdout);
        child.stdout.on("close", flushStdout);
      }
      if (child.stderr && typeof child.stderr.on === "function") {
        child.stderr.on("data", (buf) => {
          if (stderrFlushed) return;
          const text = stderrDecoder.write(buf);
          if (text) job.stderr = appendTail(job.stderr, text);
        });
        child.stderr.on("end", flushStderr);
        child.stderr.on("close", flushStderr);
      }

      child.on("error", (err) => {
        // Flush any complete/partial trailing bytes exactly once.
        flushDecoders();
        job.state = "error";
        job.finishedAt = new Date().toISOString();
        job.stderr = appendTail(job.stderr, String(err));
      });
      child.on("close", (code) => {
        // 'close' may follow 'error' or stream 'end'; flushDecoders is idempotent.
        flushDecoders();
        job.exitCode = code;
        job.state = code === 0 ? "idle" : "error";
        job.finishedAt = new Date().toISOString();
      });

      // Prompt goes to stdin only. A closed child (EPIPE / destroyed stdin) may
      // emit 'error' asynchronously or throw synchronously: swallow both so a
      // dead child never crashes the server; 'error'/'close' drive the state.
      if (child.stdin) {
        if (typeof child.stdin.on === "function") {
          child.stdin.on("error", () => {});
        }
        try {
          if (typeof child.stdin.write === "function") child.stdin.write(prompt, "utf8");
          if (typeof child.stdin.end === "function") child.stdin.end();
        } catch {
          // EPIPE / ERR_STREAM_DESTROYED: ignore, child events update job state.
        }
      }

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
