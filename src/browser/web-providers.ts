/**
 * web provider 适配 + 接管（移植自源插件 `src/web/search-provider.mjs`、
 * `src/web/fetch-provider.mjs` 与 `src/index.mjs` 的 takeover 段）。
 *
 * - 搜索 provider `browser-task`：调搜索池，模型可见输出严格是核心契约 `{ sources, truncated }`；
 * - 抓取 provider `browser-task-fetch`：HTTP 优先 + bsk 浏览器回退；
 * - 接管：仅当 `browser.takeoverSearch` / `browser.takeoverFetch` 为真，且当前选择
 *   未设置 / 官方默认（deepseek-search-api、deepseek-official、http、deepseek-fetch-api）
 *   / 已失效 id（不在已注册 provider 里）时，才经宿主 settings.mutate('web', …) 改写。
 */

import type { BrowserConfig } from "./config.js";
import type { SearchResult } from "./engines/types.js";
import type { FetchedPage } from "./fetch/page.js";
import type { WebImageSearchRequest, WebImageSearchResult } from "./image/web-search.js";

const OFFICIAL_SEARCH_IDS = new Set(["deepseek-search-api", "deepseek-official"]);
const OFFICIAL_FETCH_IDS = new Set(["http", "deepseek-fetch-api"]);

export interface WebSearchProvider {
  id: string;
  title: string;
  description: string;
  available: () => boolean;
  search(request: { query?: string; maxResults?: number }, signal?: AbortSignal): Promise<{ sources: SearchResult[]; truncated: boolean }>;
  /** DSH v0.4.1-alpha.2 新增的可选能力：同输入输出接管以文搜图 / 以图搜图。 */
  searchImages?(request: WebImageSearchRequest, signal?: AbortSignal): Promise<WebImageSearchResult>;
}

export interface WebFetchProvider {
  id: string;
  title: string;
  description: string;
  available: () => boolean;
  fetch(request: { url?: string }, signal?: AbortSignal): Promise<{ url: string; statusCode: number; body: { kind: "text"; content: string }; truncated: boolean }>;
}

export function createSearchProvider({ getConfig, pool, imageSearch, logger }: {
  getConfig: () => BrowserConfig;
  pool: { run: (args: { query: string; maxResults?: number; signal?: AbortSignal }) => Promise<{ sources: SearchResult[]; truncated: boolean; diagnostics?: Record<string, unknown> }> };
  imageSearch?: { searchImages: (request: WebImageSearchRequest, signal?: AbortSignal) => Promise<WebImageSearchResult> };
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}): WebSearchProvider {
  const config = (): BrowserConfig => getConfig();
  return {
    id: "browser-task",
    title: "Browser task search",
    description: "Free-first multi-engine search (AnySearch, DuckDuckGo Lite, Bing, SearXNG, optional keyed engines / DeepSeek Search API) + image search (text/image to image).",
    available: () => true,
    async search(request, signal) {
      const query = String(request?.query || "").trim();
      if (!query) return { sources: [], truncated: false };
      const maxResults = Number(request?.maxResults) > 0 ? Number(request.maxResults) : 10;
      try {
        const { sources, truncated, diagnostics } = await pool.run({ query, maxResults, signal });
        const engines = Array.isArray(diagnostics?.engines) ? diagnostics.engines as Array<{ id?: string; count?: number; error?: string }> : [];
        logger?.info?.(`[browser-task] search "${query.slice(0, 60)}": ${sources.length} sources, ${String(diagnostics?.elapsedMs ?? 0)}ms, engines=${engines.map((e) => `${e.id}:${e.count}${e.error ? "!" : ""}`).join(",")}${diagnostics?.cached ? " (cached)" : ""}`);
        return { sources, truncated };
      } catch (error) {
        logger?.warn?.(`[browser-task] search failed: ${error instanceof Error ? error.message : String(error)}`);
        return { sources: [], truncated: false };
      }
    },
    ...(imageSearch ? {
      async searchImages(request: WebImageSearchRequest, signal?: AbortSignal): Promise<WebImageSearchResult> {
        try {
          return await imageSearch.searchImages(request, signal);
        } catch (error) {
          logger?.warn?.(`[browser-task] searchImages failed: ${error instanceof Error ? error.message : String(error)}`);
          return { sources: [], truncated: false };
        }
      },
    } : {}),
  };
}

