/**
 * browser_task P2/P3 单测（2026-12-31）：搜索引擎解析、搜索池、web 接管、
 * 页面抓取/浏览器回退、图搜引擎/缓存/合并、DSH 凭据读取。
 * 全部 node 环境、mock fetch / bsk / DSH credentials，不发真实网络、不提交明文密钥。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readBrowserConfig, BROWSER_SETTING_KEYS } from "./config.js";
import { resolveKey, resolveKeys, keyInfo, parseKeyList } from "./dsh-credentials.js";
import { parseResults as ddgParse, extractDdgUrl } from "./engines/ddg-lite.js";
import { parseResults as bingParse } from "./engines/bing.js";
import { parseResults as searxParse } from "./engines/searxng.js";
import { parseResults as anyParse } from "./engines/anysearch.js";
import { mergeResults, normalizeUrl, toCoreSources, classifyError, createSearchPool } from "./search/pool.js";
import { extractPage, textPage, looksLikeWall } from "./fetch/extract.js";
import { createPageFetcher } from "./fetch/page.js";
import { createBskCli } from "./fetch/browser.js";
import { createSearchProvider, createFetchProvider, shouldTakeOverSearch, shouldTakeOverFetch, applyWebTakeover } from "./web-providers.js";
import { sniffMime, normalizeImage } from "./image/input.js";
import { cacheKey, getCached, putCached, readCache, writeCache, dropExpired } from "./image/cache.js";
import { candidateKey, mergeCandidates, judge } from "./image/search.js";
import { parseHtmlResults as sauceHtml, parseJsonResults as sauceJson } from "./image/engines/saucenao.js";
import { parseResults as iqdbParse } from "./image/engines/iqdb.js";
import { parseResults as traceParse } from "./image/engines/tracemoe.js";
import { parseResults as asciiParse } from "./image/engines/ascii2d.js";
import { parseBaiduHtml, extractBaiduCardData, isBaiduResultHtml, search as baiduSearch } from "./image/engines/baidu.js";
import { candidatesToImages } from "./image/runner.js";
import { SETTING_FIELDS } from "../../panel/constants.js";

const tempDirs: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "as-one-browser-p23-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("P2 搜索引擎解析器（按源插件 unit 基准）", () => {
  it("ddg-lite: 解析重定向链接与摘要", () => {
    const html = `<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&rut=x" class='result-link'>Example A</a>
    <td class='result-snippet'>First snippet &amp; more</td>
    <a rel="nofollow" href="https://example.org/b" class='result-link'>Example B</a><td class='result-snippet'>Second</td>`;
    const results = ddgParse(html, 10);
    expect(results.length).toBe(2);
    expect(results[0].url).toBe("https://example.com/a");
    expect(results[0].title).toBe("Example A");
    expect(results[0].snippet).toBe("First snippet & more");
    expect(results[1].url).toBe("https://example.org/b");
    expect(extractDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F")).toBe("https://example.com/");
  });

  it("bing: b_algo 块与 base64 u= 解码", () => {
    const target = Buffer.from("https://example.com/page").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
    const html = `<ol><li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${target}">Title <b>One</b></a></h2><p>Snippet one</p></li>
    <li class="b_algo"><h2><a href="https://example.org/x">Title Two</a></h2><p>Snippet two</p></li></ol>`;
    const results = bingParse(html, 5);
    expect(results.length).toBe(2);
    expect(results[0].url).toBe("https://example.com/page");
    expect(results[0].title).toBe("Title One");
    expect(results[0].snippet).toBe("Snippet one");
    expect(results[1].url).toBe("https://example.org/x");
  });

  it("searxng: article 结果", () => {
    const html = `<article class="result"><h3><a href="https://example.com/a">A title</a></h3><p class="content">A snippet</p></article>
    <article class="result result-default"><h3><a href="https://example.com/b">B title</a></h3><p class="content">B snippet</p></article>`;
    const results = searxParse(html, 5);
    expect(results.length).toBe(2);
    expect(results[0].url).toBe("https://example.com/a");
    expect(results[1].title).toBe("B title");
  });

  it("anysearch: envelope、错误与长度限制", () => {
    const results = anyParse({ code: 0, data: { results: [{ url: "https://a.test", title: "A", snippet: "s" }, { url: "" }, { url: "https://b.test", title: "B", snippet: "y".repeat(400) }] } }, 5);
    expect(results.length).toBe(2);
    expect(results[1].snippet!.length).toBe(300);
    expect(() => anyParse({ code: 1, message: "bad key" }, 5)).toThrow(/AnySearch API error: bad key/);
    expect(anyParse({ results: [{ url: "https://c.test" }] }, 1).length).toBe(1);
  });

  it("搜索引擎目录仅保留免费免绑卡引擎，付费/需绑卡引擎已移除", async () => {
    const { ENGINES, loadEngine } = await import("./engines/registry.js");
    expect(ENGINES.map((e) => e.id)).toEqual(["ddg-lite", "bing", "searxng", "anysearch"]);
    expect(ENGINES.every((e) => e.cost === "free")).toBe(true);
    for (const id of ["deepseek-search", "exa", "tavily", "serper", "firecrawl", "searchapi"]) {
      expect(await loadEngine(id), `${id} 应已移除`).toBeNull();
    }
  });
});

describe("P2 搜索池", () => {
  it("normalizeUrl / mergeResults 去重、合并多引擎、过滤屏蔽域名", () => {
    expect(normalizeUrl("https://www.Example.com/a/?utm_source=x#frag")).toBe("https://example.com/a");
    const merged = mergeResults([
      { engine: "bing", results: [{ url: "https://example.com/a?utm_source=1", title: "A", snippet: "short" }, { url: "https://blocked.test/x", title: "B" }] },
      { engine: "ddg-lite", results: [{ url: "https://example.com/a", title: "A2", snippet: "longer snippet" }] },
    ], 10, ["blocked.test"]);
    expect(merged).toHaveLength(1);
    expect(merged[0].engines).toEqual(["bing", "ddg-lite"]);
    expect(merged[0].snippet).toBe("longer snippet");
    expect(toCoreSources(merged)[0]).not.toHaveProperty("engines");
  });

  it("classifyError", () => {
    expect(classifyError({ status: 401, message: "nope" })).toBe("auth");
    expect(classifyError({ status: 429, message: "rate limit" })).toBe("quota");
    expect(classifyError(new Error("fetch failed"))).toBe("transient");
  });

  it("已移除的付费引擎即使旧库勾选也不生效（白名单过滤）", () => {
    const config = readBrowserConfig((k) => {
      if (k === BROWSER_SETTING_KEYS.engines) return '["serper","exa","ddg-lite"]';
      return null;
    });
    expect(config.engines).toEqual(["ddg-lite"]);
  });

  it("pool 端到端（mock fetch）：ddg-lite 解析出 sources", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `<a rel="nofollow" href="https://example.com/a" class='result-link'>A</a><td class='result-snippet'>S</td>`,
      { status: 200, headers: { "content-type": "text/html" } },
    )));
    const dir = makeTemp();
    const config = readBrowserConfig((k) => {
      if (k === BROWSER_SETTING_KEYS.engines) return '["ddg-lite"]';
      if (k === BROWSER_SETTING_KEYS.root) return dir;
      if (k === BROWSER_SETTING_KEYS.cacheEnabled) return "0";
      return null;
    });
    const pool = createSearchPool({ getConfig: () => config, logger: {} });
    const r = await pool.run({ query: "hello", maxResults: 3 });
    expect(r.sources).toHaveLength(1);
    expect(r.sources[0].url).toBe("https://example.com/a");
    expect(r.sources[0].title).toBe("A");
  });
});

describe("P2 DSH 凭据中心读取", () => {
  it("resolveKey 优先 DSH credentials，回落 env；parseKeyList 支持多行/逗号", async () => {
    const ctx = { get: (n: string) => n === "credentials" ? { resolve: async (ref: string) => ({ value: ref === "SERPER_API_KEY" ? "k1\nk2" : "" }) } : undefined };
    expect(await resolveKey(ctx, "SERPER_API_KEY", {})).toBe("k1\nk2");
    expect(await resolveKeys(ctx, "SERPER_API_KEY", {})).toEqual(["k1", "k2"]);
    expect(await resolveKey(ctx, "EXA_API_KEY", { EXA_API_KEY: "env-key" })).toBe("env-key");
    expect(parseKeyList("a,b;c")).toEqual(["a", "b", "c"]);
  });

  it("keyInfo 只给脱敏信息，不回传 key 明文", async () => {
    const ctx = { get: (n: string) => n === "credentials" ? { describe: async () => ({ configured: true, source: "store", writable: true, masked: "****" }) } : undefined };
    const info = await keyInfo(ctx, "SERPER_API_KEY", {});
    expect(info).toMatchObject({ ref: "SERPER_API_KEY", configured: true, source: "store", masked: "****" });
    expect(JSON.stringify(info)).not.toContain("secret");
  });
});

describe("P3 抓取 / 浏览器回退", () => {
  it("extractPage / textPage / looksLikeWall", () => {
    const page = extractPage("<html><head><title>标题</title></head><body><article><h1>Hello</h1><p>" + "正文".repeat(150) + "</p></article></body></html>");
    expect(page.title).toBe("标题");
    expect(page.text).toContain("Hello");
    expect(textPage("a\r\nb").text).toBe("a\nb");
    expect(looksLikeWall("请开启 JavaScript 后访问", "")).toBe("js-wall");
    expect(looksLikeWall("ok", "<div id='root'></div>")).toBe("spa-shell");
  });

  it("pageFetcher：HTTP 正文过短 → 浏览器回退；bskCli 不可用 → 返回 HTTP 结果 + 警告", async () => {
    const config = readBrowserConfig(() => null);
    const httpClient = async () => ({ url: "https://example.com/a", statusCode: 200, contentType: "text/html", html: "<html><body>短</body></html>" });
    const bskCli = {
      findOpenTab: async () => null,
      openAndRead: async () => ({ text: "浏览器观测到的正文".repeat(50), url: "https://example.com/a", title: "T", sessionId: "s1" }),
      observeSession: async () => null,
      stopSession: async () => undefined,
    };
    const fetcher = createPageFetcher({ getConfig: () => config, bskCli: bskCli as never, httpClient });
    const page = await fetcher.fetchPage("https://example.com/a");
    expect(page.tier).toBe("browser");
    expect(page.text).toContain("浏览器观测到的正文");
    expect(page.warnings?.[0]).toContain("已改用浏览器读取");

    const noBrowser = createPageFetcher({ getConfig: () => readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.browserRoutingFallbackOnHttpFailure ? "0" : null), httpClient });
    const raw = await noBrowser.fetchPage("https://example.com/a");
    expect(raw.tier).toBe("http");
    expect(raw.warnings).toContain("正文较短");
  });

  it("pageFetcher：已打开标签复用（browser-reused）", async () => {
    const config = readBrowserConfig(() => null);
    const bskCli = {
      findOpenTab: async () => ({ sessionId: "s1", tabId: 7, url: "https://example.com/a", title: "Tab", borrowed: true }),
      observeSession: async () => ({ text: "已打开标签的正文".repeat(60), url: "https://example.com/a", title: "Tab" }),
      stopSession: async () => undefined,
      openAndRead: async () => null,
    };
    const fetcher = createPageFetcher({ getConfig: () => config, bskCli: bskCli as never });
    const page = await fetcher.fetchPage("https://example.com/a");
    expect(page.tier).toBe("browser-reused");
    expect(page.text).toContain("已打开标签的正文");
  });

  it("bsk CLI 适配：bsk 不可用时 run 返回 null 不抛异常，startSession 返回空串", async () => {
    const cfg = readBrowserConfig(() => null);
    // 指向不存在的可执行文件，避免测试依赖本机是否装了 bsk。
    cfg.bsk.path = "Z:\\definitely-no-bsk-dir\\bsk.exe";
    const cli = createBskCli({ getConfig: () => cfg });
    await expect(cli.run(["status"], 100)).resolves.toBeNull();
    await expect(cli.startSession()).resolves.toBe("");
  });
});

describe("P2/P3 web providers 与接管", () => {
  it("shouldTakeOverSearch / shouldTakeOverFetch 判据", () => {
    expect(shouldTakeOverSearch(undefined, new Set())).toBe(true);
    expect(shouldTakeOverSearch("deepseek-search-api", new Set())).toBe(true);
    expect(shouldTakeOverSearch("deepseek-official", new Set())).toBe(true);
    expect(shouldTakeOverSearch("browser-task", new Set(["browser-task"]))).toBe(false);
    expect(shouldTakeOverSearch("stale-id", new Set(["browser-task"]))).toBe(true);
    expect(shouldTakeOverSearch("my-provider", new Set(["my-provider", "browser-task"]))).toBe(false);
    expect(shouldTakeOverFetch("http", new Set())).toBe(true);
    expect(shouldTakeOverFetch("deepseek-fetch-api", new Set())).toBe(true);
    expect(shouldTakeOverFetch("browser-task-fetch", new Set(["browser-task-fetch"]))).toBe(false);
  });

  it("applyWebTakeover：官方默认 → 接管；已自定义且已注册 → 不动；开关关闭 → 不动", async () => {
    const mkCtx = (web: { current?: Record<string, unknown>; mutate?: unknown; registeredSearch?: string[]; registeredFetch?: string[] }) => {
      const services: Record<string, unknown> = {
        web: {
          listProviders: () => ({
            search: (web.registeredSearch ?? ["browser-task"]).map((id) => ({ id })),
            fetch: (web.registeredFetch ?? ["browser-task-fetch"]).map((id) => ({ id })),
          }),
        },
        settings: { describe: () => [{ ns: "web", value: web.current ?? {} }], mutate: web.mutate },
      };
      return { get: (n: string) => services[n] };
    };
    const searchProvider = { id: "browser-task" } as never;
    const fetchProvider = { id: "browser-task-fetch" } as never;
    const cfg = () => readBrowserConfig(() => null);
    const mutate1 = vi.fn(async (_ns: string, _ops: Array<{ op: string; path: string[]; value: unknown }>) => undefined);
    await applyWebTakeover({ ctx: mkCtx({ current: { searchProvider: "deepseek-search-api", fetchProvider: "http" }, mutate: mutate1 }), getConfig: cfg, searchProvider, fetchProvider, logger: {} });
    expect(mutate1).toHaveBeenCalledTimes(1);
    expect(mutate1.mock.calls[0][1]).toEqual(expect.arrayContaining([
      { op: "set", path: ["searchProvider"], value: "browser-task" },
      { op: "set", path: ["fetchProvider"], value: "browser-task-fetch" },
    ]));

    const mutate2 = vi.fn(async () => undefined);
    await applyWebTakeover({
      ctx: mkCtx({
        current: { searchProvider: "my-provider", fetchProvider: "my-fetch" },
        mutate: mutate2,
        registeredSearch: ["my-provider", "browser-task"],
        registeredFetch: ["my-fetch", "browser-task-fetch"],
      }),
      getConfig: cfg,
      searchProvider,
      fetchProvider,
      logger: {},
    });
    expect(mutate2).not.toHaveBeenCalled();

    const mutate3 = vi.fn(async () => undefined);
    const offCfg = () => readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.takeoverSearch || k === BROWSER_SETTING_KEYS.takeoverFetch ? "0" : null);
    await applyWebTakeover({ ctx: mkCtx({ current: {}, mutate: mutate3 }), getConfig: offCfg, searchProvider, fetchProvider, logger: {} });
    expect(mutate3).not.toHaveBeenCalled();
  });

  it("searchProvider / fetchProvider 适配核心契约", async () => {
    const provider = createSearchProvider({
      getConfig: () => readBrowserConfig(() => null),
      pool: { run: async () => ({ sources: [{ url: "https://a.test", title: "A" }], truncated: false, diagnostics: { elapsedMs: 1, engines: [] } }) },
      logger: {},
    });
    expect(provider.id).toBe("browser-task");
    expect(await provider.search({ query: "q", maxResults: 2 })).toEqual({ sources: [{ url: "https://a.test", title: "A" }], truncated: false });
    expect(await provider.search({ query: "  " })).toEqual({ sources: [], truncated: false });

    const fetchProvider = createFetchProvider({
      getConfig: () => readBrowserConfig(() => null),
      pageFetcher: { fetchPage: async (url) => ({ url, statusCode: 200, kind: "text", title: "", text: "正文", chars: 2, truncated: false, tier: "http" }) },
      logger: {},
    });
    expect(fetchProvider.id).toBe("browser-task-fetch");
    const page = await fetchProvider.fetch({ url: "https://a.test" });
    expect(page).toMatchObject({ url: "https://a.test", statusCode: 200, body: { kind: "text", content: "正文" }, truncated: false });
  });
});

describe("P3 图搜", () => {
  it("sniffMime / normalizeImage（data URL 与本地文件）", async () => {
    expect(sniffMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe("image/png");
    const dir = makeTemp();
    const file = join(dir, "a.png");
    writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(20)]));
    const fromFile = await normalizeImage(file);
    expect(fromFile.mime).toBe("image/png");
    expect(fromFile.inputKind).toBe("path");
    expect(fromFile.sha256).toHaveLength(64);
    const fromData = await normalizeImage(`data:image/png;base64,${fromFile.bytes.toString("base64")}`);
    expect(fromData.sha256).toBe(fromFile.sha256);
  });

  it("cache 读写、TTL 与淘汰", () => {
    const dir = makeTemp();
    const cache = readCache(dir);
    const key = cacheKey({ sha256: "abc", engine: "saucenao", maxResults: 5 });
    putCached(cache, key, [{ title: "x" }]);
    expect(getCached(cache, key, 1)?.items.length).toBe(1);
    expect(getCached(cache, key, 0)).toBeNull();
    writeCache(dir, cache);
    expect(readCache(dir).entries[key].items[0].title).toBe("x");
    const stale = { version: 1, entries: { old: { ts: 0, items: [] } } };
    expect(Object.keys(dropExpired(stale, 1).entries)).toEqual([]);
  });

  it("图搜引擎解析：saucenao HTML/JSON、iqdb、tracemoe、ascii2d", () => {
    const sauce = sauceHtml(`<div class="result hidden"><div class="resultsimilarityinfo">95.1%</div><div class="resulttitle">作品A</div><div class="resultcontentcolumn"><strong>Material: </strong>作品A<br><strong>Characters: </strong>角色B<br><a href="https://pixiv.net/artworks/1">pixiv</a></div><img data-src="https://img.saucenao.com/t.jpg"></div>`);
    expect(sauce[0].score).toBe(95.1);
    expect(sauce[0].work).toBe("作品A");
    expect(sauce[0].source).toBe("https://pixiv.net/artworks/1");
    const json = sauceJson({ results: [{ header: { similarity: "88.0", index_name: "Index #1: Pixiv", thumbnail: "https://t.test/t.jpg" }, data: { title: "T", material: "M", characters: "C", ext_urls: ["https://pixiv.net/2"] } }] });
    expect(json[0].score).toBe(88);
    expect(json[0].source).toBe("https://pixiv.net/2");

    const iqdb = iqdbParse(`<th>Possible match</th><td class='image'><a href="//danbooru.donmai.us/post/1"><img src='//img.test/a.jpg' alt="Tags: a b c"></a></td><div class="service-icon">Danbooru</div><td>90% similarity</td><td>800 x 600</td>`);
    expect(iqdb[0].score).toBe(90);
    expect(iqdb[0].source).toBe("https://danbooru.donmai.us/post/1");
    expect(iqdb[0].evidence).toContain("Danbooru");

    const trace = traceParse({ result: [{ similarity: 0.9123, episode: 3, from: 75, image: "https://img.test/f.jpg", anilist: { id: 5, title: { english: "Work" } } }] });
    expect(trace[0].score).toBe(91.2);
    expect(trace[0].work).toBe("Work");
    expect(trace[0].source).toBe("https://anilist.co/anime/5");

    const ascii = asciiParse(`<div class="item-box"><a href="https://pixiv.net/3">p</a><img src="https://ascii2d.net/t.jpg"> 87%</div>`);
    expect(ascii[0].score).toBe(87);
    expect(ascii[0].source).toBe("https://pixiv.net/3");
  });

  it("百度识图解析：cardData 商品卡 + 瀑布流相似图片，无相似度分数", () => {
    const html = `<html><script>window.cardData =[{"cardName":"cardHeader","tplData":{"imageUrl":"https://x.test/q.jpg"}},{"cardName":"product","tplData":{"title":"相关商品","list":[{"imgurl":"https://t14.baidu.com/img.jpg","text":"￥48.53","source":"京东","buyurl":"https://item.jd.com/1.html","desc":"商品 &amp; 标题"}]}}];</script></html>`;
    expect(extractBaiduCardData(html).map((c) => c.cardName)).toEqual(["cardHeader", "product"]);
    const fromCards = parseBaiduHtml(html);
    expect(fromCards).toHaveLength(1);
    expect(fromCards[0]).toMatchObject({
      score: null,
      scoreKind: "none",
      title: "商品 & 标题",
      work: "京东",
      source: "https://item.jd.com/1.html",
      thumbnail: "https://t14.baidu.com/img.jpg",
      evidence: "￥48.53",
    });
    const similar = parseBaiduHtml(`<div class="general-imgcol-item-wrap"><a href="https://graph.baidu.com/pcpage/similar?image=http%3A%2F%2Fmms1.baidu.com%2Fit%2Fu%3D1%26fm%3D253&amp;session_id=x" class="general-imgcol-item"><img src="http://mms1.baidu.com/it/u=1&amp;fm=253"></a></div>`);
    expect(similar).toHaveLength(1);
    expect(similar[0].source).toBe("http://mms1.baidu.com/it/u=1&fm=253");
    expect(similar[0].thumbnail).toBe("http://mms1.baidu.com/it/u=1&fm=253");
    expect(similar[0].score).toBeNull();
  });

  it("baidu 结果页判定：首页的 index cardData 不算结果页", () => {
    const home = `<script>window.cardData =[{"cardName":"index","tplData":{"list":[{"title":"商品"}]}}];</script>`;
    expect(isBaiduResultHtml(home)).toBe(false);
    expect(isBaiduResultHtml("")).toBe(false);
    expect(isBaiduResultHtml(`<div class="general-imgcol-item-wrap"></div>`)).toBe(true);
    expect(isBaiduResultHtml(`<div class="graph-result-card"></div>`)).toBe(true);
    expect(isBaiduResultHtml(`<script>window.cardData =[{"cardName":"product","tplData":{"list":[]}}];</script>`)).toBe(true);
  });

  it("baidu 引擎：经 bsk startSession → open → cooperate sync → upload → get-html → stopSession", async () => {
    const calls: string[][] = [];
    let polls = 0;
    const bskCli = {
      startSession: async () => "sess1",
      stopSession: async (id: string) => { calls.push(["stop", id]); },
      run: async (args: string[]) => {
        calls.push(args);
        if (args[0] === "open") return { ok: true };
        if (args[0] === "cooperate") return { context_id: "ctx-1" };
        if (args[0] === "upload") return { file_names: ["t.png"] };
        if (args[0] === "get-html") {
          polls += 1;
          // 第一次仍是首页（index 卡）；第二次结果页只渲染了商品卡、相似图片瀑布流还没出来；
          // 第三次才带 general-imgcol-item，必须等到这一步才收工。
          if (polls === 1) return { html: `<script>window.cardData =[{"cardName":"index","tplData":{"list":[{"title":"商品"}]}}];</script>` };
          if (polls === 2) return { html: `<script>window.cardData =[{"cardName":"product","tplData":{"list":[{"desc":"A","buyurl":"https://item.jd.com/2.html","imgurl":"https://t.test/2.jpg"}]}}];</script>` };
          return { html: `<script>window.cardData =[{"cardName":"product","tplData":{"list":[{"desc":"A","buyurl":"https://item.jd.com/2.html","imgurl":"https://t.test/2.jpg"}]}}];</script><div class="general-imgcol-item-wrap"><a href="https://graph.baidu.com/pcpage/similar?image=http%3A%2F%2Fmms1.baidu.com%2Fit%2Fu%3D1" class="general-imgcol-item"><img src="http://mms1.baidu.com/it/u=1"></a></div>` };
        }
        return null;
      },
    } as never;
    const outcome = await baiduSearch({
      image: { bytes: Buffer.from([1, 2, 3]), mime: "image/png", filename: "t.png", size: 3, sha256: "x" },
      bskCli,
      timeoutMs: 10000,
    });
    expect(outcome.results).toHaveLength(2);
    expect(outcome.results[0].title).toBe("A");
    expect(outcome.results[1].thumbnail).toBe("http://mms1.baidu.com/it/u=1");
    expect(polls).toBe(3);
    expect(calls.some((c) => c[0] === "cooperate" && c.includes("sync"))).toBe(true);
    const upload = calls.find((c) => c[0] === "upload");
    expect(upload).toBeTruthy();
    expect(upload).toEqual(expect.arrayContaining(["--context", "ctx-1", "--selector", "input[type=file]", "--file"]));
    expect(calls.some((c) => c[0] === "stop" && c[1] === "sess1")).toBe(true);
  });

  it("图搜合并与可信度判断", () => {
    const merged = mergeCandidates([
      { engine: "saucenao", engines: [], scores: [], score: 80, scoreKind: "similarity", title: "", work: "W", characters: "", author: "", source: "https://pixiv.net/1", links: [], thumbnail: "", evidence: "" },
      { engine: "iqdb", engines: [], scores: [], score: 95, scoreKind: "similarity", title: "T", work: "", characters: "", author: "", source: "https://pixiv.net/1?utm_source=x", links: [], thumbnail: "", evidence: "" },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].engines).toEqual(["saucenao", "iqdb"]);
    expect(merged[0].score).toBe(95);
    expect(candidateKey({ source: "https://www.Pixiv.net/1/?utm_source=x#a" })).toBe("pixiv.net/1");
    expect(judge(merged, 60)).toMatchObject({ reliable: true, confidence: 95 });
    expect(judge([{ ...merged[0], score: 40 }], 60).reliable).toBe(false);
  });

  it("candidatesToImages 映射为 images[] 形状", () => {
    const images = candidatesToImages([{ at: null, candidates: [{ engine: "saucenao", engines: ["saucenao"], scores: [], score: 95, scoreKind: "similarity", title: "T", work: "W", characters: "", author: "", source: "https://pixiv.net/1", links: [], thumbnail: "https://img.test/1.jpg", evidence: "" }], engines: [], reliable: true, confidence: 95, note: "", failed: [], handoffs: [] }]);
    expect(images[0]).toMatchObject({ url: "https://img.test/1.jpg", pageUrl: "https://pixiv.net/1", title: "W · T", engine: "saucenao", score: 95 });
  });
});

describe("P2/P3 setting 键登记", () => {
  it("新增 P2/P3 键全部在 SETTING_FIELDS 中（section=browser）", () => {
    const specs = new Map(SETTING_FIELDS.map((f) => [f.key, f]));
    for (const key of Object.values(BROWSER_SETTING_KEYS)) {
      expect(specs.has(key), `missing setting field ${key}`).toBe(true);
    }
    for (const key of ["browser.engines", "browser.fallbackOrder", "browser.takeoverSearch", "browser.takeoverFetch", "browser.imageEngines", "browser.imageMinConfidence"]) {
      expect(specs.get(key)?.section).toBe("browser");
    }
    expect(specs.has("browser.deepseek.enabled")).toBe(false);
  });
});
