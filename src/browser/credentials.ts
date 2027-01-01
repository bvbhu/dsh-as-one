/**
 * System One 决策模型的 provider 凭据读取（2026-12-31 用户定案；2027-01-01 改为模型 ID + 调用策略）。
 *
 * 决策模型是 as-one 兼容供应商页的一种 provider（`protocol = systemone`），
 * API Key 存在 **as-one 的 credential 表 / CredentialVault**，与渠道凭据同源
 * （`upsertModelProvider` 的 keys 落库即可）——**不读 DSH 凭据中心**，
 * 也不把任何 key 写进日志、设置页或请求日志。
 *
 * 2027-01-01 用户定案「决策模型不作为聚合模型」：
 * - **不再**从 as-one 逻辑模型（`logical_model` 表）取成员；逻辑模型只服务聊天选路；
 * - 决策模型 ID 由兼容供应商页的 System One provider 维护（`real_model` 行）：
 *   `runtime.db.realModel.listByProvider(providerId).map(r => r.model)`；
 * - 调用策略 `browser.decision.strategy`：ordered（默认，按模型 ID 顺序主备 failover）/
 *   round-robin（每次 ask 轮换起始模型）/ random（每次 ask 随机打乱来源顺序）；
 * - 兼容回落：provider 没有模型行 → `browser.decision.model` 单模型；provider 不存在/无
 *   base_url → preset 默认端点（旧行为，不抛）。模型全在冷却中 → 回落兼容单模型并告警。
 *
 * 搜索/图搜的 API Key 仍归 DSH 凭据中心（P2/P3 处理），与本模块无关。
 */

import type { CredentialVault } from "@as-one/core/src/config/credentials.js";
import { endpointIdOf } from "@as-one/core/src/scheduler/engine.js";
import { DECISION_PRESETS, type BrowserConfig, type DecisionStrategy } from "./config.js";

/** 决策 provider 为空时的默认值（与 preset 默认 provider 一致）。 */
export const DECISION_DEFAULT_PROVIDER = "sensenova-decision";
/** 兼容回落的默认单模型名（preset 全空时的最后兜底）。 */
export const DECISION_DEFAULT_MODEL = "sensenova-decision";

/** 兼容回落的单模型：`browser.decision.model`（hidden setting）→ preset 默认模型 → 常量。 */
export function legacyDecisionModel(config: BrowserConfig): string {
  return config.decision.model.trim() || DECISION_PRESETS[config.decision.preset]?.model || DECISION_DEFAULT_MODEL;
}

/** 最小运行时视图（由 `asOneCore` 服务的 runtime 提供，不 import 其它行）。 */
export interface DecisionProviderDeps {
  getProvider: (id: string) => { id: string; protocol?: string; baseUrl?: string | null } | null;
  vault: Pick<CredentialVault, "list" | "secret">;
  /**
   * 所选 provider 的模型 ID 列表（`runtime.db.realModel.listByProvider(providerId).map(r => r.model)`，
   * 保持 DB 返回顺序）。空/缺省 = 该 provider 没有任何模型行 → 回落兼容字段
   * `browser.decision.model`（单模型，旧行为）。
   */
  listModels?: (providerId: string) => string[];
  /**
   * 端点健康表（`runtime.health`）—— 读取模型端点是否在冷却、记冷却/清冷却。
   * 缺省 = 认为全部模型都可用（测试场景）。
   */
  health?: DecisionHealthPort;
  /**
   * 全部 System One provider（2027-01-01 用户定案：决策模型不再绑定到单个 provider，
   * 档链跨 provider 直接列出所有决策模型）。缺省 = 回落 `getProvider(providerId)`。
   */
  listSystemOneProviders?: () => Array<{ id: string; protocol?: string; baseUrl?: string | null }>;
}

/** 决策模型全名（档链存储格式），与面板「其他供应商」页的 `provider/model` 一致。 */
export function decisionModelKey(providerId: string, model: string): string {
  return `${providerId}/${model}`;
}

