/** SauceNAO — 移植自源 src/image/engines/saucenao.mjs。 */
import { fetchWithProxy } from "../../http.js";
import { absoluteUrl, imageForm, jsonOf, textOf, tidy } from "../../html.js";
import type { ImagePayload } from "../../html.js";

export const id = "saucenao";
export const label = "SauceNAO";
export const needs = "bytes";

const ENDPOINT = "https://saucenao.com/search.php";
const TITLE_LIMIT = 110;

export interface ImageCandidate {
  score: number | null;
  scoreKind: string;
  title: string;
  work: string;
  characters: string;
  author: string;
  tags?: string;
  source: string;
  links: string[];
  thumbnail: string;
  evidence: string;
}

function externalUrl(value: unknown): string {
  const text = String(value || "").trim();
  return /^https?:\/\//i.test(text) ? text : "";
}

export function parseJsonResults(payload: unknown): ImageCandidate[] {
  const results: ImageCandidate[] = [];
  const list = Array.isArray((payload as { results?: unknown[] } | null)?.results)
    ? (payload as { results: Array<Record<string, unknown>> }).results : [];
  for (const entry of list) {
    const header = (entry?.header && typeof entry.header === "object" ? entry.header : {}) as Record<string, unknown>;
    const data = (entry?.data && typeof entry.data === "object" ? entry.data : {}) as Record<string, unknown>;
    const similarity = Number(header.similarity);
    const urls = (Array.isArray(data.ext_urls) ? data.ext_urls : []).map(externalUrl).filter(Boolean);
    const source = urls[0] || externalUrl(data.source) || "";
    const characters = [data.characters, data.character].filter(Boolean).join(", ");
    results.push({
      score: Number.isFinite(similarity) ? similarity : null,
      scoreKind: "similarity",
      title: tidy(data.title || data.jp_name || header.index_name || "", TITLE_LIMIT),
      work: tidy(data.material || data.work || "", TITLE_LIMIT),
      characters: tidy(characters, 120),
      author: tidy(data.author_name || data.member_name || "", 80),
      source,
      links: urls.slice(1, 4),
      thumbnail: externalUrl(header.thumbnail) || "",
      evidence: tidy(header.index_name ? `index: ${header.index_name}` : "", 80),
    });
  }
  return results;
}

function parseColumnPairs(block: string): Record<string, string> {
  const pairs: Record<string, string> = {};
  const pattern = /<strong>\s*([^<]{1,40}?)\s*:\s*<\/strong>\s*([^<]{0,200})/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(block)) !== null) {
    const key = tidy(match[1], 40).replace(/\s+/g, " ").trim();
    const value = tidy(match[2], 200).trim();
    if (key && !pairs[key]) pairs[key] = value;
  }
  return pairs;
}

/** HTML path: one `<div class="result hidden">` block per hit. */
export function parseHtmlResults(html: string): ImageCandidate[] {
  const blocks = String(html).split(/<div class="result(?: hidden|)"[^>]*>/i).slice(1);
  const results: ImageCandidate[] = [];
  for (const block of blocks) {
    const similarity = /class="resultsimilarityinfo"[^>]*>\s*([\d.]+)\s*%/i.exec(block);
    const titleMatch = /class="resulttitle"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const column = /class="resultcontentcolumn"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const pairs = parseColumnPairs(column ? column[1] : block);
    const characters = pairs["Characters"] || pairs["Character"] || pairs["角色"] || pairs["Char"] || "";
    const work = pairs["Material"] || pairs["Copyright"] || pairs["作品"] || pairs["Series"] || "";
    const author = pairs["Author"] || pairs["Member"] || pairs["Creator"] || "";
    const columnLinks = column ? [...column[1].matchAll(/href="([^"]+)"/gi)].map((match) => absoluteUrl(match[1], "https://saucenao.com/")) : [];
    const contentLinks = columnLinks.filter((url) => url && !/saucenao\.com|img\d*\.saucenao\.com/i.test(url));
    const miscLinks = [...block.matchAll(/href="(https?:\/\/(?:anidb|myanimelist|anilist|imdb|themoviedb)[^"]*)"/gi)].map((match) => absoluteUrl(match[1], "https://saucenao.com/"));
    const thumbnail = /data-src="(https?:\/\/[^"]+)"/i.exec(block);
    const indexName = /title="Index #\d+: ([^"(-]+)/i.exec(block);
    const score = similarity ? Number(similarity[1]) : null;
    const title = titleMatch ? tidy(titleMatch[1], TITLE_LIMIT) : "";
    if (score === null && !title && contentLinks.length === 0) continue;
    results.push({
      score: Number.isFinite(score) ? score : null,
      scoreKind: "similarity",
      title,
      work: tidy(work, TITLE_LIMIT),
      characters: tidy(characters, 120),
      author: tidy(author, 80),
      source: contentLinks[0] || miscLinks[0] || "",
      links: [...contentLinks.slice(1), ...miscLinks].slice(0, 4),
      thumbnail: thumbnail ? thumbnail[1] : "",
      evidence: indexName ? `index: ${indexName[1].trim()}` : "",
    });
  }
  return results;
}

export async function search({ image, apiKey, timeoutMs, proxyUrl, signal }: {
  image: ImagePayload & { bytes: Buffer; mime: string; filename?: string };
  apiKey?: string;
  timeoutMs?: number;
  proxyUrl?: string;
  signal?: AbortSignal;
}): Promise<{ results: ImageCandidate[]; note?: string }> {
  const extra: Array<[string, string]> = [["db", "999"], ["numres", "15"]];
  if (apiKey) {
    extra.push(["output_type", "2"], ["api_key", apiKey]);
    const response = await fetchWithProxy(ENDPOINT, { method: "POST", body: imageForm(image, { field: "file", extra }), headers: { referer: "https://saucenao.com/" } }, { timeoutMs, proxyUrl, signal });
    if (response.status === 429) throw new Error("SauceNAO 限流（HTTP 429），稍后再试或配置 API key");
    if (!response.ok) throw new Error(`SauceNAO HTTP ${response.status}`);
    const payload = await jsonOf(response);
    const status = Number((payload?.header as { status?: unknown } | undefined)?.status);
    if (Number.isFinite(status) && status < 0) throw new Error(`SauceNAO 拒绝请求（status ${status}）`);
    return { results: parseJsonResults(payload), note: "via SauceNAO API" };
  }
  const response = await fetchWithProxy(ENDPOINT, { method: "POST", body: imageForm(image, { field: "file", extra }), headers: { referer: "https://saucenao.com/" } }, { timeoutMs, proxyUrl, signal });
  if (response.status === 429) throw new Error("SauceNAO 匿名接口限流（HTTP 429），稍后重试或配置 API key");
  if (!response.ok) throw new Error(`SauceNAO HTTP ${response.status}`);
  const results = parseHtmlResults(await textOf(response));
  return { results, note: results.length === 0 ? "没有命中；匿名接口限流时可能只返回空" : "anonymous HTML endpoint" };
}
