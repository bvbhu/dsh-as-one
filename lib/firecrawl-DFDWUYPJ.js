import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";
import "./chunk-PZ5AY32C.js";

// src/browser/engines/firecrawl.ts
var id = "firecrawl";
var label = "Firecrawl";
var envKey = "FIRECRAWL_API_KEY";
var supportsTimeRange = true;
var ENDPOINT = "https://api.firecrawl.dev/v2/search";
var TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };
function parseResults(payload, maxResults = 10) {
  const data = payload?.data;
  const raw = Array.isArray(data) ? data : data && typeof data === "object" && Array.isArray(data.web) ? data.web : [];
  return raw.filter((item) => item && item.url).slice(0, maxResults).map((item) => ({
    url: String(item.url),
    title: String(item.title || ""),
    snippet: String(item.description || item.snippet || "").slice(0, 300)
  }));
}
async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8e3, apiKey }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Firecrawl 缺少 API Key（凭据引用 FIRECRAWL_API_KEY）");
  const body = { query, limit: maxResults };
  if (timeRange && TBS[timeRange]) body.tbs = TBS[timeRange];
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body)
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Firecrawl HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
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
//# sourceMappingURL=firecrawl-DFDWUYPJ.js.map
