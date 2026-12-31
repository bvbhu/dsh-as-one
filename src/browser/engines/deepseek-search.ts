/** DeepSeek Search API (official, billed) — 移植自源 src/engines/deepseek-search.mjs。 */
import { fetchWithProxy } from "../http.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "deepseek-search";
export const label = "DeepSeek Search API";
export const envKey = "DEEPSEEK_API_KEY";
export const supportsTimeRange = true;

export const ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const OPERATOR_DATE: Record<string, number> = { day: 1, week: 7, month: 31, year: 366 };

function withDateOperator(query: string, timeRange?: string): string {
  const days = timeRange ? OPERATOR_DATE[timeRange] : undefined;
  if (!days) return query;
  const date = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  return `${query} after:${date}`;
}

export function parseResults(payload: unknown, maxResults = 10): SearchResult[] {
  const list = Array.isArray((payload as { results?: unknown[] } | null)?.results)
    ? (payload as { results: Array<Record<string, unknown>> }).results : [];
  return list.slice(0, maxResults).map((item) => ({
    url: String(item.url || ""),
    title: String(item.title || ""),
    snippet: String(item.snippet || ""),
    ...(item.summary ? { summary: String(item.summary) } : {}),
    ...(item.date ? { publishedAt: String(item.date) } : {}),
    ...(Number.isFinite(item.rerank_score) ? { score: Number(item.rerank_score) } : {}),
  })).filter((item) => item.url);
}

export async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 15000, apiKey }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("DEEPSEEK_API_KEY 未配置");
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ type: "text", query: withDateOperator(query, timeRange), count: Math.min(50, Math.max(1, maxResults)), need_content: false }),
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`DeepSeek Search HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ""}`);
  }
  return { results: parseResults(await response.json(), maxResults) };
}
