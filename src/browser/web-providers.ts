/**
 * web provider 注册骨架（P1 占位，不启用接管）。
 *
 * 阶段约束（2026-12-31）：P1 只注册 `browser-task` / `browser-task-fetch`
 * 两个 provider id，**不修改 profile 的 web.searchProvider / fetchProvider**，
 * 也不发任何上游搜索/抓取请求。搜索池与多引擎在 P2 接入，抓取与浏览器回退
 * 在 P3 接入；这里保留接口以稳定宿主注册契约。
 */

export interface BrowserSearchProvider {
  id: string;
  title: string;
  description: string;
  available: () => boolean;
  search(request: { query?: string; maxResults?: number }, signal?: AbortSignal): Promise<{ sources: unknown[]; truncated: boolean }>;
}

export interface BrowserFetchProvider {
  id: string;
  title: string;
  description: string;
  available: () => boolean;
  fetch(request: { url?: string }, signal?: AbortSignal): Promise<{ url: string; statusCode: number; body: { kind: "text"; content: string }; truncated: boolean }>;
}

export function createSearchProvider(): BrowserSearchProvider {
  return {
    id: "browser-task",
    title: "Browser task search",
    description: "P1 占位：搜索引擎池将在 P2 接入，当前不返回结果且不接管默认搜索。",
    available: () => false,
    async search() {
      return { sources: [], truncated: false };
    },
  };
}

export function createFetchProvider(): BrowserFetchProvider {
  return {
    id: "browser-task-fetch",
    title: "Browser task fetch",
    description: "P1 占位：页面抓取与浏览器回退将在 P3 接入，当前不接管默认抓取。",
    available: () => false,
    async fetch(request) {
      const url = String(request?.url || "").trim();
      return { url, statusCode: 501, body: { kind: "text", content: "" }, truncated: false };
    },
  };
}
