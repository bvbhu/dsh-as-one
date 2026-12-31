/**
 * Search pool — 移植自源插件 `src/search/pool.mjs`。
 *
 * 并发跑选中的引擎、规范化去重、按 fallbackOrder 回退、失败引擎冷却，
 * 并按 deepseekSearch 开关让决策模型决定是否补一次付费 DeepSeek Search。
 * 模型可见输出严格是核心契约 `{ sources, truncated }`，诊断只进日志。
 * 所有搜索 API Key 从 DSH 凭据中心读取（dsh-credentials.ts），不落日志。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineMeta, loadEngine } from "../engines/registry.js";
import { resetIgnoredKey } from "../engines/anysearch.js";
import { resolveKey, resolveKeys } from "../dsh-credentials.js";
import type { BrowserConfig } from "../config.js";
import type { SearchResult } from "../engines/types.js";

const COOLDOWN_MS: Record<string, number> = {
  auth: 10 * 60 * 1000,
  quota: 10 * 60 * 1000,
  "bot-wall": 5 * 60 * 1000,
  transient: 30 * 1000,
  "invalid-response": 60 * 1000,
  unknown: 60 * 1000,
};

const JUNK_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref", "referrer", "fbclid", "gclid"];

export interface MergedSource extends SearchResult {
  engines: string[];
}

export function normalizeUrl(raw: string): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    url.hash = "";
    for (const name of JUNK_PARAMS) url.searchParams.delete(name);
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    return value.toLowerCase();
  }
}

export function mergeResults(perEngine: Array<{ engine: string; results: SearchResult[] }>, maxResults: number, blockedDomains: string[] = []): MergedSource[] {
  const merged = new Map<string, MergedSource>();
  for (const { engine, results } of perEngine) {
    for (const item of results || []) {
      const key = normalizeUrl(item.url);
      if (!key) continue;
      let host = "";
      try { host = new URL(item.url).hostname.toLowerCase().replace(/^www\./, ""); } catch { /* ignore */ }
      if (blockedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))) continue;
      const existing = merged.get(key);
      if (existing) {
        if (!existing.engines.includes(engine)) existing.engines.push(engine);
        if (!existing.title && item.title) existing.title = item.title;
        if ((!existing.snippet || existing.snippet.length < (item.snippet || "").length) && item.snippet) existing.snippet = item.snippet;
        if (!existing.summary && item.summary) existing.summary = item.summary;
        if (!existing.publishedAt && item.publishedAt) existing.publishedAt = item.publishedAt;
        continue;
      }
      merged.set(key, {
        url: item.url,
        ...(item.title ? { title: String(item.title) } : {}),
        ...(item.snippet ? { snippet: String(item.snippet) } : {}),
        ...(item.summary ? { summary: String(item.summary) } : {}),
        ...(item.publishedAt ? { publishedAt: String(item.publishedAt) } : {}),
        engines: [engine],
      });
    }
  }
  return [...merged.values()].slice(0, Math.max(1, maxResults));
}

/** Strip internal fields, keep exactly the core source fields. */
export function toCoreSources(list: MergedSource[]): SearchResult[] {
  return list.map((item) => ({
    url: item.url,
    ...(item.title ? { title: item.title } : {}),
    ...(item.snippet ? { snippet: item.snippet } : {}),
    ...(item.summary ? { summary: item.summary } : {}),
    ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
  }));
}

export function classifyError(error: unknown): string {
  const err = error as { status?: number; message?: string } | null;
  const status = Number(err?.status || 0);
  const message = String(err?.message || error || "");
  if (status === 401 || status === 403 || /key 无效|unauthorized|forbidden|未配置/i.test(message)) return "auth";
  if (status === 429 || /rate limit|too many|quota|额度/i.test(message)) return "quota";
  if (status === 503 || /bot|captcha|challenge|cloudflare|验证/i.test(message)) return "bot-wall";
  if (/timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket/i.test(message)) return "transient";
  if (/JSON|parse|解析|返回结构/i.test(message)) return "invalid-response";
  return "unknown";
}

/** Query relevance heuristic: does any query token appear in the top results? */
export function looksRelevant(query: string, results: SearchResult[]): boolean {
  const text = results.slice(0, 3).map((r) => `${r.title || ""} ${r.snippet || ""} ${r.url || ""}`).join(" ").toLowerCase();
  if (!text.trim()) return false;
  const q = String(query || "").toLowerCase();
  const tokens = new Set<string>();
  for (const word of q.match(/[a-z0-9]{2,}/g) || []) tokens.add(word);
  const cjk = q.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjk) {
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  if (tokens.size === 0) return true;
  for (const token of tokens) if (text.includes(token)) return true;
  return false;
}

