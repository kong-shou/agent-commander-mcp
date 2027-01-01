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
    role: "写后端代码 + 全量测试",
    duties: ["后端接口、服务与数据层实现", "脚本/自动化", "编写并跑全量测试与回归"],
  },
  "gemini-web": {
    label: "Gemini（网页版）",
    short: "Gemini",
    role: "前端设计与代码审核",
    duties: ["前端页面设计、布局与交互实现", "UI 细节打磨", "代码审核与评审意见"],
  },
  doubao: {
    label: "豆包",
    short: "豆包",
    role: "画图 + 分析代码",
    duties: ["画图、配图、图像处理与创意草图", "阅读代码做逻辑/问题分析", "把分析写成要点清单"],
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
    role: "轻量本地全能 Agent：多跳侦察、小改验证、本地代码分析",
    duties: [
      "多跳只读侦察与代码定位",
      "小改动实现与快速验证",
      "本地代码分析（轻量、低成本任务）",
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
  { worker: "doubao", label: "豆包", role: "画图、配图/图像处理 + 代码分析" },
  { worker: "deepseek", label: "DeepSeek (dsh)", role: "写后端代码 + 全量测试" },
  { worker: "gemini-web", label: "Gemini（网页版）", role: "前端设计与前端实现 + 代码审核" },
  { worker: "codex", label: "Codex", role: "通用编码、重构、命令行杂项（兜底）" },
  {
    worker: "opencode",
    label: "OpenCode CLI",
    role: "轻量本地全能 Agent：多跳侦察、小改验证、本地代码分析",
  },
];
