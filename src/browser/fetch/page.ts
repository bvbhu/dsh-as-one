/**
 * Page fetcher with browser routing — 移植自源插件 `src/fetch/page.mjs`。
 *
 * 顺序：① bsk 已打开该页 → 复用标签读；② HTTP（SSRF 守卫）；③ HTTP 失败/正文
 * 太短/JS 壳/登录墙 → bsk 打开并观测；④ bsk 不可用 → 返回 HTTP 结果 + 警告。
 */

import { fetchWithProxy, assertPublicUrl, readBytesCapped } from "../http.js";
import { extractPage, textPage, looksLikeWall } from "./extract.js";
import type { BskCli } from "./browser.js";
import type { BrowserConfig } from "../config.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface FetchedPage {
  url: string;
  statusCode: number;
  kind: "text";
  title: string;
  text: string;
  chars: number;
  truncated: boolean;
  tier?: "http" | "browser" | "browser-reused";
  wall?: string;
  pdf?: boolean;
  warnings?: string[];
}

interface HttpResult {
  url: string;
  statusCode: number;
  contentType: string;
  html: string;
  rawTruncated?: boolean;
}

export interface PageFetcherDeps {
  getConfig: () => BrowserConfig;
  logger?: { debug?: (msg: string) => void; warn?: (msg: string) => void };
  bskCli?: BskCli;
  httpClient?: (url: string, opts: { signal?: AbortSignal }) => Promise<HttpResult>;
}

export function createPageFetcher({ getConfig, logger, bskCli, httpClient }: PageFetcherDeps) {
  const config = (): BrowserConfig => getConfig();

  async function builtinHttp(url: string, { signal }: { signal?: AbortSignal } = {}): Promise<HttpResult> {
    const cfg = config();
    const target = await assertPublicUrl(url);
    const response = await fetchWithProxy(target.toString(), {
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
    }, { timeoutMs: 20000, signal, proxyUrl: cfg.proxyUrl });
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    const { bytes, truncated: rawTruncated } = await readBytesCapped(response, 4 * 1024 * 1024);
    return { url: response.url || target.toString(), statusCode: response.status, contentType, html: bytes.toString("utf8"), rawTruncated };
  }
  const httpGet = httpClient || builtinHttp;

  function toExtracted(url: string, statusCode: number, contentType: string, body: string, { truncated = false } = {}): FetchedPage {
    const cfg = config();
    const maxChars = cfg.maxCharsPerPage || 200000;
    if (/pdf/.test(contentType)) {
      return { url, statusCode, kind: "text", title: "", text: `[PDF 链接] ${url}`, chars: 0, truncated: false, pdf: true };
    }
    const isHtml = /html|xml/.test(contentType) || /^\s*</.test(String(body).slice(0, 50));
    if (isHtml) {
      const page = extractPage(body, maxChars);
      const wall = looksLikeWall(page.text, body);
      return { url, statusCode, kind: "text", title: page.title, text: page.text, chars: page.chars, truncated: Boolean(truncated || page.truncated), wall };
    }
    const page = textPage(body, maxChars);
    return { url, statusCode, kind: "text", title: "", text: page.text, chars: page.chars, truncated: Boolean(truncated || page.truncated), wall: "" };
  }

  async function httpFetch(url: string, { signal }: { signal?: AbortSignal } = {}): Promise<FetchedPage> {
    // 内置 HTTP 客户端：当本行拥有 web.fetchProvider 时调 ctx.web.fetch 会递归回自己。
    const res = await httpGet(url, { signal });
    return toExtracted(res.url || url, res.statusCode, res.contentType, res.html, { truncated: res.rawTruncated });
  }

  function fromBrowser(observed: { text: string; url?: string; title?: string }, url: string, tier: "browser" | "browser-reused"): FetchedPage {
    const page = textPage(observed.text, config().maxCharsPerPage || 200000);
    return {
      url: observed.url || url,
      statusCode: 200,
      kind: "text",
      title: observed.title || "",
      text: page.text,
      chars: page.chars,
      truncated: page.truncated,
      tier,
      wall: "",
    };
  }

  async function fetchPage(url: string, { signal, browser = "auto" }: { signal?: AbortSignal; browser?: "auto" | "never" } = {}): Promise<FetchedPage> {
    const cfg = config();
    const br = cfg.browserRouting;
    const warnings: string[] = [];
    const allowBrowser = br.enabled !== false && browser !== "never" && Boolean(bskCli);

    if (allowBrowser && br.reuseOpenTab !== false && bskCli) {
      try {
        const found = await bskCli.findOpenTab(url, { reuse: true });
        if (found) {
          const observed = await bskCli.observeSession(found.sessionId, found.tabId);
          await bskCli.stopSession(found.sessionId);
          if (observed && observed.text) {
            const page = fromBrowser({ ...observed, url: observed.url || found.url, title: observed.title || found.title }, url, "browser-reused");
            page.warnings = warnings;
            return page;
          }
        }
      } catch (error) {
        logger?.debug?.(`[browser-task] tab reuse failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let httpResult: FetchedPage | null = null;
    let httpError: unknown = null;
    try {
      httpResult = await httpFetch(url, { signal });
    } catch (error) {
      httpError = error;
      logger?.debug?.(`[browser-task] HTTP fetch failed for ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const httpOk = httpResult !== null && httpResult.statusCode >= 200 && httpResult.statusCode < 300;
    const httpGood = httpResult !== null && httpOk && httpResult.chars >= (br.minChars || 400) && !httpResult.wall;
    if (httpResult && httpGood) return { ...httpResult, tier: "http", warnings };

    if (allowBrowser && br.fallbackOnHttpFailure !== false && bskCli) {
      const reason = httpError
        ? `HTTP 失败：${String((httpError as Error)?.message || httpError).slice(0, 120)}`
        : httpResult?.wall || (httpOk ? `正文过短（${httpResult?.chars} 字）` : `HTTP ${httpResult?.statusCode}`);
      try {
        const observed = await bskCli.openAndRead(url, { keepOpen: false });
        if (observed && observed.text) {
          if (br.browserWaitMs) await sleep(0);
          const page = fromBrowser(observed, url, "browser");
          page.warnings = [...warnings, `已改用浏览器读取（${reason}）`];
          return page;
        }
      } catch (error) {
        logger?.debug?.(`[browser-task] browser fallback failed: ${error instanceof Error ? error.message : String(error)}`);
        warnings.push("浏览器路由不可用，已返回 HTTP 结果");
      }
    }

    if (httpResult) {
      if (!httpGood) {
        warnings.push(httpError ? "HTTP 抓取失败且浏览器不可用" : httpResult.wall ? `页面疑似受限（${httpResult.wall}），浏览器路由未启用或不可用` : "正文较短");
      }
      return { ...httpResult, tier: "http", warnings };
    }
    throw httpError || new Error(`无法抓取 ${url}`);
  }

  return { fetchPage, httpFetch, builtinHttp };
}
