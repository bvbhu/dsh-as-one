/**
 * System One 决策模型的 provider 凭据读取（2026-12-31 用户定案）。
 *
 * 决策模型是 as-one 兼容供应商页的一种 provider（`protocol = systemone`），
 * API Key 存在 **as-one 的 credential 表 / CredentialVault**，与渠道凭据同源
 * （`upsertModelProvider` 的 keys 落库即可）——**不读 DSH 凭据中心**，
 * 也不把任何 key 写进日志、设置页或请求日志。
 *
 * 搜索/图搜的 API Key 仍归 DSH 凭据中心（P2/P3 处理），与本模块无关。
 */

import type { CredentialVault } from "@as-one/core/src/config/credentials.js";
import { endpointIdOf } from "@as-one/core/src/scheduler/engine.js";
import { isNonChatProtocol } from "@as-one/core/src/config/types.js";
import type { BrowserConfig } from "./config.js";

/** 最小运行时视图（由 `asOneCore` 服务的 runtime 提供，不 import 其它行）。 */
export interface DecisionProviderDeps {
  getProvider: (id: string) => { id: string; protocol?: string; baseUrl?: string | null } | null;
  vault: Pick<CredentialVault, "list" | "secret">;
  /**
   * 读 as-one 逻辑模型（有序成员）—— `runtime.db.logicalModel.get(name)`。
   * 缺省 = 不支持聚合（测试 / 旧宿主），`browser.decision.logicalModel` 非空时
   * 会按「逻辑模型不存在」回落单 provider 并告警。
   */
  getLogicalModel?: (name: string) => { name?: string; members?: string | null } | null | undefined;
  /**
   * 端点健康表（`runtime.health`）—— 读取成员是否在冷却、记冷却/清冷却。
   * 缺省 = 认为全部成员都可用（测试场景）。
   */
  health?: DecisionHealthPort;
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
  model: string;
  /** 从 as-one provider 凭据读出的 key 列表（可能为空）；**绝不记日志**。 */
  keys: string[];
  /**
   * 该来源（成员）名下各凭据的端点 id（`endpointIdOf(provider, model, username)`），
   * 用于读/写健康冷却。单 provider 回落来源没有它（不做冷却判定）。
   */
  endpointIds?: string[];
}

