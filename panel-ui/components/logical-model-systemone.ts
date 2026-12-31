/**
 * 聚合模型页的 System One 决策模型候选（2026-12-31 用户定案「决策模型也需要一个
 * 聚合模型，用于选择决策模型」）。
 *
 * 为什么单独一份纯函数：
 * - 聚合模型页的普通候选目录来自 `getDeployments().deployments`（realModelMap），
 *   而 `panel/modelview.ts` 的 `realModelMapOf` 过滤了非聊天协议（systemone），
 *   所以 System One 决策模型不会出现在普通候选里；
 * - 这里从现有面板方法 `getModelProviders()` 里筛 `protocol === "systemone"` 的
 *   provider 作为候选；模型名允许在编辑器里手动填写（常见预设给默认值，减少输入）；
 * - **不新增面板方法**（面板方法集合属 Ask-first），也不让 systemone 进入
 *   `/v1/models`、聊天模型选择器或调度链（isNonChatProtocol 过滤保持）。
 */

export interface SystemOneProviderLike {
  id: string;
  protocol?: string | null;
}

/**
 * 已知预设 provider 的默认决策模型名（见 `src/browser/config.ts` 的 DECISION_PRESETS）。
 * 只是输入框的默认值：真正可用与否由 as-one 逻辑模型写库校验 + 决策选路决定，
 * 用户可改成该 provider 实际配置的任意模型名。
 */
const KNOWN_DECISION_MODELS: Record<string, string> = {
  "sensenova-decision": "sensenova-decision",
  "typesafe-decision": "jev-latest",
  "aliyun-decision": "decision-model",
};

export function isSystemOneProtocol(protocol: string | null | undefined): boolean {
  return String(protocol ?? "").trim().toLowerCase() === "systemone";
}

/** 从兼容供应商列表里筛出 System One 决策 provider（保持原顺序、去重）。 */
export function systemOneProvidersOf(providers: ReadonlyArray<SystemOneProviderLike>): string[] {
  const out: string[] = [];
  for (const p of providers) {
    const id = String(p?.id ?? "").trim();
    if (!id || !isSystemOneProtocol(p?.protocol)) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** 某 System One provider 的默认候选模型名（已知预设优先；未知用 provider id 兜底，照样可改）。 */
export function defaultDecisionModelOf(providerId: string): string {
  return KNOWN_DECISION_MODELS[providerId] ?? providerId;
}

/** System One 决策模型候选条目：每个 systemone provider 一条 `{provider, model}`。 */
export function systemOneCatalogOf(
  providers: ReadonlyArray<SystemOneProviderLike>,
): Array<{ provider: string; model: string }> {
  return systemOneProvidersOf(providers).map((provider) => ({ provider, model: defaultDecisionModelOf(provider) }));
}

/**
 * 合并聚合模型编辑器的候选目录：部署目录（聊天模型）+ System One 决策模型候选，
 * 按 `provider/model` 去重并保持顺序（System One 候选排在后面）。
 */
export function mergeLogicalCatalog(
  deployments: ReadonlyArray<{ provider: string; model: string }>,
  providers: ReadonlyArray<SystemOneProviderLike>,
): Array<{ provider: string; model: string }> {
  const out: Array<{ provider: string; model: string }> = [];
  const seen = new Set<string>();
  for (const item of [...deployments, ...systemOneCatalogOf(providers)]) {
    const key = `${item.provider}/${item.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
