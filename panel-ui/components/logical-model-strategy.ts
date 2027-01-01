/**
 * 逻辑模型调度策略（与决策模型共用，2027-01-01 用户定案「调用策略同复用逻辑模型调度策略」）。
 * 机器键与 core/config/types.ts 的 STRATEGIES 逐字对齐；显示名与逻辑模型下拉逐字一致。
 */
export const STRATEGY_KEYS = [
  "due-first",
  "random",
  "ordered-fallback",
  "least-busy",
  "balanced",
] as const;

export type StrategyKey = (typeof STRATEGY_KEYS)[number];

export const STRATEGY_LABELS: Record<StrategyKey, string> = {
  "due-first": "最先到期 Due first",
  random: "随机 Random",
  "ordered-fallback": "按序降级链 Ordered fallback",
  "least-busy": "最少在途 Least busy",
  balanced: "平均使用 Balanced",
};
