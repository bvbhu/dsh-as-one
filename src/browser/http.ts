/**
 * HTTP helpers shared by search engines, fetch router and image engines
 * (移植自源插件 src/image/http.mjs)。
 *
 * `assertPublicUrl` 拦非 http(s)、带账号密码与解析到内网的地址，防 SSRF；
 * `fetchWithProxy` 在全局 fetch 之上加 UA、超时与可选 undici ProxyAgent。
 */

import dns from "node:dns";
import net from "node:net";

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function ipv4Parts(address: string): number[] | null {
  const parts = String(address).split(".").map((part) => Number(part));
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

function isPublicIPv4(address: string): boolean {
  const parts = ipv4Parts(address);
  if (!parts) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function isPublicIPv6(address: string): boolean {
  const value = String(address).toLowerCase();
  if (value === "::" || value === "::1") return false;
  if (value.startsWith("::ffff:")) return isPublicIPv4(value.slice(7));
  if (value.startsWith("fc") || value.startsWith("fd")) return false;
  if (/^fe[89ab]/.test(value)) return false;
  if (value.startsWith("ff")) return false;
  return !value.startsWith("2001:db8");
}

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(String(address));
  if (family === 4) return isPublicIPv4(address);
  if (family === 6) return isPublicIPv6(address);
  return false;
}

/** Validate a URL argument; returns the parsed URL or throws a readable error. */
export async function assertPublicUrl(
  rawUrl: unknown,
  { lookup = dns.promises.lookup }: { lookup?: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>> } = {},
): Promise<URL> {
  let target: URL;
  try {
    target = new URL(String(rawUrl ?? ""));
  } catch {
    throw new Error(`不是合法的 URL: ${String(rawUrl)}`);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`只支持 http(s) URL（收到 ${target.protocol}）`);
  }
  if (target.username || target.password) throw new Error("URL 里不允许带账号密码");
  const host = target.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (!host) throw new Error("URL 没有主机名");
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new Error(`SSRF 拦截：${host} 是内网地址`);
    return target;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new Error(`域名解析失败: ${host}`);
  }
  const blocked = addresses.find((entry) => !isPublicAddress(entry?.address ?? ""));
  if (blocked) throw new Error(`SSRF 拦截：${host} 解析到内网地址 ${blocked.address ?? blocked}`);
  if (addresses.length === 0) throw new Error(`域名解析失败: ${host}`);
  return target;
}

let proxyDispatcherCache: { url: string; dispatcher: unknown } | undefined;
async function proxyDispatcher(proxyUrl: string): Promise<unknown> {
  if (proxyDispatcherCache && proxyDispatcherCache.url === proxyUrl) return proxyDispatcherCache.dispatcher;
  const { ProxyAgent } = await import("undici");
  const dispatcher = new ProxyAgent(proxyUrl);
  proxyDispatcherCache = { url: proxyUrl, dispatcher };
  return dispatcher;
}

function timeoutSignal(ms: number, outerSignal?: AbortSignal): AbortSignal {
  const signal = AbortSignal.timeout(Math.max(1000, Number(ms) || 45000));
  if (!outerSignal) return signal;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, outerSignal]);
  return signal;
}

/** One fetch with UA, proxy and timeout; never throws on HTTP status. */
export async function fetchWithProxy(
  url: string,
  init: RequestInit = {},
  { proxyUrl = "", timeoutMs = 45000, signal }: { proxyUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  let dispatcher: unknown;
  if (proxyUrl) {
    try {
      dispatcher = await proxyDispatcher(proxyUrl);
    } catch {
      dispatcher = undefined;
    }
  }
  const headers = { "user-agent": USER_AGENT, ...(init.headers as Record<string, string> | undefined) };
  return fetch(url, {
    ...init,
    headers,
    redirect: init.redirect ?? "follow",
    signal: init.signal ?? timeoutSignal(timeoutMs, signal),
    ...(dispatcher ? { dispatcher } : {}),
  } as RequestInit);
}

/** Read a response body with a hard byte cap; returns { bytes, truncated }. */
export async function readBytesCapped(response: Response, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  if (!response.body) return { bytes: Buffer.alloc(0), truncated: false };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    const buffer = Buffer.from(chunk as Uint8Array);
    if (size + buffer.length > maxBytes) {
      chunks.push(buffer.subarray(0, maxBytes - size));
      truncated = true;
      break;
    }
    chunks.push(buffer);
    size += buffer.length;
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

/** Download a public http(s) URL into a Buffer. */
export async function downloadImage(
  url: string,
  { maxBytes = 10 * 1024 * 1024, timeoutMs = 45000, proxyUrl = "", signal, lookup }: {
    maxBytes?: number;
    timeoutMs?: number;
    proxyUrl?: string;
    signal?: AbortSignal;
    lookup?: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>>;
  } = {},
): Promise<{ bytes: Buffer; mime: string; finalUrl: string }> {
  const target = await assertPublicUrl(url, lookup ? { lookup } : undefined);
  const response = await fetchWithProxy(target.toString(), { method: "GET", headers: { accept: "image/*,*/*;q=0.8" } }, { proxyUrl, timeoutMs, signal });
  if (!response.ok) throw new Error(`下载图片失败: HTTP ${response.status}`);
  const { bytes, truncated } = await readBytesCapped(response, maxBytes);
  if (truncated) throw new Error(`图片超过上限 ${Math.round(maxBytes / 1024)} KB`);
  if (bytes.length === 0) throw new Error("下载到的图片是空的");
  return { bytes, mime: String(response.headers.get("content-type") || "").split(";")[0].trim(), finalUrl: response.url || String(target) };
}

const TRANSIENT = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

export function isTransient(error: unknown): boolean {
  const err = error as { code?: string; cause?: { code?: string }; errno?: string; message?: string } | null;
  const codes = [err?.code, err?.cause?.code, err?.errno];
  if (codes.some((code) => TRANSIENT.has(String(code)))) return true;
  return /fetch failed|socket hang up|other side closed/i.test(String(err?.message || ""));
}

export function describeError(error: unknown): string {
  const message = String((error as { message?: string } | null)?.message || error);
  const err = error as { cause?: { code?: string }; code?: string } | null;
  const code = err?.cause?.code || err?.code;
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

export async function withRetry<T>(task: () => Promise<T>, { retries = 1, delayMs = 1200, signal }: { retries?: number; delayMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= retries || signal?.aborted || !isTransient(error)) throw error;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}