/**
 * 按档链顺序筛选决策模型：
 * - `chain === null`（从未配置）= 启用全部（首次默认，不改既有行为）；
 * - `chain === []`（用户显式把全部模型拖出档链）= 不启用任何决策模型；
 * - 非空档链里已失效的模型名静默忽略，避免整条链瘫痪。
 */
export function orderDecisionModels<T extends { providerId: string; model: string }>(
  candidates: readonly T[],
  chain: readonly string[] | null,
): T[] {
  if (chain === null) return [...candidates];
  const byKey = new Map(candidates.map((c) => [decisionModelKey(c.providerId, c.model), c]));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const key of chain) {
    const hit = byKey.get(key);
    if (hit && !seen.has(key)) {
      out.push(hit);
      seen.add(key);
    }
  }
  return out;
}

/** 健康表的**最小**端口（结构镜像 core 的 HealthRegistry，避免深依赖）。 */
export interface DecisionHealthPort {
  get(endpointId: string): { cooldownUntil?: number } | undefined;
  note(
    endpointId: string,
    opts: { ok: boolean; error?: string; kind?: string; status?: number; until?: number | null; now?: number; provider?: string },
  ): unknown;
}

export interface DecisionSource {
  providerId: string;
  /** 完整决策端点（含 `/systemone`）。 */
  endpoint: string;
  /** 决策模型 ID（provider 的 real_model 行；或兼容回落单模型）。 */
  model: string;
  /** 从 as-one provider 凭据读出的 key 列表（可能为空）；**绝不记日志**。 */
  keys: string[];
  /**
   * 该模型名下各凭据的端点 id（`endpointIdOf(provider, model, username)`），
   * 用于读/写健康冷却。单 provider 兼容回调来源没有它（不做冷却判定）。
   */
  endpointIds?: string[];
}

/**
 * 决策来源计划（2027-01-01：模型 ID + 调用策略；不再是逻辑模型聚合）。
 * `sources` 为空 = 无可用凭据 → 调用方回落单 provider 回调（会得到旧 NO_API_KEY）。
 */
export interface DecisionPlan {
  /** 本次采用的调用策略（逻辑模型同款五档）。 */
  strategy: DecisionStrategy;
  /** 生效的决策 provider（空设置归一为 sensenova-decision）。 */
  providerId: string;
  /** 可用来源（已按策略排列）；每个 source 对应 provider 的一个模型 ID。 */
  sources: DecisionSource[];
  /** 被跳过的模型与原因（诊断用，不含任何 key）。 */
  skipped: Array<{ provider: string; model: string; reason: string }>;
  /** 需要告警的原因（provider 缺失/回落预设端点、无凭据、模型全冷却回落 legacy 等）。 */
  warnings: string[];
  /** true = 回落了兼容的单模型（provider 没有模型行，或模型全被冷却跳过）。 */
  legacyFallback: boolean;
  /** true = 用户把全部决策模型移出了档链（显式空档链，不启用任何决策模型）。 */
  chainEmpty?: boolean;
}

/** 拆分一行或多行凭据为独立 key 列表。 */
export function parseKeyList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(parseKeyList);
  if (typeof value !== "string") return [];
  return value.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * 由 provider.base_url 推导 System One 决策端点：
 * - 已带 `/systemone` 结尾 → 原样（去尾斜杠）；
 * - `https://token.sensenova.cn/sensenova-decision/v1` → 拼 `/systemone`；
 * - 空 → 回落 preset 默认端点。
 */
export function decisionEndpointOf(baseUrl: string | null | undefined, presetEndpoint: string): string {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) return presetEndpoint;
  return /\/systemone$/i.test(base) ? base : `${base}/systemone`;
}