function cachePath(root: string): string {
  return join(root, "search-cache.json");
}

function readCache(root: string): { entries: Record<string, { at: number; sources: SearchResult[]; truncated: boolean }> } {
  try {
    const data = JSON.parse(readFileSync(cachePath(root), "utf8")) as { entries?: Record<string, unknown> };
    return data && typeof data === "object" && data.entries && typeof data.entries === "object"
      ? data as { entries: Record<string, { at: number; sources: SearchResult[]; truncated: boolean }> }
      : { entries: {} };
  } catch {
    return { entries: {} };
  }
}

function writeCache(root: string, cache: unknown): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(cachePath(root), JSON.stringify(cache), "utf8");
}

function cacheKey({ query, engines, maxResults, timeRange }: { query: string; engines: string[]; maxResults: number; timeRange?: string }): string {
  return JSON.stringify([String(query).trim().toLowerCase(), [...engines].sort(), maxResults, timeRange || ""]);
}

export function clearSearchCache(root: string): void {
  try {
    if (existsSync(cachePath(root))) writeFileSync(cachePath(root), JSON.stringify({ entries: {} }), "utf8");
  } catch { /* ignore */ }
}

export interface SearchPoolDeps {
  getConfig: () => BrowserConfig;
  /** DSH 宿主 ctx（提供 credentials 服务） */
  ctx?: unknown;
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  getDecision?: () => Promise<{ ask: (args: { state: string; questions: Record<string, unknown> }) => Promise<{ answers: Record<string, Record<string, unknown>> }> } | null>;
}

