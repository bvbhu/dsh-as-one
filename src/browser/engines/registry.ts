/** 搜索引擎目录与动态加载（移植自源 src/engines/registry.mjs）。 */
import type { EngineModule } from "./types.js";

export const ENGINES = [
  { id: "ddg-lite", label: "DuckDuckGo Lite", envKey: "", defaultOn: true, cost: "free", timeRange: true },
  { id: "bing", label: "Bing", envKey: "", defaultOn: true, cost: "free", timeRange: true },
  { id: "searxng", label: "SearXNG", envKey: "", defaultOn: true, cost: "free", timeRange: true },
  { id: "anysearch", label: "AnySearch", envKey: "ANYSEARCH_API_KEY", defaultOn: true, cost: "free", timeRange: false },
  { id: "deepseek-search", label: "DeepSeek Search API", envKey: "DEEPSEEK_API_KEY", defaultOn: false, cost: "paid", timeRange: true },
  { id: "exa", label: "Exa", envKey: "EXA_API_KEY", defaultOn: false, cost: "keyed", timeRange: false },
  { id: "tavily", label: "Tavily", envKey: "TAVILY_API_KEY", defaultOn: false, cost: "keyed", timeRange: true },
  { id: "serper", label: "Serper", envKey: "SERPER_API_KEY", defaultOn: false, cost: "keyed", timeRange: true },
  { id: "firecrawl", label: "Firecrawl", envKey: "FIRECRAWL_API_KEY", defaultOn: false, cost: "keyed", timeRange: true },
  { id: "searchapi", label: "SearchApi.io", envKey: "SEARCHAPI_API_KEY", defaultOn: false, cost: "keyed", timeRange: false },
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
    case "deepseek-search": return asModule(await import("./deepseek-search.js"));
    case "tavily": return asModule(await import("./tavily.js"));
    case "exa": return asModule(await import("./exa.js"));
    case "serper": return asModule(await import("./serper.js"));
    case "firecrawl": return asModule(await import("./firecrawl.js"));
    case "searchapi": return asModule(await import("./searchapi.js"));
    default: return null;
  }
}
