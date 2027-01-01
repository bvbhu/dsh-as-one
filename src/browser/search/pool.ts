/**
 * Search pool — 移植自源插件 `src/search/pool.mjs`。
 *
 * 并发跑选中的免费免绑卡引擎、规范化去重、按 fallbackOrder 回退、失败引擎冷却。
 * 模型可见输出严格是核心契约 `{ sources, truncated }`，诊断只进日志。
 * 2027-01-01 用户定案：移除所有付费 / 需绑卡引擎，不再使用付费兜底。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEngine } from "../engines/registry.js";
import { resetIgnoredKey } from "../engines/anysearch.js";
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
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}

export function createSearchPool({ getConfig, logger }: SearchPoolDeps) {
  const cooldowns = new Map<string, number>();
  const stats = { calls: 0 };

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
    const mod = await loadEngine(engineId);
    if (!mod) return { id: engineId, results: [] as SearchResult[], error: "引擎未实现", ms: 0 };
    // 仅保留免 key 引擎；anysearch 的可选 key 也不再读，避免误绑付费服务。
    try {
      const outcome = await mod.search({ query, maxResults, timeRange, signal, proxyUrl, timeoutMs, bingMarket });
      const results = Array.isArray(outcome?.results) ? outcome.results : [];
      return { id: engineId, results, note: outcome?.note, ms: Date.now() - started };
    } catch (error) {
      const cls = classifyError(error);
      cool(engineId, cls);
      return { id: engineId, results: [] as SearchResult[], error: String((error as Error)?.message || error).slice(0, 200), cls, ms: Date.now() - started };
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
        return { sources: hit.sources, truncated: hit.truncated, diagnostics: { cached: true, engines: [] } };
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
        if (!config.engines.includes(id)) continue;
        await runEngine(id);
        merged = mergeResults(perEngineResults, limit, config.blockedDomains);
        if (merged.length > 0) break;
      }
    }

    const sources = toCoreSources(merged);
    const truncated = merged.length >= limit;
    const diagnostics = { cached: false, elapsedMs: Date.now() - startedAt, engines: reports };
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
