import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";
import "./chunk-PZ5AY32C.js";

// src/browser/engines/serper.ts
var id = "serper";
var label = "Serper";
var envKey = "SERPER_API_KEY";
var supportsTimeRange = true;
var ENDPOINT = "https://google.serper.dev/search";
var TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };
function parseResults(payload, maxResults = 10) {
  const raw = Array.isArray(payload?.organic) ? payload.organic : [];
  return raw.filter((item) => item && item.link).slice(0, maxResults).map((item) => ({
    url: String(item.link),
    title: String(item.title || ""),
    snippet: String(item.snippet || "").slice(0, 300),
    ...item.date ? { publishedAt: String(item.date) } : {}
  }));
}
async function search({ query, maxResults = 10, timeRange, signal, proxyUrl, timeoutMs = 8e3, apiKey }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Serper 缺少 API Key（凭据引用 SERPER_API_KEY）");
  const body = { q: query, num: maxResults };
  if (timeRange && TBS[timeRange]) body.tbs = TBS[timeRange];
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": key },
    body: JSON.stringify(body)
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Serper HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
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
//# sourceMappingURL=serper-GSB3AKYT.js.map
