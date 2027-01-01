/** 搜索引擎目录与动态加载（移植自源 src/engines/registry.mjs）。 */
import type { EngineModule } from "./types.js";

// 2027-01-01 用户定案：移除所有付费与需绑卡引擎（deepseek-search / exa / tavily /
// serper / firecrawl / searchapi），只保留免费免绑卡引擎。
export const ENGINES = [
  { id: "ddg-lite", label: "DuckDuckGo Lite", envKey: "", defaultOn: true, cost: "free", timeRange: true },
  { id: "bing", label: "Bing", envKey: "", defaultOn: true, cost: "free", timeRange: true },
  { id: "searxng", label: "SearXNG", envKey: "", defaultOn: true, cost: "free", timeRange: true },
  { id: "anysearch", label: "AnySearch", envKey: "", defaultOn: true, cost: "free", timeRange: false },
] as const;

export type EngineId = (typeof ENGINES)[number]["id"];
export const SEARCH_ENGINE_IDS: readonly string[] = ENGINES.map((e) => e.id);
export const ENGINE_MAP = new Map<string, (typeof ENGINES)[number]>(ENGINES.map((e) => [e.id, e]));

export function engineMeta(id: string): { id: string; label: string; envKey: string; defaultOn: boolean; cost: string; timeRange: boolean } {
  return ENGINE_MAP.get(id) || { id, label: id, envKey: "", defaultOn: false, cost: "free", timeRange: false };
}

export async function loadEngine(id: string): Promise<EngineModule | null> {
  const asModule = (mod: unknown): EngineModule => mod as EngineModule;
  switch (id) {
    case "ddg-lite": return asModule(await import("./ddg-lite.js"));
    case "bing": return asModule(await import("./bing.js"));
    case "searxng": return asModule(await import("./searxng.js"));
    case "anysearch": return asModule(await import("./anysearch.js"));
    default: return null;
  }
}
