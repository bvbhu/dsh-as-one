import {
  fetchWithProxy
} from "./chunk-MYJY7K5E.js";

// src/browser/engines/anysearch.ts
var id = "anysearch";
var label = "AnySearch";
var envKey = "ANYSEARCH_API_KEY";
var supportsTimeRange = false;
var ENDPOINT = "https://api.anysearch.com/v1/search";
var ignoredKey = "";
function resetIgnoredKey() {
  ignoredKey = "";
}
function parseResults(payload, maxResults = 10) {
  const p = payload;
  if (p && typeof p === "object" && p.code !== void 0 && Number(p.code) !== 0) {
    throw new Error(`AnySearch API error: ${p.message || p.code}`);
  }
  const raw = Array.isArray(p?.data?.results) ? p.data.results : Array.isArray(p?.results) ? p.results : [];
  return raw.filter((item) => item && item.url).slice(0, maxResults).map((item) => ({
    url: String(item.url),
    title: String(item.title || ""),
    snippet: String(item.snippet || item.summary || "").slice(0, 300)
  }));
}
async function search({ query, maxResults = 10, signal, proxyUrl, timeoutMs = 8e3, apiKey }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const stickyIgnored = Boolean(key) && key === ignoredKey;
  const sendKey = key && !stickyIgnored ? key : "";
  const request = (authKey) => fetchWithProxy(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", ...authKey ? { authorization: `Bearer ${authKey}` } : {} },
    body: JSON.stringify({ query, max_results: maxResults })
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
  return { results, ...keyRejected || stickyIgnored ? { note: "AnySearch key 被拒，已改用匿名档" } : {} };
}

export {
  id,
  label,
  envKey,
  supportsTimeRange,
  resetIgnoredKey,
  parseResults,
  search
};
//# sourceMappingURL=chunk-LDJZSUAO.js.map