/** 聚合选路结果：`aggregate` = 用逻辑模型成员；`single` = 回落单 provider。 */
export interface DecisionPlan {
  mode: "aggregate" | "single";
  /** 逻辑模型名（仅 aggregate 时有）。 */
  logicalModel?: string;
  /** 可用来源（按成员优先级排序）。aggregate 时可能是多个；single 时恰好一个。 */
  sources: DecisionSource[];
  /** 被跳过的成员与原因（诊断用，不含任何 key）。 */
  skipped: Array<{ provider: string; model: string; reason: string }>;
  /** 需要告警的原因（回落 / 成员全不可用等）。 */
  warnings: string[];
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

/** 读取决策 provider 的 base_url + 凭据 + 模型名（不打印任何 key）。 */
export async function resolveDecisionSource(
  config: BrowserConfig,
  deps: DecisionProviderDeps,
): Promise<DecisionSource> {
  const providerId = config.decision.provider.trim();
  const pdef = providerId ? deps.getProvider(providerId) : null;
  const endpoint =
    config.decision.endpoint.trim()
    || (pdef ? decisionEndpointOf(pdef.baseUrl, "") : "")
    || config.decision.presetEndpoint;
  const keys: string[] = [];
  if (providerId) {
    try {
      const summaries = await deps.vault.list(providerId);
      for (const item of summaries) {
        const secret = await deps.vault.secret(providerId, item.username);
        keys.push(...parseKeyList(secret));
      }
    } catch {
      /* vault 不可用 → keys 为空，由调用方报「无可用决策凭据」 */
    }
  }
  return {
    providerId,
    endpoint,
    model: config.decision.model,
    keys: [...new Set(keys.filter(Boolean))],
  };
}

/** 逻辑模型 members 的 JSON（对象或 "provider/model" 串）→ 有序成员对。 */
export function parseLogicalMembers(raw: unknown): Array<{ provider: string; model: string }> {
  let value: unknown = raw;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return [];
    try {
      value = JSON.parse(text);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: Array<{ provider: string; model: string }> = [];
  for (const item of value) {
    if (typeof item === "string") {
      const at = item.indexOf("@");
      const real = at > 0 ? item.slice(0, at) : item;
      const slash = real.indexOf("/");
      if (slash <= 0 || slash === real.length - 1) continue;
      out.push({ provider: real.slice(0, slash), model: real.slice(slash + 1) });
      continue;
    }
    if (item !== null && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
      const model = typeof rec.model === "string" ? rec.model.trim() : "";
      if (provider && model) out.push({ provider, model });
    }
  }
  return out;
}

function isCooling(rec: { cooldownUntil?: number } | undefined, nowSec: number): boolean {
  const until = Number(rec?.cooldownUntil);
  return Number.isFinite(until) && until > nowSec;
}

/** 读某 provider 下每个凭据的 key（合并去重）与用户名列表；不回传明文。 */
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
 * 解析决策来源计划（2026-12-31 用户定案）。
 *
 * - `browser.decision.logicalModel` 为空 → 单 provider（旧行为）；
 * - 非空但逻辑模型不存在 / 没有成员 / 成员全不可用 → 回落单 provider 并给 warning；
 * - 否则按**成员顺序**选：provider 存在、`protocol === "systemone"`、有可用凭据、
 *   不在冷却（该成员名下所有有 key 的端点都在冷却才算冷却）。
 *
 * 该函数不发网络、不打印任何 key；`nowSec` 便于测试注入固定时钟。
 */
export async function resolveDecisionPlan(
  config: BrowserConfig,
  deps: DecisionProviderDeps,
  nowSec: number = Date.now() / 1000,
): Promise<DecisionPlan> {
  const logicalName = String(config.decision.logicalModel ?? "").trim();
  const single = async (warnings: string[]): Promise<DecisionPlan> => ({
    mode: "single",
    sources: [await resolveDecisionSource(config, deps)],
    skipped: [],
    warnings,
  });

  if (!logicalName) return single([]);

  const row = deps.getLogicalModel?.(logicalName) ?? null;
  if (!row) {
    return single([`决策聚合模型 ${logicalName} 不存在，已回落单 provider（browser.decision.provider）`]);
  }
  const members = parseLogicalMembers(row.members);
  if (members.length === 0) {
    return single([`决策聚合模型 ${logicalName} 没有成员，已回落单 provider（browser.decision.provider）`]);
  }

  const sources: DecisionSource[] = [];
  const skipped: Array<{ provider: string; model: string; reason: string }> = [];
  for (const member of members) {
    const pdef = deps.getProvider(member.provider);
    if (!pdef) {
      skipped.push({ ...member, reason: "provider 不存在" });
      continue;
    }
    // 决策选路只接受 System One 决策模型成员；聊天模型成员一律跳过并告警。
    if (!isNonChatProtocol(pdef.protocol) || String(pdef.protocol).toLowerCase() !== "systemone") {
      skipped.push({ ...member, reason: `非 System One 决策模型成员（protocol=${String(pdef.protocol ?? "") || "空"}）` });
      continue;
    }
    const { keys, usernames } = await credentialsOf(member.provider, deps);
    if (keys.length === 0) {
      skipped.push({ ...member, reason: "无可用凭据（vault 无 key）" });
      continue;
    }
    const endpointIds = usernames.map((u) => endpointIdOf(member.provider, member.model, u));
    const cooling = endpointIds.length > 0 && endpointIds.every((id) => isCooling(deps.health?.get(id), nowSec));
    if (cooling) {
      skipped.push({ ...member, reason: "全部端点冷却中" });
      continue;
    }
    const endpoint = decisionEndpointOf(pdef.baseUrl, "");
    if (!endpoint) {
      skipped.push({ ...member, reason: "provider 无 base_url，无法推导决策端点" });
      continue;
    }
    sources.push({ providerId: member.provider, endpoint, model: member.model, keys, endpointIds });
  }

  if (sources.length === 0) {
    const detail = skipped.map((s) => `${s.provider}/${s.model}: ${s.reason}`).join("；");
    return single([`决策聚合模型 ${logicalName} 的成员全不可用（${detail}），已回落单 provider（browser.decision.provider）`]);
  }
  return {
    mode: "aggregate",
    logicalModel: logicalName,
    sources,
    skipped,
    // 有成员被跳过但仍有可用来源：给一条 warning 方便排障（不含 key）。
    warnings: skipped.length > 0
      ? [`决策聚合模型 ${logicalName} 跳过 ${skipped.length} 个成员：${skipped.map((s) => `${s.provider}/${s.model}(${s.reason})`).join("；")}`]
      : [],
  };
}

/**
 * 决策成员失败后的冷却时长（秒）：凭据/限流类（401/403/429）冷却 10 分钟，
 * 其余（网络、5xx、坏响应）冷却 60 秒 —— 下次选路直接跳过该成员（failover）。
 */
export function decisionCooldownSeconds(error: { status?: number }): number {
  const status = Number(error?.status ?? 0);
  if (status === 401 || status === 403 || status === 429) return 600;
  return 60;
}

/**
 * 记一次「某聚合成员失败」→ 其名下端点进入冷却（`runtime.health`）。
 * 只写成员/端点元数据与错误摘要；**不写任何 key**。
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

/** 记一次「某聚合成员成功」→ 清掉该成员端点冷却与失败计数。 */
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
