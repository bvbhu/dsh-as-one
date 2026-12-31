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
import type { BrowserConfig } from "./config.js";

/** 最小运行时视图（由 `asOneCore` 服务的 runtime 提供，不 import 其它行）。 */
export interface DecisionProviderDeps {
  getProvider: (id: string) => { id: string; protocol?: string; baseUrl?: string | null } | null;
  vault: Pick<CredentialVault, "list" | "secret">;
}

export interface DecisionSource {
  providerId: string;
  /** 完整决策端点（含 `/systemone`）。 */
  endpoint: string;
  model: string;
  /** 从 as-one provider 凭据读出的 key 列表（可能为空）；**绝不记日志**。 */
  keys: string[];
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
