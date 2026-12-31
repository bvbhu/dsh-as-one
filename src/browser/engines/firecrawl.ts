/** Firecrawl search API — 移植自源 src/engines/firecrawl.mjs。 */
import { fetchWithProxy } from "../http.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "firecrawl";
export const label = "Firecrawl";
export const envKey = "FIRECRAWL_API_KEY";
export const supportsTimeRange = true;

const ENDPOINT = "https://api.firecrawl.dev/v2/search";
const TBS: Record<string, string> = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };

export function parseResults(payload: unknown, maxResults = 10): SearchResult[] {
  const data = (payload as { data?: unknown } | null)?.data;
  const raw = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { web?: unknown[] }).web)
      ? (data as { web: unknown[] }).web
      : [];
  return (raw as Array<Record<string, unknown>>)
    .filter((item) => item && item.url)
    .slice(0, maxResults)
    .map((item) => ({
      url: String(item.url),
      title: String(item.title || ""),
      snippet: String(item.description || item.snippet || "").slice(0, 300),
    }));
}

export async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8000, apiKey }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Firecrawl 缺少 API Key（凭据引用 FIRECRAWL_API_KEY）");
  const body: Record<string, unknown> = { query, limit: maxResults };
  if (timeRange && TBS[timeRange]) body.tbs = TBS[timeRange];
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Firecrawl HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
  }
  return { results: parseResults(await response.json(), maxResults) };
}
