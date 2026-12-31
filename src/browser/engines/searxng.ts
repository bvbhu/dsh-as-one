/** SearXNG public instances (keyless HTML SERP) — 移植自源 src/engines/searxng.mjs。 */
import { fetchWithProxy } from "../http.js";
import { decodeEntities, htmlText } from "../html.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "searxng";
export const label = "SearXNG";
export const envKey = "";
export const supportsTimeRange = true;

export const INSTANCES = [
  "https://searx.be",
  "https://search.inetol.net",
  "https://priv.au",
  "https://searx.tiekoetter.com",
];

function clean(value: string): string {
  return decodeEntities(htmlText(value)).replace(/\s+/g, " ").trim();
}

export function parseResults(html: string, maxResults = 10): SearchResult[] {
  const text = String(html || "");
  const articles = text.match(/<article[^>]*class=["'][^"']*result[^"']*["'][\s\S]*?<\/article>/gi) || [];
  const results: SearchResult[] = [];
  for (const article of articles) {
    if (results.length >= maxResults) break;
    const link = /<h3[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h3>/i.exec(article);
    if (!link) continue;
    if (!/^https?:\/\//i.test(link[1])) continue;
    const snippet = /<p[^>]*class=["'][^"']*content[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(article);
    results.push({ url: link[1], title: clean(link[2]), snippet: snippet ? clean(snippet[1]) : "" });
  }
  return results;
}

export async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8000 }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const errors: string[] = [];
  const perInstance = Math.max(1500, Math.floor(timeoutMs / INSTANCES.length));
  for (const base of INSTANCES) {
    try {
      const params = new URLSearchParams({ q: query });
      if (timeRange) params.set("time_range", timeRange);
      const response = await fetchWithProxy(`${base}/search?${params}`, {
        method: "GET",
        headers: { accept: "text/html,application/xhtml+xml", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
      }, { proxyUrl, timeoutMs: perInstance, signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const results = parseResults(await response.text(), maxResults);
      if (results.length > 0) return { results, note: `instance ${base}` };
      errors.push(`${base}: 0 条`);
    } catch (error) {
      errors.push(`${base}: ${error instanceof Error ? error.message : String(error)}`);
      if (signal?.aborted) throw error;
    }
  }
  throw new Error(`SearXNG 实例均不可用（${errors.slice(0, 2).join("; ")}）`);
}
