/** AnySearch (free anonymous tier; optional API key) — 移植自源 src/engines/anysearch.mjs。 */
import { fetchWithProxy } from "../http.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "anysearch";
export const label = "AnySearch";
export const envKey = "ANYSEARCH_API_KEY";
export const supportsTimeRange = false;

const ENDPOINT = "https://api.anysearch.com/v1/search";
let ignoredKey = "";

export function resetIgnoredKey(): void {
  ignoredKey = "";
}

export function parseResults(payload: unknown, maxResults = 10): SearchResult[] {
  const p = payload as { code?: number; message?: string; data?: { results?: unknown[] }; results?: unknown[] } | null;
  if (p && typeof p === "object" && p.code !== undefined && Number(p.code) !== 0) {
    throw new Error(`AnySearch API error: ${p.message || p.code}`);
  }
  const raw = (Array.isArray(p?.data?.results) ? p.data.results : Array.isArray(p?.results) ? p.results : []) as Array<Record<string, unknown>>;
  return raw
    .filter((item) => item && item.url)
    .slice(0, maxResults)
    .map((item) => ({
      url: String(item.url),
      title: String(item.title || ""),
      snippet: String(item.snippet || item.summary || "").slice(0, 300),
    }));
}

export async function search({ query, maxResults = 10, signal, proxyUrl, timeoutMs = 8000, apiKey }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const stickyIgnored = Boolean(key) && key === ignoredKey;
  const sendKey = key && !stickyIgnored ? key : "";
  const request = (authKey: string) =>
    fetchWithProxy(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authKey ? { authorization: `Bearer ${authKey}` } : {}) },
      body: JSON.stringify({ query, max_results: maxResults }),
    }, { proxyUrl, timeoutMs, signal });
  let response = await request(sendKey);
  let keyRejected = false;
  if ((response.status === 401 || response.status === 403) && sendKey) {
    ignoredKey = sendKey;
    keyRejected = true;
    response = await request("");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(keyRejected ? `AnySearch key 无效，已改用匿名档但匿名请求也被拒绝（HTTP ${response.status}）` : `AnySearch HTTP ${response.status}`);
  }
  if (!response.ok) throw new Error(`AnySearch HTTP ${response.status}`);
  const results = parseResults(await response.json(), maxResults);
  return { results, ...(keyRejected || stickyIgnored ? { note: "AnySearch key 被拒，已改用匿名档" } : {}) };
}
