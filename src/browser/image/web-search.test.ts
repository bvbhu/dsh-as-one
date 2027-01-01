/**
 * DSH `searchImages` 接管的零网络单测（2027-01-01）：
 * 纯解析与映射 + 用 stub fetch 覆盖免 key 文搜图回退链和 provider 委托。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capImageSources,
  candidatesToImageSources,
  createImageSearch,
  extractVqd,
  parseDdgImages,
  parseSearxngImages,
  searchTextToImage,
  type WebImageSearchSource,
} from "./web-search.js";
import { createSearchProvider } from "../web-providers.js";
import { normalizeBrowserConfig } from "../config.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const SEARXNG_HTML = `
<html><body>
<article class="result result-images">
  <div class="img_container">
    <a class="img_link" href="https://cdn.example.com/cat-orig.jpg">
      <img src="/img?url=cat" data-src="https://cdn.example.com/cat-orig.jpg" alt="一只猫" />
    </a>
  </div>
  <div class="title"><a href="https://page.example.com/cat">Cute cat page</a></div>
</article>
<article class="result result-images">
  <a href="https://cdn.example.com/dog.jpg"><img src="https://proxy.example.com/dog-thumb.jpg" alt="dog" /></a>
  <div class="title"><a href="https://page.example.com/dog">Dog page</a></div>
</article>
</body></html>`;

describe("searchImages 解析器（DSH 同形状输入输出）", () => {
  it("SearXNG 图片分类 HTML → 来源页 + 图片地址 + 缩略图/原图", () => {
    const sources = parseSearxngImages(SEARXNG_HTML, 10, "https://searx.be");
    expect(sources).toHaveLength(2);
    expect(sources[0]?.url).toBe("https://page.example.com/cat");
    expect(sources[0]?.title).toBe("Cute cat page");
    expect(sources[0]?.image.url).toBe("https://searx.be/img?url=cat");
    expect(sources[0]?.image.thumbnailUrl).toBe("https://searx.be/img?url=cat");
    expect(sources[0]?.image.originUrl).toBe("https://cdn.example.com/cat-orig.jpg");
    expect(sources[0]?.image.alt).toBe("一只猫");
    expect(sources[1]?.image.url).toBe("https://proxy.example.com/dog-thumb.jpg");
    expect(sources[1]?.image.originUrl).toBe("https://cdn.example.com/dog.jpg");
  });

  it("DDG Images i.js JSON → DSH sources/image 结构", () => {
    const sources = parseDdgImages({
      results: [
        { image: "https://img.example.com/a.jpg", thumbnail: "https://thumb.example.com/a.jpg", url: "https://page.example.com/a", title: "A" },
        { image: "https://img.example.com/b.jpg", url: "", title: "" },
      ],
    }, 10);
    expect(sources).toHaveLength(2);
    expect(sources[0]?.url).toBe("https://page.example.com/a");
    expect(sources[0]?.image.url).toBe("https://img.example.com/a.jpg");
    expect(sources[0]?.image.thumbnailUrl).toBe("https://thumb.example.com/a.jpg");
    expect(sources[0]?.image.alt).toBe("A");
    expect(sources[1]?.url).toBe("https://img.example.com/b.jpg");
    expect(sources[1]?.image.thumbnailUrl).toBeUndefined();
  });

  it("extractVqd 从 DDG 页面取令牌", () => {
    expect(extractVqd('<script>var vqd="4-12345.678";</script>')).toBe("4-12345.678");
    expect(extractVqd("没有令牌")).toBe("");
  });

  it("图搜候选映射：缺图片地址则丢弃，按页面+图片去重", () => {
    const base = {
      score: 90, scoreKind: "similarity" as const, title: "标题", work: "作品", characters: "", author: "",
      tags: "", source: "https://pixiv.example/art/1", links: [], thumbnail: "https://img.example/1.jpg", evidence: "",
    };
    const sources = candidatesToImageSources([
      { ...base, engine: "saucenao", engines: ["saucenao"], scores: [] },
      { ...base, engine: "iqdb", engines: ["iqdb"], scores: [] },
      { ...base, engine: "ascii2d", engines: ["ascii2d"], scores: [], thumbnail: "" },
    ], 10);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.url).toBe("https://pixiv.example/art/1");
    expect(sources[0]?.title).toBe("作品 · 标题");
    expect(sources[0]?.image.url).toBe("https://img.example/1.jpg");
    expect(sources[0]?.image.originUrl).toBe("https://pixiv.example/art/1");
    expect(sources[0]?.image.alt).toBe("作品");
  });

  it("capImageSources 按 maxResults 截断并标记 truncated", () => {
    const sources: WebImageSearchSource[] = [1, 2, 3].map((i) => ({
      url: `https://page.example/${i}`, image: { url: `https://img.example/${i}.jpg` },
    }));
    expect(capImageSources(sources, 2)).toEqual({ sources: sources.slice(0, 2), truncated: true });
    expect(capImageSources(sources, 5)).toEqual({ sources, truncated: false });
  });
});

describe("searchImages 兜底链与 provider 委托", () => {
  it("SearXNG 无结果时回落 DDG Images（stub fetch，零网络）", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (href.includes("/search?") && href.includes("categories=images")) {
        return new Response("<html><body>无结果</body></html>", { status: 200 });
      }
      if (href === "https://duckduckgo.com/?q=cat&iax=images&ia=images") {
        return new Response('<script>var vqd="4-test";</script>', { status: 200 });
      }
      if (href.includes("duckduckgo.com/i.js")) {
        return new Response(JSON.stringify({ results: [{ image: "https://img.example/ddg.jpg", url: "https://page.example/ddg", title: "DDG" }] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const sources = await searchTextToImage({ query: "cat", maxResults: 4, timeoutMs: 4000 });
    expect(sources).toHaveLength(1);
    expect(sources[0]?.image.url).toBe("https://img.example/ddg.jpg");
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("duckduckgo.com/i.js"))).toBe(true);
  });

  it("createImageSearch 输出严格符合 DSH 契约，空输入返回空集", async () => {
    const imageSearch = createImageSearch({ getConfig: () => normalizeBrowserConfig({}) });
    expect(await imageSearch.searchImages({})).toEqual({ sources: [], truncated: false });
  });

  it("createSearchProvider 注入 imageSearch 后暴露 searchImages 并委托", async () => {
    const expected = { sources: [{ url: "https://page.example/1", image: { url: "https://img.example/1.jpg" } }], truncated: false };
    const provider = createSearchProvider({
      getConfig: () => normalizeBrowserConfig({}),
      pool: { run: async () => ({ sources: [], truncated: false }) },
      imageSearch: { searchImages: vi.fn(async () => expected) },
    });
    expect(provider.searchImages).toBeDefined();
    expect(await provider.searchImages?.({ query: "cat", maxResults: 3 })).toEqual(expected);
  });

  it("imageSearch 抛错时 provider 如实降级为空集，不把异常抛给 DSH", async () => {
    const provider = createSearchProvider({
      getConfig: () => normalizeBrowserConfig({}),
      pool: { run: async () => ({ sources: [], truncated: false }) },
      imageSearch: { searchImages: vi.fn(async () => { throw new Error("上游超时"); }) },
    });
    expect(await provider.searchImages?.({ query: "cat" })).toEqual({ sources: [], truncated: false });
  });
});