export function createFetchProvider({ getConfig, pageFetcher, logger }: {
  getConfig: () => BrowserConfig;
  pageFetcher: { fetchPage: (url: string, opts?: { signal?: AbortSignal }) => Promise<FetchedPage> };
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}): WebFetchProvider {
  const config = (): BrowserConfig => getConfig();
  return {
    id: "browser-task-fetch",
    title: "Browser task fetch",
    description: "HTTP first (SSRF guarded), browser fallback when the page cannot be fetched directly.",
    available: () => true,
    async fetch(request, signal) {
      const url = String(request?.url || "").trim();
      if (!url) throw new Error("url is required");
      try {
        const page = await pageFetcher.fetchPage(url, { signal });
        logger?.info?.(`[browser-task] fetch ${url} -> ${page.statusCode} tier=${page.tier} chars=${page.chars}`);
        return {
          url: page.url || url,
          statusCode: page.statusCode || 200,
          body: { kind: "text", content: page.text || "" },
          truncated: Boolean(page.truncated),
        };
      } catch (error) {
        logger?.warn?.(`[browser-task] fetch failed for ${url}: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
    },
  };
}

export function shouldTakeOverSearch(current: string | undefined, registered: Set<string>): boolean {
  if (!current || OFFICIAL_SEARCH_IDS.has(current)) return true;
  return registered.size > 0 && !registered.has(current);
}

export function shouldTakeOverFetch(current: string | undefined, registered: Set<string>): boolean {
  if (!current || OFFICIAL_FETCH_IDS.has(current)) return true;
  return registered.size > 0 && !registered.has(current);
}

export interface WebSettingsBridge {
  describe?: (opts: { redactSecrets: boolean }) => Array<{ ns?: string; value?: Record<string, unknown> }> | Promise<Array<{ ns?: string; value?: Record<string, unknown> }>>;
  mutate?: (ns: string, ops: Array<{ op: string; path: string[]; value: unknown }>) => Promise<unknown> | unknown;
}

export function settingsOf(ctx: unknown): WebSettingsBridge | undefined {
  const host = ctx as { get?: (name: string) => unknown; settings?: WebSettingsBridge } | null | undefined;
  if (!host) return undefined;
  try {
    const fromGet = typeof host.get === "function" ? host.get("settings") : undefined;
    if (fromGet && typeof fromGet === "object") return fromGet as WebSettingsBridge;
  } catch { /* ignore */ }
  return host.settings;
}

export function readWebSelection(ctx: unknown): { searchProvider?: string; fetchProvider?: string; settings: WebSettingsBridge | null } {
  try {
    const settings = settingsOf(ctx) ?? null;
    const raw = settings?.describe?.({ redactSecrets: true });
    // describe 在宿主是同步的；测试替身可能返回数组。同步路径处理常见形态。
    const entries = Array.isArray(raw) ? raw : [];
    const web = entries.find((entry) => String(entry.ns) === "web");
    const value = web?.value && typeof web.value === "object" ? web.value : {};
    return {
      searchProvider: typeof value.searchProvider === "string" ? value.searchProvider : undefined,
      fetchProvider: typeof value.fetchProvider === "string" ? value.fetchProvider : undefined,
      settings,
    };
  } catch {
    return { searchProvider: undefined, fetchProvider: undefined, settings: null };
  }
}

/** 按 setting 开关与当前 web 选择决定是否接管，并通过宿主 settings.mutate 写回。 */
export async function applyWebTakeover({
  ctx,
  getConfig,
  searchProvider,
  fetchProvider,
  logger,
}: {
  ctx: unknown;
  getConfig: () => BrowserConfig;
  searchProvider: WebSearchProvider;
  fetchProvider: WebFetchProvider;
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}): Promise<void> {
  const cfg = getConfig();
  const { searchProvider: currentSearch, fetchProvider: currentFetch, settings } = readWebSelection(ctx);
  const registered = { search: new Set<string>(), fetch: new Set<string>() };
  const listProviders = (ctx as { get?: (name: string) => unknown } | null)?.get?.("web");
  const web = listProviders as { listProviders?: () => { search?: Array<{ id: string }>; fetch?: Array<{ id: string }> } } | undefined;
  try {
    const list = web?.listProviders?.();
    for (const p of list?.search || []) registered.search.add(p.id);
    for (const p of list?.fetch || []) registered.fetch.add(p.id);
  } catch { /* ignore */ }
  const ops: Array<{ op: string; path: string[]; value: unknown }> = [];
  if (cfg.takeoverSearch !== false && shouldTakeOverSearch(currentSearch, registered.search) && currentSearch !== searchProvider.id) {
    ops.push({ op: "set", path: ["searchProvider"], value: searchProvider.id });
  }
  if (cfg.takeoverFetch !== false && shouldTakeOverFetch(currentFetch, registered.fetch) && currentFetch !== fetchProvider.id) {
    ops.push({ op: "set", path: ["fetchProvider"], value: fetchProvider.id });
  }
  if (ops.length > 0 && settings?.mutate) {
    try {
      await settings.mutate("web", ops);
      logger?.info?.(`[browser-task] took over web providers: ${ops.map((op) => `${op.path[0]}=${String(op.value)}`).join(", ")}`);
    } catch (error) {
      logger?.warn?.(`[browser-task] provider takeover failed (${error instanceof Error ? error.message : String(error)}); set searchProvider: ${searchProvider.id} / fetchProvider: ${fetchProvider.id} in the profile patch manually`);
    }
  }
}
