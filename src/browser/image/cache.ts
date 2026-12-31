/** 图搜结果缓存（移植自源 src/image/cache.mjs）：`<root>/cache.json`。 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION = 1;
const MAX_ENTRIES = 400;

export interface ImageCacheEntry {
  ts: number;
  items: Array<Record<string, unknown>>;
}
export interface ImageCache {
  version: number;
  entries: Record<string, ImageCacheEntry>;
}

export function cachePath(root: string): string {
  return join(root, "cache.json");
}

function emptyCache(): ImageCache {
  return { version: VERSION, entries: {} };
}

export function readCache(root: string): ImageCache {
  const file = cachePath(root);
  if (!existsSync(file)) return emptyCache();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, ImageCacheEntry> };
    if (!parsed || typeof parsed !== "object" || !parsed.entries) return emptyCache();
    return { version: VERSION, entries: parsed.entries };
  } catch {
    return emptyCache();
  }
}

export function writeCache(root: string, cache: ImageCache): ImageCache {
  const entries = Object.entries(cache.entries || {})
    .sort((left, right) => Number(right[1]?.ts || 0) - Number(left[1]?.ts || 0))
    .slice(0, MAX_ENTRIES);
  const payload = { version: VERSION, entries: Object.fromEntries(entries) };
  mkdirSync(root, { recursive: true });
  const file = cachePath(root);
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(payload, null, 1)}\n`, "utf8");
  renameSync(temporary, file);
  return payload;
}

export function cacheKey({ sha256, engine, maxResults }: { sha256: string; engine: string; maxResults: number }): string {
  return `${sha256}:${engine}:${maxResults}`;
}

export function getCached(cache: ImageCache, key: string, ttlHours: number): { items: Array<Record<string, unknown>>; ageMs: number } | null {
  if (!(ttlHours > 0)) return null;
  const entry = cache.entries[key];
  if (!entry || !Array.isArray(entry.items)) return null;
  const age = Date.now() - Number(entry.ts || 0);
  if (age > ttlHours * 3600 * 1000) return null;
  return { items: entry.items, ageMs: age };
}

export function putCached(cache: ImageCache, key: string, items: Array<Record<string, unknown>>): ImageCache {
  cache.entries[key] = { ts: Date.now(), items };
  return cache;
}

export function dropExpired(cache: ImageCache, ttlHours: number): ImageCache {
  if (!(ttlHours > 0)) return cache;
  const cutoff = Date.now() - ttlHours * 3600 * 1000;
  for (const [key, entry] of Object.entries(cache.entries)) {
    if (Number(entry?.ts || 0) < cutoff) delete cache.entries[key];
  }
  return cache;
}
