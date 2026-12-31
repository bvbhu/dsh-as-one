/** ascii2d — 移植自源 src/image/engines/ascii2d.mjs。 */
import { fetchWithProxy } from "../../http.js";
import { absoluteUrl, htmlText, imageForm, textOf, tidy } from "../../html.js";
import type { ImageCandidate } from "./saucenao.js";

export const id = "ascii2d";
export const label = "ascii2d";
export const needs = "bytes";

const BASE = "https://ascii2d.net";

function cookieHeader(response: Response): string {
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  return raw.map((entry) => String(entry).split(";")[0]).filter(Boolean).join("; ");
}

function blocksOf(html: string): string[] {
  const byItem = String(html).split(/<div class="item-box"[^>]*>/i).slice(1);
  if (byItem.length > 0) return byItem;
  return String(html).split(/<div class="detail-box[^"]*"[^>]*>/i).slice(1);
}

export function parseResults(html: string): ImageCandidate[] {
  const results: ImageCandidate[] = [];
  for (const block of blocksOf(html)) {
    const external = [...block.matchAll(/href="(https?:\/\/(?!ascii2d\.net)[^"]+)"/gi)]
      .map((match) => absoluteUrl(match[1], BASE))
      .filter((url) => !/\/\.css|\.js$|favicon/i.test(url));
    const text = tidy(htmlText(block), 200);
    const similarity = /(\d+(?:\.\d+)?)\s*%/i.exec(text);
    const thumb = /<img[^>]*\bsrc="([^"]+)"/i.exec(block);
    const source = external.find((url) => /pixiv|twitter|x\.com|danbooru|yande|gelbooru|sakugabooru|anime-pictures|pawoo|seiga|nico/i.test(url)) || external[0] || "";
    if (!source && !text) continue;
    results.push({
      score: similarity ? Number(similarity[1]) : null,
      scoreKind: similarity ? "similarity" : "none",
      title: "",
      work: "",
      characters: "",
      author: "",
      tags: "",
      source,
      links: external.filter((url) => url !== source).slice(0, 3),
      thumbnail: thumb ? absoluteUrl(thumb[1], BASE) : "",
      evidence: text,
    });
  }
  return results;
}

export async function search({ image, timeoutMs, proxyUrl, signal }: {
  image: { bytes: Buffer; mime: string; filename?: string };
  timeoutMs?: number;
  proxyUrl?: string;
  signal?: AbortSignal;
}): Promise<{ results: ImageCandidate[]; note?: string }> {
  const landing = await fetchWithProxy(`${BASE}/`, { method: "GET" }, { timeoutMs, proxyUrl, signal });
  const cookie = cookieHeader(landing);
  if (!cookie) throw new Error("ascii2d 未下发 cookie（被墙或站点改版）");
  let lastError: unknown;
  for (const mode of ["color", "feature"]) {
    try {
      const extra: Array<[string, string]> = mode === "feature" ? [["search", "search"]] : [];
      const response = await fetchWithProxy(`${BASE}/search/file`, {
        method: "POST",
        body: imageForm(image, { field: "file", extra }),
        headers: { referer: `${BASE}/`, cookie },
      }, { timeoutMs, proxyUrl, signal });
      if (response.status === 403) {
        lastError = new Error("ascii2d 返回 403（需要浏览器级会话）");
        continue;
      }
      if (!response.ok) {
        lastError = new Error(`ascii2d HTTP ${response.status}`);
        continue;
      }
      const results = parseResults(await textOf(response));
      if (results.length > 0) return { results, note: `mode: ${mode}` };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("ascii2d 没有返回可用结果");
}
