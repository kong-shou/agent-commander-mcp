// adapters/git-guard.mjs
// Commander Git Guard —— 工作区 git 破坏性操作护栏（零外部依赖，仅 node: 内置模块）。
//
// 设计：
//   - analyzeGitArgs：静态解析 git 子命令参数，拦截 restore / reset --hard|--merge|--keep /
//     clean -f / checkout -- | -f | 工作区路径 等会丢弃未提交改动的命令；纯函数，可单测。
//   - resolveRealGit：在 PATH 中定位真实 git，排除 Commander 自己的 guard bin 目录与自身目录，
//     避免 wrapper 递归调用自己。
//   - shouldEnableGitGuard：环境变量 > 配置显式值 > board 状态（受保护文件 / 运行中任务）。
//   - createGitWrapper：在系统临时目录生成自包含 shim（guard-shim.mjs）以及 git.cmd（Windows）
//     或 git（POSIX）入口脚本；shim 动态 import 本模块并用同一套规则判定。
//   - buildGuardedEnv：给子进程构造带 guard bin 前置 PATH 的环境（幂等、不修改入参）。
//   - spawnGuardedGit：调试/测试用辅助，Windows 走 cmd.exe /d /s /c，POSIX 直接 spawnSync。
//
// 注意：本文件在 adapters/ 与 plugin/lib/ 各有一份，两份内容必须完全一致。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 1. analyzeGitArgs —— 纯函数参数分析
// ---------------------------------------------------------------------------

// git 全局选项中「后面跟一个值」的那些；-C / -c 还允许 -Cvalue / -cname=value 贴写。
const GLOBAL_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
  "--attr-source",
]);

function isPathLikeValue(value, opts, existsSync) {
  if (value === "." || value === "..") return true;
  if (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  ) {
    return true;
  }
  if (value.startsWith(":/")) return true;
  // 通配符 pathspec（如 src/*.js）即使不走 shell 展开也会被 git 当路径处理。
  if (/[*?\[\]]/.test(value)) return true;
  // 带扩展名的文件名/相对文件路径（如 deleted.js、src/old.ts）——即使文件已被删除、
  // 或当前 cwd 下不存在，也可能是会被 checkout 覆盖的 pathspec。
  if (value.includes("\\")) return true;
  if (/^[^/\\:*?]+(?:\/[^/\\:*?]+)*\.[A-Za-z0-9]{1,8}$/.test(value)) return true;
  const cwd = opts.cwd || process.cwd();
  try {
    if (existsSync(path.resolve(cwd, value))) return true;
  } catch {
    // 非法路径字符等：不视为存在
  }
  return false;
}

function analyzeCheckout(rest, opts, existsSync) {
  let i = 0;
  let positional = 0;
  while (i < rest.length) {
    const tok = rest[i];
    if (tok === "--") {
      return {
        blocked: true,
        reason: "checkout 使用 -- 路径分隔符会把工作区文件回退到索引/提交版本",
        matched: "--",
      };
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      if (name === "--force") {
        return { blocked: true, reason: "checkout --force 会丢弃工作区未提交改动", matched: tok };
      }
      if (
        eq < 0 &&
        (name === "--orphan" || name === "--conflict" || name === "--pathspec-from-file")
      ) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j];
        if (ch === "f") {
          return { blocked: true, reason: "checkout -f 会丢弃工作区未提交改动", matched: tok };
        }
        if (ch === "b" || ch === "B") {
          // -b/-B 的目标分支名是「值」，不是位置参数；贴在簇尾部则吞掉下一个 token。
          if (j === tok.length - 1) i += 1;
          break;
        }
      }
      i += 1;
      continue;
    }
    // 位置参数：看起来像工作区路径（./、../、:/、或 cwd 下真实存在）→ 拦截。
    positional += 1;
    if (positional >= 2) {
      return {
        blocked: true,
        reason: "checkout 带多个位置参数（提交/分支 + 路径）会覆盖工作区文件",
        matched: tok,
      };
    }
    if (isPathLikeValue(tok, opts, existsSync)) {
      return {
        blocked: true,
        reason: "checkout 目标看起来是工作区路径，会覆盖本地文件",
        matched: tok,
      };
    }
    i += 1;
  }
  return { blocked: false };
}

