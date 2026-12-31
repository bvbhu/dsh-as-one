/** Bing HTML SERP (keyless) — 移植自源 src/engines/bing.mjs。 */
import { fetchWithProxy } from "../http.js";
import { decodeEntities, htmlText } from "../html.js";
import type { EngineSearchArgs, EngineSearchOutcome, SearchResult } from "./types.js";

export const id = "bing";
export const label = "Bing";
export const envKey = "";
export const supportsTimeRange = true;

const ENDPOINT = "https://www.bing.com/search";
const FRESHNESS: Record<string, string> = { day: "Day", week: "Week", month: "Month", year: "Year" };

function clean(value: string): string {
  return decodeEntities(htmlText(value)).replace(/\s+/g, " ").trim();
}

function extractBingUrl(href: string): string {
  const raw = String(href || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw, "https://www.bing.com");
    const target = url.searchParams.get("u");
    if (url.hostname.endsWith("bing.com") && target) {
      const encoded = target.startsWith("a1") ? target.slice(2) : target;
      try {
        const decoded = Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        if (/^https?:\/\//i.test(decoded)) return decoded;
      } catch { /* fall through */ }
    }
    if (/^https?:/i.test(raw)) return raw;
    return "";
  } catch {
    return "";
  }
}

export function parseResults(html: string, maxResults = 10): SearchResult[] {
  const text = String(html || "");
  const blocks = text.match(/<li[^>]*class=["'][^"']*b_algo[^"']*["'][\s\S]*?<\/li>/gi) || [];
  const results: SearchResult[] = [];
  for (const block of blocks) {
    if (results.length >= maxResults) break;
    const heading = /<h2[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(block);
    if (!heading) continue;
    const url = extractBingUrl(heading[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      || /<div[^>]*class=["'][^"']*b_caption[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(block);
    results.push({ url, title: clean(heading[2]), snippet: snippetMatch ? clean(snippetMatch[1]) : "" });
  }
  return results;
}

export async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8000, bingMarket = "zh-CN" }: EngineSearchArgs): Promise<EngineSearchOutcome> {
  const params = new URLSearchParams({ q: query, count: String(Math.max(10, maxResults)), mkt: bingMarket });
  if (timeRange && FRESHNESS[timeRange]) params.set("filters", `ex1%3a"ez5_${FRESHNESS[timeRange]}"`);
  const response = await fetchWithProxy(`${ENDPOINT}?${params}`, {
    method: "GET",
    headers: { accept: "text/html,application/xhtml+xml", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) throw new Error(`Bing HTTP ${response.status}`);
  return { results: parseResults(await response.text(), maxResults) };
}
