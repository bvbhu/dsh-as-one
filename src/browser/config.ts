/**
 * browser_task 配置（2026-12-31 并入 as-one 原生 TS 行）。
 *
 * 配置唯一真源 = as-one `setting` 表（面板设置页读写），**不引 schemastery、
 * 不写 profile 文件**。本文件把扁平 setting 键归一为运行期嵌套配置，默认值与
 * 范围搬自源插件 `src/config.mjs` / `src/browser/config.js`。
 *
 * 决策模型是兼容供应商 provider（protocol=`systemone`），其 Key 走 as-one
 * provider 凭据/vault（见 credentials.ts），**不读 DSH 凭据中心**；
 * `browser.decision.keyRef` 仅为兼容保留字段（hidden，不参与 P1 取钥）。
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DECISION_PRESETS = {
  sensenova: {
    endpoint: "https://token.sensenova.cn/sensenova-decision/v1/systemone",
    model: "sensenova-decision",
    provider: "sensenova-decision",
  },
  typesafe: {
    endpoint: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    provider: "typesafe-decision",
  },
  aliyun: {
    endpoint: "",
    model: "decision-model",
    provider: "aliyun-decision",
  },
  custom: {
    endpoint: "",
    model: "",
    provider: "",
  },
} as const;

export type DecisionPreset = keyof typeof DECISION_PRESETS;
export type ObservationMode = "text" | "text+image";
export type ScreenshotMode = "final" | "every" | "none";

/** P1 全部 setting 键（与 panel/constants.ts 的 SETTING_FIELDS 逐字对齐）。 */
export const BROWSER_SETTING_KEYS = {
  // 决策模型（独立一组）
  decisionProvider: "browser.decision.provider",
  decisionPreset: "browser.decision.preset",
  decisionEndpoint: "browser.decision.endpoint",
  decisionModel: "browser.decision.model",
  decisionTimeoutMs: "browser.decision.timeoutMs",
  decisionKeyRef: "browser.decision.keyRef",
  observationMode: "browser.observationMode",
  // 循环
  maxSteps: "browser.maxSteps",
  maxDurationMs: "browser.maxDurationMs",
  observationChars: "browser.observationChars",
  finalChars: "browser.finalChars",
  maxTargets: "browser.maxTargets",
  maxValues: "browser.maxValues",
  doneThreshold: "browser.doneThreshold",
  minConfidence: "browser.minConfidence",
  allowRiskyActions: "browser.allowRiskyActions",
  // 证据与会话
  pageTree: "browser.pageTree",
  screenshots: "browser.screenshots",
  keepOpen: "browser.keepOpen",
  // bsk
  bskPath: "browser.bsk.path",
  bskManageDaemon: "browser.bsk.manageDaemon",
  bskDaemonReadyTimeoutMs: "browser.bsk.daemonReadyTimeoutMs",
  bskRpcTimeoutMs: "browser.bsk.rpcTimeoutMs",
  bskSessionStartTimeoutMs: "browser.bsk.sessionStartTimeoutMs",
} as const;

export interface BrowserDecisionConfig {
  provider: string;
  preset: DecisionPreset;
  /** setting 里显式填的端点；空 = 回落 provider.base_url 再回落 presetEndpoint。 */
  endpoint: string;
  /** preset 默认端点（只读派生，不是 setting 键）。 */
  presetEndpoint: string;
  model: string;
  timeoutMs: number;
  /** 兼容保留字段，P1 不用于取钥（决策 Key 来自 as-one provider 凭据）。 */
  keyRef: string;
  observationMode: ObservationMode;
}

export interface BrowserBskConfig {
  path: string;
  manageDaemon: boolean;
  daemonReadyTimeoutMs: number;
  rpcTimeoutMs: number;
  sessionStartTimeoutMs: number;
}

export interface BrowserConfig {
  decision: BrowserDecisionConfig;
  maxSteps: number;
  maxDurationMs: number;
  observationChars: number;
  finalChars: number;
  maxTargets: number;
  maxValues: number;
  doneThreshold: number;
  minConfidence: number;
  allowRiskyActions: boolean;
  pageTree: boolean;
  screenshots: ScreenshotMode;
  keepOpen: boolean;
  bsk: BrowserBskConfig;
  /** BrowserSkill 浏览器实例 id；P1 留空走默认。 */
  browser: string;
  bskHome: string;
}