function analyzeReset(rest) {
  for (const tok of rest) {
    if (tok === "--") break; // `--` 之后是 pathspec，不是选项
    if (tok === "--hard" || tok === "--merge" || tok === "--keep") {
      return {
        blocked: true,
        reason: `reset ${tok} 会丢弃未提交的工作区/暂存区改动`,
        matched: tok,
      };
    }
  }
  return { blocked: false };
}

function analyzeClean(rest) {
  let i = 0;
  while (i < rest.length) {
    const tok = rest[i];
    if (tok === "--") break; // `--` 之后仅 pathspec
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      if (name === "--force") {
        return { blocked: true, reason: "clean --force 会删除未跟踪文件", matched: tok };
      }
      if (eq < 0 && name === "--exclude") {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j];
        if (ch === "f") {
          // 即使同时带 -n/--dry-run 也拦截（只要出现 force 标志就拒绝）。
          return { blocked: true, reason: "clean -f 会删除未跟踪文件（即使带 -n 也拒绝）", matched: tok };
        }
        if (ch === "e") {
          // -e 后面是排除模式；贴在簇里则吞掉剩余字符，否则吞掉下一个 token。
          if (j === tok.length - 1) i += 1;
          break;
        }
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return { blocked: false };
}

/**
 * 分析 git 子命令参数（不含 "git" 本身）。
 * @param {string[]} args
 * @param {{cwd?: string, platform?: string, existsSync?: (p: string) => boolean}} opts
 * @returns {{blocked: boolean, subcommand?: string, reason?: string, matched?: string}}
 */
export function analyzeGitArgs(args, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const existsSync = typeof options.existsSync === "function" ? options.existsSync : fs.existsSync;
  const argv = (Array.isArray(args) ? args : []).map((a) => (a === undefined || a === null ? "" : String(a)));

  // 跳过 git 全局选项，定位真正的子命令。
  let i = 0;
  let subcommand = "";
  let effectiveCwd = options.cwd || process.cwd();
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === "--") {
      // 罕见：`git -- status` 不成立，忽略分隔符继续找
      i += 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      if (tok.startsWith("--")) {
        const eq = tok.indexOf("=");
        if (eq >= 0) {
          if (tok.startsWith("--work-tree=")) {
            try {
              effectiveCwd = path.resolve(effectiveCwd, tok.slice("--work-tree=".length));
            } catch {}
          }
          i += 1; // --git-dir=... 之类自带值
          continue;
        }
        if (GLOBAL_VALUE_OPTS.has(tok)) {
          if (tok === "--work-tree" && argv[i + 1]) {
            try {
              effectiveCwd = path.resolve(effectiveCwd, argv[i + 1]);
            } catch {}
          }
          i += 2; // 值与选项分开写：跳过值
          continue;
        }
        i += 1; // --no-pager / --bare / --paginate / --no-optional-locks ...
        continue;
      }
      // 短选项：-C / -c 可能贴写（-Cdir、-cname=value）
      const head = tok.slice(0, 2);
      if (head === "-C" || head === "-c") {
        if (tok.length === 2) {
          if (head === "-C" && argv[i + 1]) {
            try {
              effectiveCwd = path.resolve(effectiveCwd, argv[i + 1]);
            } catch {}
          }
          i += 2;
        } else {
          if (head === "-C") {
            try {
              effectiveCwd = path.resolve(effectiveCwd, tok.slice(2));
            } catch {}
          }
          i += 1;
        }
        continue;
      }
      i += 1;
      continue;
    }
    subcommand = tok;
    break;
  }

  if (!subcommand) return { blocked: false };

  const rest = argv.slice(i + 1);

  if (subcommand === "restore") {
    return {
      blocked: true,
      subcommand,
      reason: "git restore 会丢弃工作区或暂存区的未提交改动",
      matched: "restore",
    };
  }

  if (subcommand === "reset") {
    const r = analyzeReset(rest);
    if (r.blocked) return { blocked: true, subcommand, reason: r.reason, matched: r.matched };
    return { blocked: false, subcommand };
  }

  if (subcommand === "clean") {
    const r = analyzeClean(rest);
    if (r.blocked) return { blocked: true, subcommand, reason: r.reason, matched: r.matched };
    return { blocked: false, subcommand };
  }

  if (subcommand === "checkout") {
    const r = analyzeCheckout(rest, { ...options, cwd: effectiveCwd }, existsSync);
    if (r.blocked) return { blocked: true, subcommand, reason: r.reason, matched: r.matched };
    return { blocked: false, subcommand };
  }

  return { blocked: false, subcommand };
}

