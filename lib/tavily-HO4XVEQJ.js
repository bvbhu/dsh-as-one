import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";
import "./chunk-PZ5AY32C.js";

// src/browser/engines/tavily.ts
var id = "tavily";
var label = "Tavily";
var envKey = "TAVILY_API_KEY";
var supportsTimeRange = true;
var ENDPOINT = "https://api.tavily.com/search";
var TIME_RANGE = /* @__PURE__ */ new Set(["day", "week", "month", "year"]);
function parseResults(payload, maxResults = 10) {
  const raw = Array.isArray(payload?.results) ? payload.results : [];
  return raw.filter((item) => item && item.url).slice(0, maxResults).map((item) => ({
    url: String(item.url),
    title: String(item.title || ""),
    snippet: String(item.content || item.snippet || "").slice(0, 300)
  }));
}
async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8e3, apiKey }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Tavily 缺少 API Key（凭据引用 TAVILY_API_KEY）");
  const body = { query, max_results: maxResults, search_depth: "basic" };
  if (timeRange && TIME_RANGE.has(timeRange)) body.time_range = timeRange;
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body)
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Tavily HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
  }
  return { results: parseResults(await response.json(), maxResults) };
}
export {
  envKey,
  id,
  label,
  parseResults,
  search,
  supportsTimeRange
};
//# sourceMappingURL=tavily-HO4XVEQJ.js.map