export function createSearchPool({ getConfig, ctx, logger, getDecision }: SearchPoolDeps) {
  const cooldowns = new Map<string, number>();
  const stats = { paidSearches: 0, calls: 0 };

  function isCooling(engine: string): boolean {
    const until = cooldowns.get(engine);
    if (!until) return false;
    if (Date.now() < until) return true;
    cooldowns.delete(engine);
    return false;
  }

  function cool(engine: string, cls: string): void {
    const ms = COOLDOWN_MS[cls] || COOLDOWN_MS.unknown;
    cooldowns.set(engine, Date.now() + ms);
    logger?.warn?.(`[browser-task] engine ${engine} cooled for ${Math.round(ms / 1000)}s (${cls})`);
  }

  async function runOne(engineId: string, { query, maxResults, timeRange, signal, timeoutMs, proxyUrl, bingMarket }: {
    query: string;
    maxResults: number;
    timeRange?: string;
    signal?: AbortSignal;
    timeoutMs: number;
    proxyUrl: string;
    bingMarket?: string;
  }) {
    const started = Date.now();
    const meta = engineMeta(engineId);
    const mod = await loadEngine(engineId);
    if (!mod) return { id: engineId, results: [] as SearchResult[], error: "引擎未实现", ms: 0 };
    let apiKey = "";
    if (meta.envKey) {
      apiKey = (await resolveKeys(ctx, meta.envKey))[0] || "";
      if (!apiKey) return { id: engineId, results: [] as SearchResult[], skipped: "缺少凭据", ms: 0 };
    }
    try {
      const outcome = await mod.search({ query, maxResults, timeRange, signal, proxyUrl, timeoutMs, apiKey, bingMarket });
      const results = Array.isArray(outcome?.results) ? outcome.results : [];
      return { id: engineId, results, note: outcome?.note, ms: Date.now() - started };
    } catch (error) {
      const cls = classifyError(error);
      cool(engineId, cls);
      return { id: engineId, results: [] as SearchResult[], error: String((error as Error)?.message || error).slice(0, 200), cls, ms: Date.now() - started };
    }
  }

  async function decidePaid({ query, results, config }: { query: string; results: MergedSource[]; config: BrowserConfig }): Promise<boolean> {
    const ds = config.deepseekSearch;
    if (!ds.enabled) return false;
    if (stats.paidSearches >= ds.maxPerCall) return false;
    const key = await resolveKey(ctx, "DEEPSEEK_API_KEY");
    if (!key) return false;
    if (results.length > 0 && looksRelevant(query, results)) return false;
    if (!ds.decideByModel) return true;
    const decision = typeof getDecision === "function" ? await getDecision() : null;
    if (!decision) return false;
    try {
      const answer = await decision.ask({
        state: JSON.stringify({
          query,
          reason: results.length === 0 ? "free engines returned 0 results" : "free results look irrelevant to the query",
          results: results.slice(0, 3).map((r) => ({ title: r.title, snippet: r.snippet, url: r.url })),
        }),
        questions: {
          need_paid: {
            type: "noul",
            instructions: "免费搜索的质量是否不足以回答该查询，需要付费搜索补一次？",
            criteria: { true: "免费结果为空或与查询无关，值得付费补搜一次", false: "免费结果已够用，不需要付费" },
          },
        },
      });
      return Number(answer?.answers?.need_paid?.noul || 0) > 0.6;
    } catch (error) {
      logger?.warn?.(`[browser-task] paid-search decision failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async function run({ query, maxResults, timeRange, engines, signal, useCache = true }: {
    query: string;
    maxResults?: number;
    timeRange?: string;
    engines?: string[];
    signal?: AbortSignal;
    useCache?: boolean;
  }): Promise<{ sources: SearchResult[]; truncated: boolean; diagnostics: Record<string, unknown> }> {
    const config = getConfig();
    stats.calls += 1;
    const limit = Math.min(50, Math.max(1, Number(maxResults) || 10));
    const wanted = (Array.isArray(engines) && engines.length ? engines : config.engines).filter((id) => config.engines.includes(id));
    const key = cacheKey({ query, engines: wanted, maxResults: limit, timeRange });
    if (config.cacheEnabled && useCache) {
      const hit = readCache(config.root).entries[key];
      if (hit && Date.now() - hit.at < config.cacheTtlHours * 3600000) {
        return { sources: hit.sources, truncated: hit.truncated, diagnostics: { cached: true, engines: [], paidSearches: stats.paidSearches } };
      }
    }

    const startedAt = Date.now();
    const budget = config.searchBudgetMs;
    const perEngine = Math.min(config.engineTimeoutMs, budget);
    const opts = { query, maxResults: limit, timeRange, signal, timeoutMs: perEngine, proxyUrl: config.proxyUrl, bingMarket: "zh-CN" };
    const active = wanted.filter((id) => !isCooling(id));
    const reports: Array<Record<string, unknown>> = [];
    const perEngineResults: Array<{ engine: string; results: SearchResult[] }> = [];

    const runEngine = async (id: string): Promise<void> => {
      const report = await runOne(id, opts);
      reports.push({
        id,
        ...(report.skipped ? { skipped: report.skipped } : {}),
        ...(report.error ? { error: report.error } : {}),
        count: report.results.length,
        ms: report.ms,
        ...(report.note ? { note: report.note } : {}),
      });
      if (report.results.length) perEngineResults.push({ engine: id, results: report.results });
    };

    const remaining = (): number => budget - (Date.now() - startedAt);
    await Promise.all(active.map((id) => (remaining() > 500 ? runEngine(id) : Promise.resolve())));

    let merged = mergeResults(perEngineResults, limit, config.blockedDomains);
    if (merged.length === 0) {
      for (const id of config.fallbackOrder) {
        if (remaining() < 1000) break;
        if (wanted.includes(id) || isCooling(id)) continue;
        if (!config.engines.includes(id) && id !== "deepseek-search") continue;
        await runEngine(id);
        merged = mergeResults(perEngineResults, limit, config.blockedDomains);
        if (merged.length > 0) break;
      }
    }

    let paidUsed = false;
    if (await decidePaid({ query, results: merged, config })) {
      const report = await runOne("deepseek-search", { ...opts, timeoutMs: Math.min(20000, Math.max(3000, budget)) });
      reports.push({ id: "deepseek-search", count: report.results.length, ms: report.ms, paid: true, ...(report.error ? { error: report.error } : {}) });
      if (report.results.length) {
        paidUsed = true;
        stats.paidSearches += 1;
        perEngineResults.push({ engine: "deepseek-search", results: report.results });
        merged = mergeResults(perEngineResults, limit, config.blockedDomains);
      }
    }

    const sources = toCoreSources(merged);
    const truncated = merged.length >= limit;
    const diagnostics = { cached: false, elapsedMs: Date.now() - startedAt, engines: reports, paidSearches: stats.paidSearches, paidUsed };
    if (sources.length > 0 && config.cacheEnabled && config.cacheTtlHours > 0) {
      try {
        const cache = readCache(config.root);
        cache.entries[key] = { at: Date.now(), sources, truncated };
        const keys = Object.keys(cache.entries);
        if (keys.length > config.cacheMaxEntries) {
          keys.sort((a, b) => (cache.entries[a].at || 0) - (cache.entries[b].at || 0));
          for (const old of keys.slice(0, keys.length - config.cacheMaxEntries)) delete cache.entries[old];
        }
        writeCache(config.root, cache);
      } catch { /* cache is best-effort */ }
    }
    return { sources, truncated, diagnostics };
  }

  return {
    run,
    resetIgnoredKey,
    stats: () => ({ ...stats }),
    cooldowns: () => [...cooldowns.entries()].map(([id, until]) => ({ id, until })),
  };
}
