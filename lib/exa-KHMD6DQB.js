import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";
import "./chunk-PZ5AY32C.js";

// src/browser/engines/exa.ts
var id = "exa";
var label = "Exa";
var envKey = "EXA_API_KEY";
var supportsTimeRange = false;
var ENDPOINT = "https://api.exa.ai/search";
function firstText(item) {
  if (Array.isArray(item?.highlights) && item.highlights.length) return String(item.highlights[0]);
  return String(item?.summary || item?.text || "");
}
function parseResults(payload, maxResults = 10) {
  const raw = Array.isArray(payload?.results) ? payload.results : [];
  return raw.filter((item) => item && item.url).slice(0, maxResults).map((item) => ({
    url: String(item.url),
    title: String(item.title || ""),
    snippet: firstText(item).slice(0, 300),
    ...item.publishedDate ? { publishedAt: String(item.publishedDate) } : {}
  }));
}
async function search({ query, maxResults = 10, signal, proxyUrl, timeoutMs = 8e3, apiKey }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("Exa 缺少 API Key（凭据引用 EXA_API_KEY）");
  const response = await fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({ query, numResults: maxResults, type: "auto", contents: { highlights: true } })
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Exa HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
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
//# sourceMappingURL=exa-KHMD6DQB.js.map
