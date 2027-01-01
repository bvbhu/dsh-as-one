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
/**
 * 决策调用策略（2027-01-01 用户定案：决策模型不作为聚合模型，设置页单独指定「调用策略」）：
 * - ordered：按 provider 的模型 ID 顺序（主备 failover，默认）；
 * - round-robin：每次 ask 把起始模型轮换一位；
 * - random：每次 ask 随机打乱来源顺序。
 */
export const DECISION_STRATEGIES = ["ordered", "round-robin", "random"] as const;
export type DecisionStrategy = (typeof DECISION_STRATEGIES)[number];
export type ObservationMode = "text" | "text+image";
export type ScreenshotMode = "final" | "every" | "none";

/** P1 全部 setting 键（与 panel/constants.ts 的 SETTING_FIELDS 逐字对齐）。 */
export const BROWSER_SETTING_KEYS = {
  // 决策模型（独立一组）
  decisionProvider: "browser.decision.provider",
  decisionPreset: "browser.decision.preset",
  decisionEndpoint: "browser.decision.endpoint",
  decisionModel: "browser.decision.model",
  decisionStrategy: "browser.decision.strategy",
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
  // 2027-01-01 P1 优化：本地后置条件轮询超时 / 每任务决策调用预算（0=不限）
  checkTimeoutMs: "browser.checkTimeoutMs",
  maxDecisionCalls: "browser.maxDecisionCalls",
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
  // P2 搜索池 / web 接管
  engines: "browser.engines",
  fallbackOrder: "browser.fallbackOrder",
  blockedDomains: "browser.blockedDomains",
  searchBudgetMs: "browser.searchBudgetMs",
  engineTimeoutMs: "browser.engineTimeoutMs",
  takeoverSearch: "browser.takeoverSearch",
  takeoverFetch: "browser.takeoverFetch",
  deepseekEnabled: "browser.deepseek.enabled",
  deepseekMaxPerCall: "browser.deepseek.maxPerCall",
  deepseekDecideByModel: "browser.deepseek.decideByModel",
  // P3 抓取 / 浏览器回退 / 图搜
  browserRoutingEnabled: "browser.browserRouting.enabled",
  browserRoutingReuseOpenTab: "browser.browserRouting.reuseOpenTab",
  browserRoutingFallbackOnHttpFailure: "browser.browserRouting.fallbackOnHttpFailure",
  browserRoutingMinChars: "browser.browserRouting.minChars",
  browserRoutingWaitMs: "browser.browserRouting.browserWaitMs",
  maxCharsPerPage: "browser.maxCharsPerPage",
  imageEngines: "browser.imageEngines",
  imageMaxResults: "browser.imageMaxResults",
  imageTimeoutMs: "browser.imageTimeoutMs",
  imageMinConfidence: "browser.imageMinConfidence",
  imageCrop: "browser.imageCrop",
  ffmpegPath: "browser.ffmpegPath",
  proxyUrl: "browser.proxyUrl",
  cacheEnabled: "browser.cacheEnabled",
  cacheTtlHours: "browser.cacheTtlHours",
  cacheMaxEntries: "browser.cacheMaxEntries",
  root: "browser.root",
} as const;