export const DEFAULT_CONFIG: BrowserConfig = {
  decision: {
    provider: DECISION_PRESETS.sensenova.provider,
    preset: "sensenova",
    endpoint: DECISION_PRESETS.sensenova.endpoint,
    presetEndpoint: DECISION_PRESETS.sensenova.endpoint,
    model: DECISION_PRESETS.sensenova.model,
    timeoutMs: 20000,
    keyRef: "",
    observationMode: "text",
  },
  maxSteps: 12,
  maxDurationMs: 180000,
  observationChars: 6000,
  finalChars: 6000,
  maxTargets: 30,
  maxValues: 12,
  doneThreshold: 0.6,
  minConfidence: 0.35,
  allowRiskyActions: false,
  pageTree: true,
  screenshots: "final",
  keepOpen: false,
  bsk: {
    path: "bsk",
    manageDaemon: true,
    daemonReadyTimeoutMs: 15000,
    rpcTimeoutMs: 30000,
    sessionStartTimeoutMs: 70000,
  },
  browser: "",
  bskHome: "",
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  const s = str(value).toLowerCase();
  if (s === "1" || s === "true") return true;
  if (s === "0" || s === "false") return false;
  return fallback;
}

/** 从 `setting` 表读取函数（runtime.getSetting / db.setting.get）造运行期配置。 */
export function readBrowserConfig(getSetting: (key: string) => string | null): BrowserConfig {
  const g = (key: string): string | null => {
    try {
      return getSetting(key);
    } catch {
      return null;
    }
  };
  const K = BROWSER_SETTING_KEYS;
  const presetRaw = str(g(K.decisionPreset), "sensenova");
  const preset: DecisionPreset =
    presetRaw === "sensenova" || presetRaw === "typesafe" || presetRaw === "aliyun" || presetRaw === "custom"
      ? presetRaw
      : "sensenova";
  const presetDefault = DECISION_PRESETS[preset];
  const screenshotsRaw = str(g(K.screenshots), "final");
  const screenshots: ScreenshotMode =
    screenshotsRaw === "final" || screenshotsRaw === "every" || screenshotsRaw === "none" ? screenshotsRaw : "final";
  return {
    decision: {
      provider: str(g(K.decisionProvider), presetDefault.provider),
      preset,
      // 留空 → provider.base_url 再回落 preset 默认端点（见 credentials.ts）。
      endpoint: str(g(K.decisionEndpoint), ""),
      presetEndpoint: presetDefault.endpoint,
      model: str(g(K.decisionModel), presetDefault.model),
      timeoutMs: clampInt(g(K.decisionTimeoutMs), DEFAULT_CONFIG.decision.timeoutMs, 1000, 120000),
      keyRef: str(g(K.decisionKeyRef), ""),
      observationMode: str(g(K.observationMode), "text") === "text+image" ? "text+image" : "text",
    },
    maxSteps: clampInt(g(K.maxSteps), DEFAULT_CONFIG.maxSteps, 1, 30),
    maxDurationMs: clampInt(g(K.maxDurationMs), DEFAULT_CONFIG.maxDurationMs, 5000, 900000),
    observationChars: clampInt(g(K.observationChars), DEFAULT_CONFIG.observationChars, 1000, 60000),
    finalChars: clampInt(g(K.finalChars), DEFAULT_CONFIG.finalChars, 500, 30000),
    maxTargets: clampInt(g(K.maxTargets), DEFAULT_CONFIG.maxTargets, 1, 200),
    maxValues: clampInt(g(K.maxValues), DEFAULT_CONFIG.maxValues, 1, 50),
    doneThreshold: clampFloat(g(K.doneThreshold), DEFAULT_CONFIG.doneThreshold, 0, 1),
    minConfidence: clampFloat(g(K.minConfidence), DEFAULT_CONFIG.minConfidence, 0, 1),
    allowRiskyActions: bool(g(K.allowRiskyActions), DEFAULT_CONFIG.allowRiskyActions),
    pageTree: bool(g(K.pageTree), DEFAULT_CONFIG.pageTree),
    screenshots,
    keepOpen: bool(g(K.keepOpen), DEFAULT_CONFIG.keepOpen),
    bsk: {
      path: str(g(K.bskPath), DEFAULT_CONFIG.bsk.path) || DEFAULT_CONFIG.bsk.path,
      manageDaemon: bool(g(K.bskManageDaemon), DEFAULT_CONFIG.bsk.manageDaemon),
      daemonReadyTimeoutMs: clampInt(g(K.bskDaemonReadyTimeoutMs), DEFAULT_CONFIG.bsk.daemonReadyTimeoutMs, 1000, 120000),
      rpcTimeoutMs: clampInt(g(K.bskRpcTimeoutMs), DEFAULT_CONFIG.bsk.rpcTimeoutMs, 1000, 180000),
      sessionStartTimeoutMs: clampInt(g(K.bskSessionStartTimeoutMs), DEFAULT_CONFIG.bsk.sessionStartTimeoutMs, 1000, 180000),
    },
    browser: "",
    bskHome: str(g("browser.bsk.home"), ""),
  };
}