function isCooling(rec: { cooldownUntil?: number } | undefined, nowSec: number): boolean {
  const until = Number(rec?.cooldownUntil);
  return Number.isFinite(until) && until > nowSec;
}

/** 读某 provider 下每个凭据的 key（合并去重）与有 key 的用户名列表；不回传明文。 */
async function credentialsOf(
  providerId: string,
  deps: DecisionProviderDeps,
): Promise<{ keys: string[]; usernames: string[] }> {
  const keys: string[] = [];
  const usernames: string[] = [];
  let summaries: Array<{ username: string }> = [];
  try {
    summaries = (await deps.vault.list(providerId)) as Array<{ username: string }>;
  } catch {
    return { keys: [], usernames: [] };
  }
  for (const item of summaries) {
    const username = String(item?.username ?? "");
    let secret: unknown = "";
    try {
      secret = await deps.vault.secret(providerId, username);
    } catch {
      secret = "";
    }
    const list = parseKeyList(secret);
    if (list.length === 0) continue;
    keys.push(...list);
    usernames.push(username);
  }
  return { keys: [...new Set(keys.filter(Boolean))], usernames };
}

/**
 * 兼容单 provider 来源（旧行为）：provider 取 `browser.decision.provider`（空 → sensenova-decision），
 * endpoint = 显式 endpoint → provider.base_url → preset 默认端点；model = 兼容字段/预设模型。
 */
export async function resolveDecisionSource(
  config: BrowserConfig,
  deps: DecisionProviderDeps,
): Promise<DecisionSource> {
  const providerId = config.decision.provider.trim() || DECISION_DEFAULT_PROVIDER;
  const pdef = deps.getProvider(providerId);
  const endpoint =
    config.decision.endpoint.trim()
    || (pdef ? decisionEndpointOf(pdef.baseUrl, "") : "")
    || config.decision.presetEndpoint;
  const { keys } = await credentialsOf(providerId, deps);
  return {
    providerId,
    endpoint,
    model: legacyDecisionModel(config),
    keys,
  };
}

/**
 * 按调用策略排列来源（不修改入参）：
 * - ordered-fallback / due-first / least-busy / balanced：决策模型没有到期/在途/用量数据，
 *   统一按档链顺序稳定执行（主备 failover）；
 * - random：Fisher–Yates 洗牌（`random` 可注入便于测试，缺省 Math.random）。
 */
export function orderDecisionSources(
  sources: readonly DecisionSource[],
  strategy: DecisionStrategy,
  opts: { random?: () => number } = {},
): DecisionSource[] {
  const list = [...sources];
  if (list.length <= 1) return list;
  if (strategy === "random") {
    const random = opts.random ?? Math.random;
    for (let i = list.length - 1; i > 0; i -= 1) {
      const raw = Number(random());
      const frac = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
      const j = Math.floor(frac * (i + 1));
      const tmp = list[i]!;
      list[i] = list[j]!;
      list[j] = tmp;
    }
    return list;
  }
  return list;
}

/**
 * 解析决策来源计划（2027-01-01 用户定案：档链 + 调用策略）。
 *
 * 1. 候选 = 全部 System One provider 的 real_model 行（`provider/model`）；
 * 2. `browser.decision.chain`（未配置 = 全部；显式空 = 不启用）筛选并定序；无候选 → 回落兼容单模型；
 * 3. 每个 provider 的 endpoint = 显式 endpoint → provider.base_url(+`/systemone`) → preset 默认；
 *    无任何 key → sources=[]（调用方回落单 provider 回调，得到旧 NO_API_KEY）；
 * 4. 逐模型过滤冷却；全被跳过 → 回落兼容单模型并告警；
 * 5. 按 `config.decision.strategy` 排列（random 洗牌；其余四档按档链顺序稳定执行）。
 *
 * 不发网络、不打印任何 key；`nowSec` / `random` 便于测试注入。
 */
