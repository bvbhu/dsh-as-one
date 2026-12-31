import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";
import "./chunk-PZ5AY32C.js";

// src/browser/engines/deepseek-search.ts
var id = "deepseek-search";
var label = "DeepSeek Search API";
var envKey = "DEEPSEEK_API_KEY";
var supportsTimeRange = true;
var ENDPOINT = "https://api.deepseek.com/v1/tools/search";
var OPERATOR_DATE = { day: 1, week: 7, month: 31, year: 366 };
function withDateOperator(query, timeRange) {
  const days = timeRange ? OPERATOR_DATE[timeRange] : void 0;
  if (!days) return query;
  const date = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  return `${query} after:${date}`;
}
function parseResults(payload, maxResults = 10) {
  const list = Array.isArray(payload?.results) ? payload.results : [];
  return list.slice(0, maxResults).map((item) => ({
    url: String(item.url || ""),
    title: String(item.title || ""),
    snippet: String(item.snippet || ""),
    ...item.summary ? { summary: String(item.summary) } : {},
    ...item.date ? { publishedAt: String(item.date) } : {},
    ...Number.isFinite(item.rerank_score) ? { score: Number(item.rerank_score) } : {}
  })).filter((item) => item.url);
}
async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 15e3, apiKey }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("DEEPSEEK_API_KEY 未配置");
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ type: "text", query: withDateOperator(query, timeRange), count: Math.min(50, Math.max(1, maxResults)), need_content: false })
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`DeepSeek Search HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ""}`);
  }
  return { results: parseResults(await response.json(), maxResults) };
}
export {
  ENDPOINT,
  envKey,
  id,
  label,
  parseResults,
  search,
  supportsTimeRange
};
//# sourceMappingURL=deepseek-search-4W4MVMKX.js.map