// ---------------------------------------------------------------------------
// 2. resolveRealGit —— 在 PATH 中寻找真实 git（排除 guard 目录）
// ---------------------------------------------------------------------------

function findPathKey(env) {
  for (const key of Object.keys(env || {})) {
    if (/^path$/i.test(key)) return key;
  }
  return null;
}

function normalizeDirForCompare(dir, platform, pathImpl) {
  let s = String(dir === undefined || dir === null ? "" : dir).trim().replace(/^"+|"+$/g, "");
  if (!s) return "";
  try {
    s = pathImpl.resolve(s);
  } catch {
    s = s;
  }
  const stripped = s.replace(/[\\/]+$/, "");
  if (stripped) s = stripped;
  return platform === "win32" ? s.toLowerCase() : s;
}

/**
 * 在 PATH 中定位真实 git。排除 opts.excludeDirs、opts.selfDir 与本模块所在目录；
 * 若候选 realpath 落在被排除目录内也跳过（防止 symlink/包装器回指）。
 * @param {{platform?: string, env?: object, pathImpl?: object, excludeDirs?: string[], selfDir?: string,
 *          existsSync?: Function, statSync?: Function, realpathSync?: Function}} opts
 * @returns {string|null}
 */
export function resolveRealGit(opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  // 默认按目标平台选 path 实现：真机 win32/linux 与 host path 一致；跨平台单测也能工作。
  const pathImpl = options.pathImpl || (platform === "win32" ? path.win32 : path.posix);
  const existsSync = typeof options.existsSync === "function" ? options.existsSync : fs.existsSync;
  const statSync = typeof options.statSync === "function" ? options.statSync : fs.statSync;
  const realpathFn =
    typeof options.realpathSync === "function"
      ? options.realpathSync
      : (p) => {
          try {
            return fs.realpathSync(p);
          } catch {
            return p;
          }
        };

  const rawExclude = [];
  rawExclude.push(MODULE_DIR);
  if (options.selfDir) rawExclude.push(options.selfDir);
  if (Array.isArray(options.excludeDirs)) {
    for (const d of options.excludeDirs) if (d) rawExclude.push(d);
  }
  const excluded = new Set();
  for (const d of rawExclude) {
    const norm = normalizeDirForCompare(d, platform, pathImpl);
    if (norm) excluded.add(norm);
  }

  const pathKey = findPathKey(env);
  const pathValue = pathKey && typeof env[pathKey] === "string" ? env[pathKey] : "";
  if (!pathValue) return null;
  const delimiter = pathImpl.delimiter || (platform === "win32" ? ";" : ":");

  const isUsableFile = (p) => {
    try {
      if (!existsSync(p)) return false;
      const st = statSync(p);
      if (st && typeof st.isDirectory === "function" && st.isDirectory()) return false;
      return true;
    } catch {
      return false;
    }
  };

  const names = platform === "win32" ? ["git.exe", "git.cmd", "git.bat"] : ["git"];

  for (const rawEntry of String(pathValue).split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"+|"+$/g, "");
    if (!entry) continue; // 空 PATH 段（通常指 cwd）不参与搜索
    const dirNorm = normalizeDirForCompare(entry, platform, pathImpl);
    if (!dirNorm || excluded.has(dirNorm)) continue;

    for (const name of names) {
      const full = pathImpl.join(entry, name);
      if (!isUsableFile(full)) continue;
      // 过滤 realpath 落在被排除目录（guard bin / 本模块目录）里的候选。
      let rp = full;
      try {
        rp = realpathFn(full) || full;
      } catch {
        rp = full;
      }
      const rpDirNorm = normalizeDirForCompare(pathImpl.dirname(rp), platform, pathImpl);
      if (rpDirNorm && excluded.has(rpDirNorm)) continue;
      return full;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3. shouldEnableGitGuard —— 开关判定
// ---------------------------------------------------------------------------

const ENV_FALSY = new Set(["0", "false", "off", "no"]);
const ENV_TRUTHY = new Set(["1", "true", "on", "yes"]);

/**
 * 环境变量 COMMANDER_GIT_GUARD（0/false/off/no 关；1/true/on/yes 开）> 配置显式值 > board 状态。
 * @param {{config?: object, board?: object|null, env?: object}} opts
 * @returns {boolean}
 */
export function shouldEnableGitGuard({ config, board, env } = {}) {
  const envObj = env && typeof env === "object" ? env : process.env;
  const rawEnv = envObj.COMMANDER_GIT_GUARD;
  if (typeof rawEnv === "string" && rawEnv.trim()) {
    const lower = rawEnv.trim().toLowerCase();
    if (ENV_TRUTHY.has(lower)) return true;
    if (ENV_FALSY.has(lower)) return false;
  }

  const cfgBoard = config && typeof config === "object" && config.board && typeof config.board === "object"
    ? config.board
    : null;
  const cfgFlag = config && typeof config === "object" ? config.gitGuard : undefined;
  const boardFlag = cfgBoard ? cfgBoard.gitGuard : undefined;

  if (boardFlag === false || cfgFlag === false) return false;
  if (boardFlag === true || cfgFlag === true) return true;

  if (!board || typeof board !== "object") return false;
  const protectedFiles = Array.isArray(board.protectedFiles) ? board.protectedFiles : [];
  if (protectedFiles.length > 0) return true;
  const tasks = Array.isArray(board.tasks) ? board.tasks : [];
  if (tasks.some((t) => t && typeof t === "object" && t.status === "running")) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 4. createGitWrapper —— 生成 shim + git.cmd / git 入口脚本
// ---------------------------------------------------------------------------

function buildShimSource(guardUrl, realGit) {
  // 生成的自包含 shim：只依赖 node: 内置模块 + 本模块的绝对 file URL。
  // 注意：这里用行数组拼接，避免生成脚本里出现难以排查的嵌套模板。
  return [
    "// Generated by Commander Git Guard. Self-contained shim; do not edit by hand.",
    'import { spawnSync } from "node:child_process";',
    'import { pathToFileURL } from "node:url";',
    "",
    `const GUARD_URL = ${JSON.stringify(guardUrl)};`,
    `const REAL_GIT = ${JSON.stringify(realGit)};`,
    "",
    "void pathToFileURL;",
    "const args = process.argv.slice(2);",
    "let verdict;",
    "try {",
    "  const guard = await import(GUARD_URL);",
    "  verdict = guard.analyzeGitArgs(args, { cwd: process.cwd(), platform: process.platform });",
    "} catch (err) {",
    "  const msg = err && err.message ? err.message : String(err);",
    '  process.stderr.write("[Commander Git Guard] failed to load guard module: " + msg + "\\n");',
    "  process.exit(127);",
    "}",
    "if (verdict && verdict.blocked) {",
    '  const sub = verdict.subcommand || "(unknown)";',
    '  const reason = verdict.reason || "blocked";',
    "  process.stderr.write(",
    '    "[Commander Git Guard] BLOCKED git " + sub + ": " + reason +',
    '      "。工作区受保护，请先读取 .commander/board.md；严禁 git checkout -- / restore / reset --hard / clean -f。\\n"',
    "  );",
    "  process.exit(126);",
    "}",
    'const res = spawnSync(REAL_GIT, args, { stdio: "inherit", cwd: process.cwd(), env: process.env, shell: false });',
    "if (res.error) {",
    "  const msg = res.error.message ? res.error.message : String(res.error);",
    '  process.stderr.write("[Commander Git Guard] failed to launch real git: " + msg + "\\n");',
    "  process.exit(127);",
    "}",
    "process.exit(res.status === null ? 1 : res.status);",
    "",
  ].join("\n");
}

/**
 * 在临时目录生成 git guard wrapper。
 * @param {{realGit: string, repoRoot?: string, platform?: string, nodePath?: string, tmpRoot?: string}} opts
 * @returns {{binDir: string, gitCmdPath: string, shimPath: string, realGit: string}}
 */
export function createGitWrapper({ realGit, repoRoot = "", platform = process.platform, nodePath = process.execPath, tmpRoot } = {}) {
  if (typeof realGit !== "string" || !realGit) {
    throw new Error("createGitWrapper: realGit is required");
  }
  const rootTmp = tmpRoot || os.tmpdir();
  const hash = createHash("sha1").update(`${realGit}${platform}${repoRoot}`).digest("hex").slice(0, 12);
  const binDir = path.join(rootTmp, "commander-git-guard", hash);
  fs.mkdirSync(binDir, { recursive: true });

  const shimPath = path.join(binDir, "guard-shim.mjs");
  const guardUrl = import.meta.url;
  fs.writeFileSync(shimPath, buildShimSource(guardUrl, realGit), "utf8");

  let gitCmdPath;
  if (platform === "win32") {
    gitCmdPath = path.join(binDir, "git.cmd");
    const cmdText = `@echo off\r\nsetlocal\r\n"${nodePath}" "${shimPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`;
    fs.writeFileSync(gitCmdPath, cmdText, "utf8");
  } else {
    gitCmdPath = path.join(binDir, "git");
    const shText = `#!/bin/sh\nexec "${nodePath}" "${shimPath}" "$@"\n`;
    fs.writeFileSync(gitCmdPath, shText, "utf8");
    try {
      fs.chmodSync(gitCmdPath, 0o755);
    } catch {
      // 某些文件系统不支持 chmod；忽略
    }
  }

  return { binDir, gitCmdPath, shimPath, realGit };
}

// ---------------------------------------------------------------------------
// 5. buildGuardedEnv —— 给子进程准备带 guard 的环境
// ---------------------------------------------------------------------------

/**
 * 从 startDir 向上查找含 .git（目录或文件）的仓库根。
 * @param {string} startDir
 * @param {{existsSync?: Function}=} opts
 * @returns {string|null}
 */
export function findRepoRootForGuard(startDir, opts = {}) {
  const existsSync = opts && typeof opts.existsSync === "function" ? opts.existsSync : fs.existsSync;
  if (!startDir) return null;
  let dir;
  try {
    dir = path.resolve(String(startDir));
  } catch {
    return null;
  }
  for (;;) {
    try {
      if (existsSync(path.join(dir, ".git"))) return dir;
    } catch {
      // ignore
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readBoardJson(repoRoot) {
  if (!repoRoot) return null;
  try {
    const file = path.join(repoRoot, ".commander", "board.json");
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeDirLoose(p, platform, pathImpl) {
  let s = String(p || "").trim().replace(/^"+|"+$/g, "");
  if (!s) return "";
  try {
    s = pathImpl.resolve(s);
  } catch {
    // keep as-is
  }
  const stripped = s.replace(/[\\/]+$/, "");
  if (stripped) s = stripped;
  return platform === "win32" ? s.toLowerCase() : s;
}

/**
 * 构造带 guard 的子进程环境（不修改入参 env）。
 * @param {{repoRoot?: string, cwd?: string, env?: object, config?: object, worker?: string,
 *          board?: object|null, tmpRoot?: string, platform?: string, pathImpl?: object,
 *          nodePath?: string}} opts
 * @returns {{env: object, enabled: boolean, reason: string, binDir?: string, realGit?: string, gitCmdPath?: string}}
 */
export function buildGuardedEnv({ repoRoot, cwd, env = process.env, config, worker, board, tmpRoot, platform, pathImpl, nodePath } = {}) {
  const plat = platform || process.platform;
  const pathApi = pathImpl || (plat === "win32" ? path.win32 : path.posix);
  const baseEnv = env && typeof env === "object" ? env : process.env;
  const envCopy = { ...baseEnv };

  // 定位仓库根：优先 repoRoot，其次从 cwd 向上找 .git。
  let root = "";
  if (typeof repoRoot === "string" && repoRoot.trim()) root = repoRoot;
  else root = findRepoRootForGuard(cwd || process.cwd()) || "";

  // 读取 board（调用方没传时才读）。
  let effectiveBoard = board;
  if (effectiveBoard === undefined || effectiveBoard === null) {
    effectiveBoard = readBoardJson(root);
  }

  if (!shouldEnableGitGuard({ config, board: effectiveBoard, env: baseEnv })) {
    let reason = "guard_not_needed";
    const rawEnv = baseEnv.COMMANDER_GIT_GUARD;
    const lower = typeof rawEnv === "string" ? rawEnv.trim().toLowerCase() : "";
    if (lower && ENV_FALSY.has(lower)) reason = "disabled_by_env";
    else if (config && typeof config === "object") {
      const cfgFlag = config.gitGuard;
      const boardFlag = config.board && typeof config.board === "object" ? config.board.gitGuard : undefined;
      if (cfgFlag === false || boardFlag === false) reason = "disabled_by_config";
    }
    if (reason === "guard_not_needed" && !effectiveBoard) reason = "no_board";
    else if (reason === "guard_not_needed") reason = "board_inactive";
    return { env: envCopy, enabled: false, reason };
  }

  // 定位真实 git：排除 PATH 中已有的 commander-git-guard 目录与本模块目录。
  const pathKey = findPathKey(baseEnv);
  const rawPath = pathKey && typeof baseEnv[pathKey] === "string" ? baseEnv[pathKey] : "";
  const delimiter = pathApi.delimiter || (plat === "win32" ? ";" : ":");
  const existingGuardDirs = [];
  if (rawPath) {
    for (const seg of String(rawPath).split(delimiter)) {
      const s = seg.trim().replace(/^"+|"+$/g, "");
      if (s && /commander-git-guard/i.test(s)) existingGuardDirs.push(s);
    }
  }

  const realGit = resolveRealGit({
    env: baseEnv,
    platform: plat,
    pathImpl: pathApi,
    excludeDirs: existingGuardDirs,
    selfDir: MODULE_DIR,
  });
  if (!realGit) {
    return { env: envCopy, enabled: false, reason: "real_git_not_found" };
  }

  const wrapper = createGitWrapper({
    realGit,
    repoRoot: root,
    platform: plat,
    nodePath: nodePath || process.execPath,
    tmpRoot,
  });

  // 把 binDir 前置到 PATH（不重复添加）；Windows 下 PATH 键名可能是 Path。
  const envOut = { ...baseEnv };
  const key = pathKey || "PATH";
  const curPath = typeof envOut[key] === "string" ? envOut[key] : "";
  const segments = curPath ? curPath.split(delimiter) : [];
  const firstSeg = segments.length ? segments[0] : "";
  const alreadyFirst =
    firstSeg !== "" && normalizeDirLoose(firstSeg, plat, pathApi) === normalizeDirLoose(wrapper.binDir, plat, pathApi);
  if (!alreadyFirst) {
    envOut[key] = curPath ? `${wrapper.binDir}${delimiter}${curPath}` : wrapper.binDir;
  }

  return {
    env: envOut,
    enabled: true,
    reason: "enabled",
    binDir: wrapper.binDir,
    realGit: wrapper.realGit,
    gitCmdPath: wrapper.gitCmdPath,
  };
}

// ---------------------------------------------------------------------------
// 6. spawnGuardedGit —— 调试/测试辅助
// ---------------------------------------------------------------------------

function quoteCmdArg(arg) {
  const text = String(arg);
  if (/[\0\r\n]/.test(text)) throw new Error("Unsupported control character in git argument");
  let out = text.replace(/(\\*)"/g, (m, bs) => `${bs}${bs}\\"`);
  out = out.replace(/(\\+)$/, "$1$1");
  return `"${out}"`;
}

/**
 * 调用 guard 入口脚本（git.cmd / git）。Windows 走 cmd.exe /d /s /c；POSIX 直接 spawnSync。
 * @param {string} gitCmdPath
 * @param {string[]} args
 * @param {{cwd?: string, env?: object, platform?: string, encoding?: string, shell?: boolean,
 *          timeout?: number, maxBuffer?: number}} opts
 */
export function spawnGuardedGit(gitCmdPath, args = [], opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const platform = options.platform || process.platform;
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const encoding = options.encoding || "utf8";
  const argv = (Array.isArray(args) ? args : []).map((a) => (a === undefined || a === null ? "" : String(a)));
  const common = { cwd, env, encoding };
  if (options.timeout !== undefined) common.timeout = options.timeout;
  if (options.maxBuffer !== undefined) common.maxBuffer = options.maxBuffer;

  if (platform === "win32") {
    const comSpec = env.ComSpec || env.COMSPEC || env.comspec || "cmd.exe";
    const line = `${quoteCmdArg(gitCmdPath)} ${argv.map(quoteCmdArg).join(" ")}`.trim();
    // 关键：windowsVerbatimArguments + 外层再包一对双引号。cmd /s 会剥掉首尾引号，
    // 内部命令串（含带空格的路径与各参数）原样生效；否则 Node 的默认转义（\"）会被
    // cmd.exe 当成字面反斜杠，导致 "not recognized" 错误。
    return spawnSync(comSpec, ["/d", "/s", "/c", `"${line}"`], { ...common, windowsVerbatimArguments: true });
  }
  return spawnSync(gitCmdPath, argv, { ...common, shell: options.shell === true });
}