export async function resolveDecisionSources(
  config: BrowserConfig,
  deps: DecisionProviderDeps,
  opts: { nowSec?: number; random?: () => number } = {},
): Promise<DecisionPlan> {
  const nowSec = opts.nowSec ?? Date.now() / 1000;
  const strategy = config.decision.strategy;
  const providerId = config.decision.provider.trim() || DECISION_DEFAULT_PROVIDER;
  const pdef = deps.getProvider(providerId);
  const legacyModel = legacyDecisionModel(config);
  const warnings: string[] = [];
  const skipped: Array<{ provider: string; model: string; reason: string }> = [];

  // 显式空档链（用户把全部模型拖出档链）= 不启用任何决策模型，不回落 legacy 单模型。
  if (config.decision.chain !== null && config.decision.chain.length === 0) {
    return {
      strategy,
      providerId,
      sources: [],
      skipped,
      warnings: ["决策模型档链为空：未启用任何决策模型（请在「设置 → 决策模型」把模型拖入档链）"],
      legacyFallback: false,
      chainEmpty: true,
    };
  }

  const explicitEndpoint = config.decision.endpoint.trim();
  const providerEndpoint = pdef ? decisionEndpointOf(pdef.baseUrl, "") : "";
  const endpoint = explicitEndpoint || providerEndpoint || config.decision.presetEndpoint;
  if (!pdef) {
    warnings.push(`决策 provider ${providerId} 不存在，已回落预设端点 ${endpoint || "(空)"}`);
  } else if (!explicitEndpoint && !providerEndpoint) {
    warnings.push(`决策 provider ${providerId} 无 base_url，已回落预设端点 ${endpoint || "(空)"}`);
  }

  // 候选 = 全部 System One provider 的 real_model 行（按 DB 顺序，去空/去重）。
  let providers = deps.listSystemOneProviders?.().filter((p) => p.protocol === "systemone") ?? [];
  if (providers.length === 0) {
    // 没有 System One provider 列表（旧宿主 / 仅单 provider 测试）时，仍按兼容 provider
    // 读它的模型行 —— provider 不存在也保留告警与 preset 端点回落（旧行为）。
    providers = [{ id: providerId, protocol: "systemone", baseUrl: pdef?.baseUrl ?? null }];
  }
  const candidates: Array<{ providerId: string; model: string; endpoint: string }> = [];
  for (const p of providers) {
    if (typeof deps.listModels !== "function") continue;
    let list: string[] = [];
    try {
      list = (deps.listModels(p.id) || []).map((m) => String(m ?? "").trim()).filter(Boolean);
    } catch {
      list = [];
    }
    const ep = explicitEndpoint || decisionEndpointOf(p.baseUrl, config.decision.presetEndpoint) || endpoint;
    for (const model of [...new Set(list)]) {
      candidates.push({ providerId: p.id, model, endpoint: ep });
    }
  }
  const chained = orderDecisionModels(candidates, config.decision.chain);
  let legacyFallback = false;
  const active: Array<{ providerId: string; model: string; endpoint: string }> = [];
  if (chained.length > 0) {
    active.push(...chained);
  } else if (candidates.length > 0) {
    warnings.push("决策档链里没有可用模型，已回落全部决策模型");
    active.push(...candidates);
  }
  if (active.length === 0) {
    // 没有任何决策模型行 → 回落兼容字段 browser.decision.model（单模型）。
    active.push({ providerId, model: legacyModel, endpoint });
    legacyFallback = true;
  }

  const credsCache = new Map<string, { keys: string[]; usernames: string[] }>();
  for (const item of active) {
    if (!credsCache.has(item.providerId)) {
      credsCache.set(item.providerId, await credentialsOf(item.providerId, deps));
    }
  }
  if ([...credsCache.values()].every((c) => c.keys.length === 0)) {
    return {
      strategy,
      providerId,
      sources: [],
      skipped,
      warnings: [...warnings, `决策 provider ${providerId} 没有可用 API Key（vault 为空）`],
      legacyFallback,
    };
  }

  const built: DecisionSource[] = [];
  for (const item of active) {
    const { keys, usernames } = credsCache.get(item.providerId) ?? { keys: [], usernames: [] };
    if (keys.length === 0) continue;
    const endpointIds = usernames.map((u) => endpointIdOf(item.providerId, item.model, u));
    if (endpointIds.length > 0 && endpointIds.every((id) => isCooling(deps.health?.get(id), nowSec))) {
      skipped.push({ provider: item.providerId, model: item.model, reason: "全部端点冷却中" });
      continue;
    }
    built.push({ providerId: item.providerId, endpoint: item.endpoint, model: item.model, keys, endpointIds });
  }

  if (built.length === 0) {
    // 模型全被冷却跳过 → 回落兼容单模型（与上一版「成员全不可用 → 单 provider」一致，不抛）。
    const fallbackProvider = active[0]?.providerId ?? providerId;
    const fallbackCreds = credsCache.get(fallbackProvider) ?? { keys: [], usernames: [] };
    const fallbackEndpointIds = fallbackCreds.usernames.map((u) => endpointIdOf(fallbackProvider, legacyModel, u));
    const detail = skipped.map((s) => s.model).join("、");
    return {
      strategy,
      providerId,
      sources: [{ providerId: fallbackProvider, endpoint: active[0]?.endpoint ?? endpoint, model: legacyModel, keys: fallbackCreds.keys, endpointIds: fallbackEndpointIds }],
      skipped,
      warnings: [...warnings, `决策 provider ${providerId} 的模型都在冷却中（${detail}），已回落兼容单模型 ${legacyModel}`],
      legacyFallback: true,
    };
  }

  return {
    strategy,
    providerId,
    sources: orderDecisionSources(built, strategy, { random: opts.random }),
    skipped,
    warnings,
    legacyFallback,
  };
}