/** 旧式嵌套配置对象归一（供单测/内部复用，与 readBrowserConfig 同口径）。 */
export function normalizeBrowserConfig(raw: Record<string, unknown> = {}): BrowserConfig {
  const flat: Record<string, unknown> = {};
  const d = (raw.decision && typeof raw.decision === "object" ? raw.decision : {}) as Record<string, unknown>;
  const b = (raw.bsk && typeof raw.bsk === "object" ? raw.bsk : {}) as Record<string, unknown>;
  flat[BROWSER_SETTING_KEYS.decisionProvider] = d.provider;
  flat[BROWSER_SETTING_KEYS.decisionPreset] = d.preset;
  flat[BROWSER_SETTING_KEYS.decisionEndpoint] = d.endpoint;
  flat[BROWSER_SETTING_KEYS.decisionModel] = d.model;
  flat[BROWSER_SETTING_KEYS.decisionTimeoutMs] = d.timeoutMs;
  flat[BROWSER_SETTING_KEYS.decisionKeyRef] = d.keyRef;
  flat[BROWSER_SETTING_KEYS.observationMode] = raw.observationMode;
  flat[BROWSER_SETTING_KEYS.maxSteps] = raw.maxSteps;
  flat[BROWSER_SETTING_KEYS.maxDurationMs] = raw.maxDurationMs;
  flat[BROWSER_SETTING_KEYS.observationChars] = raw.maxObservationChars ?? raw.observationChars;
  flat[BROWSER_SETTING_KEYS.finalChars] = raw.maxFinalChars ?? raw.finalChars;
  flat[BROWSER_SETTING_KEYS.maxTargets] = raw.maxTargets;
  flat[BROWSER_SETTING_KEYS.maxValues] = raw.maxValues;
  flat[BROWSER_SETTING_KEYS.doneThreshold] = raw.doneThreshold;
  flat[BROWSER_SETTING_KEYS.minConfidence] = raw.minConfidence;
  flat[BROWSER_SETTING_KEYS.allowRiskyActions] = raw.allowRiskyActions;
  flat[BROWSER_SETTING_KEYS.pageTree] = raw.pageTree;
  flat[BROWSER_SETTING_KEYS.screenshots] = raw.screenshots;
  flat[BROWSER_SETTING_KEYS.keepOpen] = raw.keepOpen;
  flat[BROWSER_SETTING_KEYS.bskPath] = b.path ?? raw.bskPath;
  flat[BROWSER_SETTING_KEYS.bskManageDaemon] = b.manageDaemon ?? raw.manageDaemon;
  flat[BROWSER_SETTING_KEYS.bskDaemonReadyTimeoutMs] = b.daemonReadyTimeoutMs ?? raw.daemonReadyTimeoutMs;
  flat[BROWSER_SETTING_KEYS.bskRpcTimeoutMs] = b.rpcTimeoutMs ?? raw.rpcTimeoutMs;
  flat[BROWSER_SETTING_KEYS.bskSessionStartTimeoutMs] = b.sessionStartTimeoutMs ?? raw.sessionStartTimeoutMs;
  return readBrowserConfig((key) => {
    const v = flat[key];
    return v === undefined || v === null ? null : String(v);
  });
}

/** `BSK_HOME` 解析（源 src/browser/config.js）。 */
export function resolveBskHome(config: BrowserConfig, env: NodeJS.ProcessEnv = process.env): string {
  const raw = String(config.bskHome || env.BSK_HOME || "").trim();
  const home = env.USERPROFILE || env.HOME || homedir();
  if (!raw) return join(home, ".bsk");
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return resolve(home, raw.slice(2));
  return resolve(raw);
}