export interface BrowserDecisionConfig {
  provider: string;
  preset: DecisionPreset;
  /** setting 里显式填的端点；空 = 回落 provider.base_url 再回落 presetEndpoint。 */
  endpoint: string;
  /** preset 默认端点（只读派生，不是 setting 键）。 */
  presetEndpoint: string;
  /** 兼容回落的单模型（hidden setting；provider 没有任何模型行时使用）。 */
  model: string;
  /**
   * 决策调用策略（2027-01-01 用户定案；设置键 `browser.decision.strategy`，非法值归一为 ordered）。
   * 模型 ID 由兼容供应商页的 System One provider（real_model 行）维护。
   */
  strategy: DecisionStrategy;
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
  // P2 搜索池
  engines: string[];
  fallbackOrder: string[];
  blockedDomains: string[];
  searchBudgetMs: number;
  engineTimeoutMs: number;
  takeoverSearch: boolean;
  takeoverFetch: boolean;
  deepseekSearch: { enabled: boolean; maxPerCall: number; decideByModel: boolean };
  // P3 抓取 / 图搜 / 缓存
  browserRouting: {
    enabled: boolean;
    reuseOpenTab: boolean;
    fallbackOnHttpFailure: boolean;
    minChars: number;
    browserWaitMs: number;
  };
  maxCharsPerPage: number;
  imageEngines: string[];
  imageMaxResults: number;
  imageTimeoutMs: number;
  imageMinConfidence: number;
  imageCrop: "full" | "top";
  ffmpegPath: string;
  proxyUrl: string;
  cacheEnabled: boolean;
  cacheTtlHours: number;
  cacheMaxEntries: number;
  root: string;
  maxSteps: number;
  maxDurationMs: number;
  observationChars: number;
  finalChars: number;
  maxTargets: number;
  maxValues: number;
  doneThreshold: number;
  minConfidence: number;
  allowRiskyActions: boolean;
  /** 每步后置条件（expect）本地轮询超时（毫秒，200–15000，默认 2000）。 */
  checkTimeoutMs: number;
  /** 每任务决策调用上限（含重试/复核调用；0 = 不限制，默认 0）。 */
  maxDecisionCalls: number;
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
    strategy: "ordered",
    timeoutMs: 20000,
    keyRef: "",
    observationMode: "text",
  },
  engines: ["ddg-lite", "bing", "searxng", "anysearch"],
  fallbackOrder: ["anysearch", "bing", "ddg-lite", "searxng"],
  blockedDomains: [],
  searchBudgetMs: 20000,
  engineTimeoutMs: 8000,
  takeoverSearch: true,
  takeoverFetch: true,
  deepseekSearch: { enabled: false, maxPerCall: 1, decideByModel: true },
  browserRouting: { enabled: true, reuseOpenTab: true, fallbackOnHttpFailure: true, minChars: 400, browserWaitMs: 1500 },
  maxCharsPerPage: 200000,
  imageEngines: ["saucenao", "iqdb", "tracemoe"],
  imageMaxResults: 5,
  imageTimeoutMs: 45000,
  imageMinConfidence: 60,
  imageCrop: "full",
  ffmpegPath: "",
  proxyUrl: "",
  cacheEnabled: true,
  cacheTtlHours: 72,
  cacheMaxEntries: 400,
  root: "",
  maxSteps: 12,
  maxDurationMs: 180000,
  observationChars: 6000,
  finalChars: 6000,
  maxTargets: 30,
  maxValues: 12,
  doneThreshold: 0.6,
  minConfidence: 0.35,
  allowRiskyActions: false,
  checkTimeoutMs: 2000,
  maxDecisionCalls: 0,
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

/** 从 setting 的 JSON 数组文本解析字符串列表；非法值回落默认。 */
function strList(value: unknown, fallback: readonly string[], allowed?: readonly string[]): string[] {
  let raw: unknown = value;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return [...fallback];
    try { raw = JSON.parse(text); } catch { raw = text.split(/[\s,;]+/); }
  }
  if (!Array.isArray(raw)) return [...fallback];
  const list = raw.map((v) => String(v || "").trim()).filter((v) => allowed === undefined || allowed.includes(v));
  return [...new Set(list)];
}

