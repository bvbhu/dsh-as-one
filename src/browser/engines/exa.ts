/** Exa search API — 移植自源 src/engines/exa.mjs。 */
import { fetchWithProxy } from "../http.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "exa";
export const label = "Exa";
export const envKey = "EXA_API_KEY";
export const supportsTimeRange = false;

const ENDPOINT = "https://api.exa.ai/search";

function firstText(item: Record<string, unknown>): string {
  if (Array.isArray(item?.highlights) && item.highlights.length) return String(item.highlights[0]);
  return String(item?.summary || item?.text || "");
}

export function parseResults(payload: unknown, maxResults = 10): SearchResult[] {
  const raw = Array.isArray((payload as { results?: unknown[] } | null)?.results)
    ? (payload as { results: Array<Record<string, unknown>> }).results : [];
  return raw.filter((item) => item && item.url).slice(0, maxResults).map((item) => ({
    url: String(item.url),
    title: String(item.title || ""),
    snippet: firstText(item).slice(0, 300),
    ...(item.publishedDate ? { publishedAt: String(item.publishedDate) } : {}),
  }));
}

export async function search({ query, maxResults = 10, signal, proxyUrl, timeoutMs = 8000, apiKey }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Exa 缺少 API Key（凭据引用 EXA_API_KEY）");
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({ query, numResults: maxResults, type: "auto", contents: { highlights: true } }),
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Exa HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
  }
  return { results: parseResults(await response.json(), maxResults) };
}
