/**
 * Worker identity + specialty labels for role-based dispatch.
 * Shown by worker_list, sent in completion notices, and mirrored in the
 * always-on Commander rule (plugin/rules/AGENTS.md + global rule).
 * Edit here if duties change; rebuild plugin install afterwards.
 */

export const WORKER_PROFILES = {
  deepseek: {
    label: "DeepSeek 助手 (dsh)",
    short: "dsh",
    role: "B 站视频/深度联动 + DSH 专属插件按需调用",
    duties: [
      "B 站视频处理与深度联动（dsh-bili-whale / dsh-bili-dm 等）",
      "按需调用 DSH 专属插件（Blender 3D、无水印出图等）",
      "不再承担常规后端开发与测试（保留完整调用能力）",
    ],
  },
  "gemini-web": {
    label: "Gemini（网页版）",
    short: "Gemini",
    role: "前端 UI 视觉设计与页面实现 + 复杂架构攻坚 + 代码终审",
    duties: [
      "前端 UI 视觉设计、布局与交互实现",
      "复杂架构攻坚与关键方案落地",
      "代码终审与最终质量把关",
    ],
  },
  doubao: {
    label: "豆包",
    short: "豆包",
    role: "画图/配图/图像处理 + 外部大代码库深度分析与联网调研",
    duties: [
      "画图、配图、图像处理与创意草图",
      "免费深度读取外部大代码库并输出分析清单",
      "联网调研与资料汇总",
    ],
  },
  codex: {
    label: "Codex 助手",
    short: "Codex",
    role: "通用编码 + 重构兜底",
    duties: ["通用功能实现、修 bug、重构", "命令行与工程杂项", "以上专长不匹配或不可用时兜底"],
  },
  opencode: {
    label: "OpenCode CLI",
    short: "OpenCode",
    role: "日常本地开发绝对主力：后端开发、API/CLI/脚本、修 Bug、全量单元测试、跨目录运维安装、代码体检与提交",
    duties: [
      "后端开发与数据层实现、API/CLI/脚本编写",
      "修 Bug 与编写/跑通全量单元测试",
      "跨目录运维安装、代码体检与 git 提交",
      "多跳只读侦察、小改验证与本地代码分析",
    ],
  },
};

export function workerProfile(name) {
  return (
    WORKER_PROFILES[String(name || "").toLowerCase()] || {
      label: String(name || "unknown"),
      short: String(name || "unknown"),
      role: "通用助手",
      duties: [],
    }
  );
}

/** Compact routing table for INSTRUCTIONS / rules. */
export const ROUTING_TABLE = [
  { worker: "opencode", label: "OpenCode CLI", role: "日常本地开发绝对主力：后端开发、API/CLI/脚本、修 Bug、全量单元测试、跨目录运维安装、代码体检与提交" },
  { worker: "gemini-web", label: "Gemini（网页版）", role: "前端 UI 视觉设计与页面实现 + 复杂架构攻坚 + 代码终审" },
  { worker: "doubao", label: "豆包", role: "画图/配图/图像处理 + 外部大代码库深度分析与联网调研" },
  { worker: "deepseek", label: "DeepSeek (dsh)", role: "B 站视频/深度联动（dsh-bili-whale / dsh-bili-dm 等）+ DSH 专属插件按需调用" },
  { worker: "codex", label: "Codex", role: "通用编码、重构、命令行杂项（兜底）" },
];