export function defaultRoot(): string {
  return process.env.DSH_BROWSER_TASK_ROOT || join(homedir(), ".as-one", "browser-task");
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
  const strategyRaw = str(g(K.decisionStrategy), "ordered");
  const strategy: DecisionStrategy =
    strategyRaw === "round-robin" || strategyRaw === "random" ? strategyRaw : "ordered";
  const { SEARCH_ENGINE_IDS } = engineIds();
  const IMAGE_ENGINE_IDS = ["saucenao", "iqdb", "tracemoe", "ascii2d", "yandex", "lens"] as const;
  return {
    decision: {
      provider: str(g(K.decisionProvider), presetDefault.provider),
      preset,
      // 留空 → provider.base_url 再回落 preset 默认端点（见 credentials.ts）。
      endpoint: str(g(K.decisionEndpoint), ""),
      presetEndpoint: presetDefault.endpoint,
      model: str(g(K.decisionModel), presetDefault.model),
      // 决策调用策略：非法/空 → ordered（2027-01-01 用户定案）。
      strategy,
      timeoutMs: clampInt(g(K.decisionTimeoutMs), DEFAULT_CONFIG.decision.timeoutMs, 1000, 120000),
      keyRef: str(g(K.decisionKeyRef), ""),
      observationMode: str(g(K.observationMode), "text") === "text+image" ? "text+image" : "text",
    },
    engines: strList(g(K.engines), DEFAULT_CONFIG.engines, SEARCH_ENGINE_IDS),
    fallbackOrder: strList(g(K.fallbackOrder), DEFAULT_CONFIG.fallbackOrder, SEARCH_ENGINE_IDS),
    blockedDomains: strList(g(K.blockedDomains), []).map((d) => d.toLowerCase()),
    searchBudgetMs: clampInt(g(K.searchBudgetMs), DEFAULT_CONFIG.searchBudgetMs, 1000, 120000),
    engineTimeoutMs: clampInt(g(K.engineTimeoutMs), DEFAULT_CONFIG.engineTimeoutMs, 1000, 60000),
    takeoverSearch: bool(g(K.takeoverSearch), DEFAULT_CONFIG.takeoverSearch),
    takeoverFetch: bool(g(K.takeoverFetch), DEFAULT_CONFIG.takeoverFetch),
    deepseekSearch: {
      enabled: bool(g(K.deepseekEnabled), false),
      maxPerCall: clampInt(g(K.deepseekMaxPerCall), 1, 0, 5),
      decideByModel: bool(g(K.deepseekDecideByModel), true),
    },
    browserRouting: {
      enabled: bool(g(K.browserRoutingEnabled), true),
      reuseOpenTab: bool(g(K.browserRoutingReuseOpenTab), true),
      fallbackOnHttpFailure: bool(g(K.browserRoutingFallbackOnHttpFailure), true),
      minChars: clampInt(g(K.browserRoutingMinChars), 400, 50, 100000),
      browserWaitMs: clampInt(g(K.browserRoutingWaitMs), 1500, 0, 30000),
    },
    maxCharsPerPage: clampInt(g(K.maxCharsPerPage), DEFAULT_CONFIG.maxCharsPerPage, 500, 1000000),
    imageEngines: strList(g(K.imageEngines), DEFAULT_CONFIG.imageEngines, IMAGE_ENGINE_IDS),
    imageMaxResults: clampInt(g(K.imageMaxResults), DEFAULT_CONFIG.imageMaxResults, 1, 20),
    imageTimeoutMs: clampInt(g(K.imageTimeoutMs), DEFAULT_CONFIG.imageTimeoutMs, 3000, 180000),
    imageMinConfidence: clampInt(g(K.imageMinConfidence), DEFAULT_CONFIG.imageMinConfidence, 0, 100),
    imageCrop: str(g(K.imageCrop), "full") === "top" ? "top" : "full",
    ffmpegPath: str(g(K.ffmpegPath), ""),
    proxyUrl: str(g(K.proxyUrl), ""),
    cacheEnabled: bool(g(K.cacheEnabled), true),
    cacheTtlHours: clampInt(g(K.cacheTtlHours), DEFAULT_CONFIG.cacheTtlHours, 0, 24 * 365),
    cacheMaxEntries: clampInt(g(K.cacheMaxEntries), DEFAULT_CONFIG.cacheMaxEntries, 10, 5000),
    root: str(g(K.root), "") || defaultRoot(),
    maxSteps: clampInt(g(K.maxSteps), DEFAULT_CONFIG.maxSteps, 1, 30),
    maxDurationMs: clampInt(g(K.maxDurationMs), DEFAULT_CONFIG.maxDurationMs, 5000, 900000),
    observationChars: clampInt(g(K.observationChars), DEFAULT_CONFIG.observationChars, 1000, 60000),
    finalChars: clampInt(g(K.finalChars), DEFAULT_CONFIG.finalChars, 500, 30000),
    maxTargets: clampInt(g(K.maxTargets), DEFAULT_CONFIG.maxTargets, 1, 200),
    maxValues: clampInt(g(K.maxValues), DEFAULT_CONFIG.maxValues, 1, 50),
    doneThreshold: clampFloat(g(K.doneThreshold), DEFAULT_CONFIG.doneThreshold, 0, 1),
    minConfidence: clampFloat(g(K.minConfidence), DEFAULT_CONFIG.minConfidence, 0, 1),
    allowRiskyActions: bool(g(K.allowRiskyActions), DEFAULT_CONFIG.allowRiskyActions),
    checkTimeoutMs: clampInt(g(K.checkTimeoutMs), DEFAULT_CONFIG.checkTimeoutMs, 200, 15000),
    maxDecisionCalls: clampInt(g(K.maxDecisionCalls), DEFAULT_CONFIG.maxDecisionCalls, 0, 200),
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

/** 引擎白名单（避免 config.ts 直接 import engines/registry 造成循环加载）。 */
function engineIds(): { SEARCH_ENGINE_IDS: readonly string[] } {
  return {
    SEARCH_ENGINE_IDS: [
      "ddg-lite", "bing", "searxng", "anysearch", "deepseek-search",
      "exa", "tavily", "serper", "firecrawl", "searchapi",
    ],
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
  flat[BROWSER_SETTING_KEYS.checkTimeoutMs] = raw.checkTimeoutMs;
  flat[BROWSER_SETTING_KEYS.maxDecisionCalls] = raw.maxDecisionCalls;
  flat[BROWSER_SETTING_KEYS.pageTree] = raw.pageTree;
  flat[BROWSER_SETTING_KEYS.screenshots] = raw.screenshots;
  flat[BROWSER_SETTING_KEYS.keepOpen] = raw.keepOpen;
  flat[BROWSER_SETTING_KEYS.bskPath] = b.path ?? raw.bskPath;
  flat[BROWSER_SETTING_KEYS.bskManageDaemon] = b.manageDaemon ?? raw.manageDaemon;
  flat[BROWSER_SETTING_KEYS.bskDaemonReadyTimeoutMs] = b.daemonReadyTimeoutMs ?? raw.daemonReadyTimeoutMs;
  flat[BROWSER_SETTING_KEYS.bskRpcTimeoutMs] = b.rpcTimeoutMs ?? raw.rpcTimeoutMs;
  flat[BROWSER_SETTING_KEYS.bskSessionStartTimeoutMs] = b.sessionStartTimeoutMs ?? raw.sessionStartTimeoutMs;
  flat[BROWSER_SETTING_KEYS.engines] = raw.engines;
  flat[BROWSER_SETTING_KEYS.fallbackOrder] = raw.fallbackOrder;
  flat[BROWSER_SETTING_KEYS.blockedDomains] = raw.blockedDomains;
  flat[BROWSER_SETTING_KEYS.searchBudgetMs] = raw.searchBudgetMs;
  flat[BROWSER_SETTING_KEYS.engineTimeoutMs] = raw.engineTimeoutMs;
  flat[BROWSER_SETTING_KEYS.takeoverSearch] = raw.takeoverSearch;
  flat[BROWSER_SETTING_KEYS.takeoverFetch] = raw.takeoverFetch;
  flat[BROWSER_SETTING_KEYS.deepseekEnabled] = (raw.deepseekSearch as Record<string, unknown> | undefined)?.enabled;
  flat[BROWSER_SETTING_KEYS.deepseekMaxPerCall] = (raw.deepseekSearch as Record<string, unknown> | undefined)?.maxPerCall;
  flat[BROWSER_SETTING_KEYS.deepseekDecideByModel] = (raw.deepseekSearch as Record<string, unknown> | undefined)?.decideByModel;
  flat[BROWSER_SETTING_KEYS.browserRoutingEnabled] = (raw.browserRouting as Record<string, unknown> | undefined)?.enabled;
  flat[BROWSER_SETTING_KEYS.browserRoutingReuseOpenTab] = (raw.browserRouting as Record<string, unknown> | undefined)?.reuseOpenTab;
  flat[BROWSER_SETTING_KEYS.browserRoutingFallbackOnHttpFailure] = (raw.browserRouting as Record<string, unknown> | undefined)?.fallbackOnHttpFailure;
  flat[BROWSER_SETTING_KEYS.browserRoutingMinChars] = (raw.browserRouting as Record<string, unknown> | undefined)?.minChars;
  flat[BROWSER_SETTING_KEYS.browserRoutingWaitMs] = (raw.browserRouting as Record<string, unknown> | undefined)?.browserWaitMs;
  flat[BROWSER_SETTING_KEYS.maxCharsPerPage] = raw.maxCharsPerPage;
  flat[BROWSER_SETTING_KEYS.imageEngines] = raw.imageEngines;
  flat[BROWSER_SETTING_KEYS.imageMaxResults] = raw.imageMaxResults;
  flat[BROWSER_SETTING_KEYS.imageTimeoutMs] = raw.imageTimeoutMs;
  flat[BROWSER_SETTING_KEYS.imageMinConfidence] = raw.imageMinConfidence;
  flat[BROWSER_SETTING_KEYS.imageCrop] = raw.imageCrop;
  flat[BROWSER_SETTING_KEYS.ffmpegPath] = raw.ffmpegPath;
  flat[BROWSER_SETTING_KEYS.proxyUrl] = raw.proxyUrl;
  flat[BROWSER_SETTING_KEYS.cacheEnabled] = raw.cacheEnabled;
  flat[BROWSER_SETTING_KEYS.cacheTtlHours] = raw.cacheTtlHours;
  flat[BROWSER_SETTING_KEYS.cacheMaxEntries] = raw.cacheMaxEntries;
  flat[BROWSER_SETTING_KEYS.root] = raw.root;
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
