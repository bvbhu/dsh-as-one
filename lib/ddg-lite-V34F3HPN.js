import {
  decodeEntities,
  htmlText
} from "./chunk-JPI3MTNC.js";
import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";
import "./chunk-PZ5AY32C.js";

// src/browser/engines/ddg-lite.ts
var id = "ddg-lite";
var label = "DuckDuckGo Lite";
var envKey = "";
var supportsTimeRange = true;
var ENDPOINT = "https://lite.duckduckgo.com/lite/";
var TIME = { day: "d", week: "w", month: "m", year: "y" };
function clean(value) {
  return decodeEntities(htmlText(value)).replace(/\s+/g, " ").trim();
}
function extractDdgUrl(href) {
  const raw = String(href || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw, "https://lite.duckduckgo.com");
    const target = url.searchParams.get("uddg");
    if (target) return target;
    if (/^https?:/i.test(raw)) return raw;
    if (raw.startsWith("//")) return `https:${raw}`;
    return url.toString();
  } catch {
    return "";
  }
}
function parseResults(html, maxResults = 10) {
  const text = String(html || "");
  const linkRe = /<a[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
  const links = [];
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    const href = /href=["']([^"']+)["']/i.exec(m[0])?.[1] || "";
    links.push({ href, title: clean(m[1]) });
  }
  const snippets = [];
  while ((m = snippetRe.exec(text)) !== null) snippets.push(clean(m[1]));
  const results = [];
  for (let i = 0; i < links.length && results.length < maxResults; i += 1) {
    const url = extractDdgUrl(links[i].href);
    if (!/^https?:\/\//i.test(url)) continue;
    results.push({ url, title: links[i].title, snippet: snippets[i] || "" });
  }
  return results;
}
async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8e3 }) {
  const params = new URLSearchParams({ q: query, kl: "wt-wt" });
  if (timeRange && TIME[timeRange]) params.set("df", TIME[timeRange]);
  const response = await fetchWithProxy(`${ENDPOINT}?${params}`, {
    method: "GET",
    headers: { accept: "text/html,application/xhtml+xml", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" }
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) throw new Error(`DuckDuckGo Lite HTTP ${response.status}`);
  return { results: parseResults(await response.text(), maxResults) };
}
export {
  envKey,
  extractDdgUrl,
  id,
  label,
  parseResults,
  search,
  supportsTimeRange
};
//# sourceMappingURL=ddg-lite-V34F3HPN.js.map
