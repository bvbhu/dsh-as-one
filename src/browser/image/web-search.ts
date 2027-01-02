/**
 * DSH `web.searchImages` 接管（2027-01-01 用户定案「使用相同的输入和输出，接管新增的以文搜图 / 以图搜图」）。
 *
 * 输入输出严格对齐 DSH v0.4.1-alpha.2 `WebSearchProvider.searchImages`：
 * - 输入 `{ query?, image?: { kind:'url'|'bytes', data?, region? }, maxResults? }`；
 * - 输出 `{ sources: [{ url, title?, image: { url, thumbnailUrl?, originUrl?, alt? } }], truncated }`。
 *
 * 数据源（免 key 优先，减少维护）：
 * - 以文搜图：SearXNG `categories=images` HTML（复用现有公共实例）→ DuckDuckGo Images 兜底；
 * - 以图搜图：复用 as-one 已有的图搜编排（`image/search.ts` 的 runSearch + 现有 bytes/url 引擎），
 *   把 `region` 按 0..1 比例裁成查图区域，再把候选映射成 DSH 的 sources/image 结构。
 *
 * 本模块不依赖 DSH 包类型（as-one 独立安装包），只按相同的结构形状实现；
 * 当前运行 DSH 0.4.0-rc.2 尚无 searchImages 接口，挂上去后升级即可生效。
 */

import { absoluteUrl, decodeEntities, htmlText, jsonOf } from "../html.js";
import { fetchWithProxy } from "../http.js";
import { resolveKey } from "../dsh-credentials.js";
import { INSTANCES } from "../engines/searxng.js";
import { cropRegion } from "./ffmpeg.js";
import { sha256, sniffMime, normalizeImage, MAX_IMAGE_BYTES, type NormalizedImage } from "./input.js";
import { runSearch, type ImageRoundResult } from "./search.js";
import type { BrowserConfig } from "../config.js";
import type { MergedCandidate } from "./search.js";
import type { BskCli } from "../fetch/browser.js";

export interface WebSearchImageRegion {
  readonly xMin: number;
  readonly yMin: number;
  readonly xMax: number;
  readonly yMax: number;
}

export type WebSearchQueryImage = (
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "bytes"; readonly data: Uint8Array }
) & { readonly region?: WebSearchImageRegion };

export interface WebImageSearchRequest {
  readonly query?: string;
  readonly image?: WebSearchQueryImage;
  readonly maxResults?: number;
}

export interface WebSearchSourceImage {
  readonly url: string;
  readonly thumbnailUrl?: string;
  readonly originUrl?: string;
  readonly alt?: string;
}

export interface WebImageSearchSource {
  readonly url: string;
  readonly title?: string;
  readonly image: WebSearchSourceImage;
}

export interface WebImageSearchResult {
  readonly sources: WebImageSearchSource[];
  readonly truncated: boolean;
}

const IMAGE_URL_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:\?|#|$)/i;
const DEFAULT_MAX_RESULTS = 10;

function clean(value: string): string {
  return decodeEntities(htmlText(value)).replace(/\s+/g, " ").trim();
}

function attr(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag);
  return match ? decodeEntities(match[1]).trim() : "";
}

function httpUrl(value: string, base: string): string {
  const url = absoluteUrl(value, base);
  return /^https?:\/\//i.test(url) ? url : "";
}

export function maxResultsOf(request: { maxResults?: number } | undefined): number {
  const n = Number(request?.maxResults);
  return Number.isFinite(n) && n > 0 ? Math.min(50, Math.floor(n)) : DEFAULT_MAX_RESULTS;
}

export function capImageSources(sources: readonly WebImageSearchSource[], maxResults: number): WebImageSearchResult {
  const limit = maxResultsOf({ maxResults });
  return { sources: sources.slice(0, limit), truncated: sources.length > limit };
}