/**
 * 决策模型失败后的冷却时长（秒）：凭据/限流类（401/403/429）冷却 10 分钟，
 * 其余（网络、5xx、坏响应）冷却 60 秒 —— 下次选路直接跳过该模型（failover）。
 */
export function decisionCooldownSeconds(error: { status?: number }): number {
  const status = Number(error?.status ?? 0);
  if (status === 401 || status === 403 || status === 429) return 600;
  return 60;
}

/**
 * 记一次「某决策模型失败」→ 其名下端点进入冷却（`runtime.health`）。
 * 只写模型/端点元数据与错误摘要；**不写任何 key**。
 */
export function markDecisionSourceFailed(
  health: DecisionHealthPort | undefined,
  source: DecisionSource,
  error: { code?: string; message?: string; status?: number },
  nowSec: number = Date.now() / 1000,
): void {
  const ids = source.endpointIds ?? [];
  if (!health || ids.length === 0) return;
  const message = `${String(error?.code ?? "ERROR")}: ${String(error?.message ?? "")}`.slice(0, 200);
  const status = Number(error?.status ?? 0) || 0;
  const until = Math.floor(nowSec) + decisionCooldownSeconds(error);
  for (const endpointId of ids) {
    try {
      health.note(endpointId, { ok: false, error: message, kind: "decision", status, until, now: nowSec, provider: source.providerId });
    } catch {
      /* 健康记账是可用性增强，失败不影响 failover */
    }
  }
}

/** 记一次「某决策模型成功」→ 清掉该模型端点冷却与失败计数。 */
export function markDecisionSourceOk(
  health: DecisionHealthPort | undefined,
  source: DecisionSource,
  nowSec: number = Date.now() / 1000,
): void {
  const ids = source.endpointIds ?? [];
  if (!health || ids.length === 0) return;
  for (const endpointId of ids) {
    try {
      health.note(endpointId, { ok: true, now: nowSec });
    } catch {
      /* ignore */
    }
  }
}
