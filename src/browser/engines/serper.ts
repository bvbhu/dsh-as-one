/** Serper.dev Google SERP API — 移植自源 src/engines/serper.mjs。 */
import { fetchWithProxy } from "../http.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "serper";
export const label = "Serper";
export const envKey = "SERPER_API_KEY";
export const supportsTimeRange = true;

const ENDPOINT = "https://google.serper.dev/search";
const TBS: Record<string, string> = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };

export function parseResults(payload: unknown, maxResults = 10): SearchResult[] {
  const raw = Array.isArray((payload as { organic?: unknown[] } | null)?.organic)
    ? (payload as { organic: Array<Record<string, unknown>> }).organic : [];
  return raw.filter((item) => item && item.link).slice(0, maxResults).map((item) => ({
    url: String(item.link),
    title: String(item.title || ""),
    snippet: String(item.snippet || "").slice(0, 300),
    ...(item.date ? { publishedAt: String(item.date) } : {}),
  }));
}

export async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8000, apiKey }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Serper 缺少 API Key（凭据引用 SERPER_API_KEY）");
  const body: Record<string, unknown> = { q: query, num: maxResults };
  if (timeRange && TBS[timeRange]) body.tbs = TBS[timeRange];
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": key },
    body: JSON.stringify(body),
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Serper HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
  }
  return { results: parseResults(await response.json(), maxResults) };
}