/** 解析 SearXNG 图片分类的 HTML 结果（公共实例常禁用 JSON，故走 HTML）。 */
export function parseSearxngImages(html: string, maxResults = DEFAULT_MAX_RESULTS, base = "https://searx.be"): WebImageSearchSource[] {
  const text = String(html || "");
  const articles = text.match(/<article\b[^>]*class=["'][^"']*result[^"']*["'][\s\S]*?<\/article>/gi) || [];
  const out: WebImageSearchSource[] = [];
  const seen = new Set<string>();
  for (const article of articles) {
    if (out.length >= maxResults) break;
    const imgTag = /<img\b[^>]*>/i.exec(article)?.[0] || "";
    if (!imgTag) continue;
    // SearXNG 的 `<img src="/img?..." data-src="https://原图">`：src 是可稳定加载的代理图，
    // data-src 才是原站地址 —— 不要把 originUrl 误当成加载地址。
    const src = httpUrl(attr(imgTag, "src"), base);
    const dataSrc = httpUrl(attr(imgTag, "data-src"), base);
    if (!src && !dataSrc) continue;
    const imgSrc = src || dataSrc;
    const alt = clean(attr(imgTag, "alt") || attr(imgTag, "title"));
    const anchors = [...article.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
    const hrefs = anchors.map((m) => ({ url: httpUrl(m[1], base), text: clean(m[2]) })).filter((a) => a.url);
    // SearXNG 的 img_link 常指向原图（图片扩展名或 /img? 代理），真正的来源页在 title/h3 或普通链接里。
    const imageHref = hrefs.find((a) => IMAGE_URL_RE.test(a.url) || /\/img\?/i.test(a.url))?.url || "";
    const pageHref = hrefs.find((a) => a.url !== imageHref && !IMAGE_URL_RE.test(a.url) && !/\/img\?/i.test(a.url))?.url || "";
    const originUrl = [dataSrc, imageHref].find((u) => u && u !== imgSrc) || "";
    const title = hrefs.find((a) => a.text && a.url === pageHref)?.text || alt;
    const url = pageHref || originUrl || imgSrc;
    const image: WebSearchSourceImage = {
      url: imgSrc,
      ...(originUrl && originUrl !== imgSrc ? { originUrl } : {}),
      ...(originUrl && originUrl !== imgSrc ? { thumbnailUrl: imgSrc } : {}),
      ...(alt ? { alt } : {}),
    };
    const key = `${url}|${imgSrc}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url, ...(title ? { title } : {}), image });
  }
  return out;
}

export function extractVqd(html: string): string {
  const match = /\bvqd\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(String(html || ""));
  return match ? match[1] : "";
}

/** 解析 DuckDuckGo Images `i.js` 的 JSON 结果。 */
export function parseDdgImages(payload: unknown, maxResults = DEFAULT_MAX_RESULTS): WebImageSearchSource[] {
  const results = (payload as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return [];
  const out: WebImageSearchSource[] = [];
  const seen = new Set<string>();
  for (const item of results) {
    if (out.length >= maxResults) break;
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const img = httpUrl(String(row.image || row.thumbnail || ""), "https://duckduckgo.com");
    if (!img) continue;
    const thumb = httpUrl(String(row.thumbnail || ""), "https://duckduckgo.com");
    const page = httpUrl(String(row.url || ""), "https://duckduckgo.com") || img;
    const title = clean(String(row.title || ""));
    const key = `${page}|${img}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      url: page,
      ...(title ? { title } : {}),
      image: {
        url: img,
        ...(thumb && thumb !== img ? { thumbnailUrl: thumb } : {}),
        ...(title ? { alt: title } : {}),
      },
    });
  }
  return out;
}

/** SearXNG 图片分类：逐实例试，返回第一条非空结果。 */
export async function searchSearxngImages({ query, maxResults = DEFAULT_MAX_RESULTS, timeoutMs = 8000, proxyUrl = "", signal }: {
  query: string;
  maxResults?: number;
  timeoutMs?: number;
  proxyUrl?: string;
  signal?: AbortSignal;
}): Promise<WebImageSearchSource[]> {
  const errors: string[] = [];
  const perInstance = Math.max(1500, Math.floor(timeoutMs / INSTANCES.length));
  for (const base of INSTANCES) {
    try {
      const params = new URLSearchParams({ q: query, categories: "images" });
      const response = await fetchWithProxy(`${base}/search?${params}`, {
        method: "GET",
        headers: { accept: "text/html,application/xhtml+xml", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
      }, { proxyUrl, timeoutMs: perInstance, signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = parseSearxngImages(await response.text(), maxResults, base);
      if (parsed.length > 0) return parsed;
      errors.push(`${base}: 0 条`);
    } catch (error) {
      errors.push(`${base}: ${error instanceof Error ? error.message : String(error)}`);
      if (signal?.aborted) throw error;
    }
  }
  throw new Error(`SearXNG 图片实例均不可用（${errors.slice(0, 2).join("; ")}）`);
}

/** DuckDuckGo Images（免 key、非官方 i.js 接口，需先从页面取 vqd 令牌）。 */
export async function searchDdgImages({ query, maxResults = DEFAULT_MAX_RESULTS, timeoutMs = 8000, proxyUrl = "", signal }: {
  query: string;
  maxResults?: number;
  timeoutMs?: number;
  proxyUrl?: string;
  signal?: AbortSignal;
}): Promise<WebImageSearchSource[]> {
  const pageParams = new URLSearchParams({ q: query, iax: "images", ia: "images" });
  const page = await fetchWithProxy(`https://duckduckgo.com/?${pageParams}`, {
    method: "GET",
    headers: { accept: "text/html,application/xhtml+xml", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
  }, { proxyUrl, timeoutMs, signal });
  if (!page.ok) throw new Error(`DuckDuckGo Images 页面 HTTP ${page.status}`);
  const vqd = extractVqd(await page.text());
  if (!vqd) throw new Error("DuckDuckGo Images 未返回 vqd 令牌");
  const apiParams = new URLSearchParams({ l: "us-en", o: "json", q: query, vqd, f: ",,,", p: "1" });
  const response = await fetchWithProxy(`https://duckduckgo.com/i.js?${apiParams}`, {
    method: "GET",
    headers: { accept: "application/json", referer: "https://duckduckgo.com/" },
  }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) throw new Error(`DuckDuckGo Images HTTP ${response.status}`);
  return parseDdgImages(await jsonOf(response), maxResults);
}

/** 以文搜图：SearXNG 优先、DDG Images 兜底；全失败时如实返回空集与日志（与 web search 同姿态）。 */
export async function searchTextToImage({ query, maxResults = DEFAULT_MAX_RESULTS, timeoutMs = 8000, proxyUrl = "", signal, logger }: {
  query: string;
  maxResults?: number;
  timeoutMs?: number;
  proxyUrl?: string;
  signal?: AbortSignal;
  logger?: { warn?: (msg: string) => void };
}): Promise<WebImageSearchSource[]> {
  try {
    const fromSearxng = await searchSearxngImages({ query, maxResults, timeoutMs, proxyUrl, signal });
    if (fromSearxng.length > 0) return fromSearxng;
  } catch (error) {
    logger?.warn?.(`[browser-task] SearXNG images failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return await searchDdgImages({ query, maxResults, timeoutMs, proxyUrl, signal });
  } catch (error) {
    logger?.warn?.(`[browser-task] DDG images failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** 把既有图搜候选映射成 DSH 的 sources/image 结构（image.url 必须是图片地址，没有缩略图就丢弃）。 */
export function candidatesToImageSources(candidates: readonly MergedCandidate[], maxResults = DEFAULT_MAX_RESULTS): WebImageSearchSource[] {
  const out: WebImageSearchSource[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (out.length >= maxResults) break;
    const imageUrl = /^https?:\/\//i.test(String(candidate.thumbnail || "")) ? String(candidate.thumbnail) : "";
    if (!imageUrl) continue;
    const pageUrl = [candidate.source, ...(candidate.links || [])].find((u) => /^https?:\/\//i.test(String(u || ""))) || imageUrl;
    const alt = candidate.work || candidate.title || candidate.characters || candidate.evidence || "";
    const title = [candidate.work, candidate.title].filter(Boolean).join(" · ");
    const key = `${pageUrl}|${imageUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      url: String(pageUrl),
      ...(title ? { title } : {}),
      image: {
        url: imageUrl,
        ...(String(pageUrl) !== imageUrl ? { originUrl: String(pageUrl) } : {}),
        ...(alt ? { alt } : {}),
      },
    });
  }
  return out;
}

function rankByQuery(sources: WebImageSearchSource[], query?: string): WebImageSearchSource[] {
  const tokens = String(query || "").toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return sources;
  return [...sources].sort((a, b) => {
    const score = (s: WebImageSearchSource): number => {
      const hay = `${s.title || ""} ${s.image.alt || ""} ${s.url}`.toLowerCase();
      return tokens.reduce((sum, token) => sum + (hay.includes(token) ? 1 : 0), 0);
    };
    return score(b) - score(a);
  });
}

/** 图搜编排：把 DSH 的 query image（url/bytes + region）喂给现有引擎池。 */
export async function searchReverseImage({ request, getConfig, ctx, bskCli, signal }: {
  request: WebImageSearchRequest;
  getConfig: () => BrowserConfig;
  ctx?: unknown;
  bskCli?: BskCli;
  signal?: AbortSignal;
}): Promise<WebImageSearchSource[]> {
  const image = request.image;
  if (!image) return [];
  const config = getConfig();
  const maxResults = maxResultsOf(request);
  let normalized: NormalizedImage;
  if (image.kind === "url") {
    try {
      normalized = await normalizeImage(image.url, { maxBytes: MAX_IMAGE_BYTES });
    } catch {
      // 下载失败时仍可让 yandex/lens 这类 URL 引擎尝试；bytes 引擎会因无字节跳过。
      normalized = {
        bytes: Buffer.alloc(0), mime: "", filename: "image", size: 0, sha256: "",
        inputKind: "url", origin: image.url, sourceUrl: /^https?:\/\//i.test(image.url) ? image.url : undefined,
      };
    }
  } else {
    const bytes = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return [];
    normalized = {
      bytes, mime: sniffMime(bytes), filename: "image", size: bytes.length, sha256: sha256(bytes),
      inputKind: "bytes", origin: "DSH searchImages",
    };
  }
  if (image.region) {
    const cropped = await cropRegion({ bytes: normalized.bytes, ffmpegPath: config.ffmpegPath, mime: normalized.mime, region: image.region });
    if (cropped.cropped) {
      normalized = {
        bytes: cropped.bytes, mime: cropped.mime || normalized.mime, filename: normalized.filename,
        size: cropped.bytes.length, sha256: sha256(cropped.bytes), inputKind: "region", origin: normalized.origin,
      };
    }
  }
  const apiKey = await resolveKey(ctx, "SAUCENAO_API_KEY");
  const round: ImageRoundResult = await runSearch({
    image: normalized,
    engines: config.imageEngines,
    settings: {
      maxResults: Math.max(maxResults, config.imageMaxResults),
      timeoutMs: config.imageTimeoutMs,
      minConfidence: config.imageMinConfidence,
      cacheEnabled: config.cacheEnabled,
      cacheTtlHours: config.cacheTtlHours,
      proxyUrl: config.proxyUrl,
    },
    apiKey,
    bskCli,
    signal,
    root: config.root,
  });
  return rankByQuery(candidatesToImageSources(round.candidates, maxResults * 2), request.query);
}

/** 供 `createSearchProvider` 注入的 searchImages 能力。 */
export function createImageSearch({ getConfig, ctx, bskCli, logger }: {
  getConfig: () => BrowserConfig;
  ctx?: unknown;
  bskCli?: BskCli;
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}) {
  return {
    async searchImages(request: WebImageSearchRequest | undefined, signal?: AbortSignal): Promise<WebImageSearchResult> {
      const maxResults = maxResultsOf(request);
      const query = String(request?.query || "").trim();
      let sources: WebImageSearchSource[];
      if (request?.image) {
        sources = await searchReverseImage({ request, getConfig, ctx, bskCli, signal });
      } else if (query) {
        sources = await searchTextToImage({ query, maxResults, timeoutMs: getConfig().engineTimeoutMs, proxyUrl: getConfig().proxyUrl, signal, logger });
      } else {
        sources = [];
      }
      const result = capImageSources(sources, maxResults);
      logger?.info?.(`[browser-task] searchImages "${query.slice(0, 60)}": ${result.sources.length} sources${request?.image ? " (reverse)" : ""}`);
      return result;
    },
  };
}
