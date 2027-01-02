/**
 * 图搜编排（移植自源 src/image/search.mjs）：并发跑选中引擎、规范化并缓存候选、
 * 合并同一页面命中、按相似度阈值给出「可采信/只当线索」措辞。
 */

import { cacheKey, dropExpired, getCached, putCached, readCache, writeCache, type ImageCache } from "./cache.js";
import { ENGINE_MAP } from "./config.js";
import { describeError, withRetry } from "../http.js";
import type { NormalizedImage } from "./input.js";
import * as ascii2d from "./engines/ascii2d.js";
import * as baidu from "./engines/baidu.js";
import * as iqdb from "./engines/iqdb.js";
import * as saucenao from "./engines/saucenao.js";
import * as tracemoe from "./engines/tracemoe.js";
import { engines as urlEngines } from "./engines/urlengines.js";
import type { ImageCandidate } from "./engines/saucenao.js";
import type { BskCli } from "../fetch/browser.js";

const BYTES_ENGINES: Record<string, { search: (args: { image: NormalizedImage; apiKey?: string; timeoutMs?: number; proxyUrl?: string; bskCli?: BskCli; signal?: AbortSignal }) => Promise<{ results: ImageCandidate[]; note?: string }> }> = { saucenao, iqdb, tracemoe, ascii2d, baidu };

export const UPLOAD_ENGINES = Object.keys(BYTES_ENGINES);
export const URL_ENGINES = Object.keys(urlEngines);

export interface MergedCandidate extends ImageCandidate {
  engine: string;
  engines: string[];
  scores: Array<{ engine: string; score: number }>;
}

export interface ImageSearchSettings {
  maxResults: number;
  timeoutMs: number;
  minConfidence: number;
  cacheEnabled: boolean;
  cacheTtlHours: number;
  proxyUrl?: string;
}

export function enginesFor(ids: string[]): string[] {
  return ids.filter((id) => ENGINE_MAP.has(id));
}

function engineSearch(id: string): { search: (args: Record<string, unknown>) => Promise<{ results: ImageCandidate[]; note?: string; handoff?: string }>; needs: "bytes" | "url" } | null {
  if (BYTES_ENGINES[id]) return { search: BYTES_ENGINES[id].search as (args: Record<string, unknown>) => Promise<{ results: ImageCandidate[]; note?: string }>, needs: "bytes" };
  if (id === "yandex" || id === "lens") return { search: urlEngines[id].search as (args: Record<string, unknown>) => Promise<{ results: ImageCandidate[]; note?: string; handoff?: string }>, needs: "url" };
  return null;
}

function sortByScore(list: ImageCandidate[]): ImageCandidate[] {
  return [...list].sort((left, right) => {
    const leftScore = Number.isFinite(left.score) ? Number(left.score) : -1;
    const rightScore = Number.isFinite(right.score) ? Number(right.score) : -1;
    return rightScore - leftScore;
  });
}

function normalizeCandidates(engineId: string, raw: ImageCandidate[], maxResults: number): MergedCandidate[] {
  return sortByScore(Array.isArray(raw) ? raw : [])
    .slice(0, maxResults)
    .map((item) => ({
      engine: engineId,
      engines: [engineId],
      scores: [],
      score: Number.isFinite(item.score) ? item.score : null,
      scoreKind: item.scoreKind || "none",
      title: String(item.title || ""),
      work: String(item.work || ""),
      characters: String(item.characters || ""),
      author: String(item.author || ""),
      tags: String(item.tags || ""),
      source: String(item.source || ""),
      links: Array.isArray(item.links) ? item.links.slice(0, 4) : [],
      thumbnail: String(item.thumbnail || ""),
      evidence: String(item.evidence || ""),
    }));
}

export function candidateKey(candidate: { source?: string; engine?: string; work?: string; title?: string }): string {
  const source = String(candidate.source || "").trim();
  if (source) {
    try {
      const url = new URL(source);
      url.hash = "";
      const junk = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref", "referrer", "fbclid", "gclid"];
      for (const name of junk) url.searchParams.delete(name);
      const host = url.host.toLowerCase().replace(/^www\./, "");
      const path = url.pathname.replace(/\/+$/, "");
      return `${host}${path}${url.search}`;
    } catch {
      return source.toLowerCase();
    }
  }
  return `${candidate.engine}:${candidate.work}|${candidate.title}`.toLowerCase();
}

export function mergeCandidates(candidates: MergedCandidate[]): MergedCandidate[] {
  const merged = new Map<string, MergedCandidate>();
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        ...candidate,
        engines: [candidate.engine],
        scores: Number.isFinite(candidate.score) ? [{ engine: candidate.engine, score: Number(candidate.score) }] : [],
      });
      continue;
    }
    existing.engines = [...new Set([...existing.engines, candidate.engine])];
    if (Number.isFinite(candidate.score)) existing.scores.push({ engine: candidate.engine, score: Number(candidate.score) });
    if (existing.score === null || (Number.isFinite(candidate.score) && Number(candidate.score) > Number(existing.score))) {
      existing.score = candidate.score;
      existing.scoreKind = candidate.scoreKind;
      existing.engine = candidate.engine;
    }
    for (const field of ["title", "work", "characters", "author", "tags", "source", "thumbnail", "evidence"] as const) {
      const current = String(existing[field] || "");
      const next = String(candidate[field] || "");
      if (next.length > current.length) existing[field] = next;
    }
    existing.links = [...new Set([...existing.links, ...candidate.links])].slice(0, 4);
  }
  return [...merged.values()];
}

export function judge(candidates: MergedCandidate[], minConfidence: number): { reliable: boolean; confidence: number | null; reason: string } {
  const scored = candidates.filter((candidate) => Number.isFinite(candidate.score) && candidate.scoreKind === "similarity");
  if (scored.length === 0) {
    return { reliable: false, confidence: null, reason: "没有引擎给出相似度（只有页面链接），这些结果只是线索" };
  }
  const best = Math.max(...scored.map((candidate) => Number(candidate.score)));
  const works = [...new Set(scored.filter((candidate) => Number(candidate.score) >= Math.min(best, 70)).map((candidate) => (candidate.work || candidate.title || "").toLowerCase()))];
  const reliable = best >= minConfidence;
  const notes: string[] = [];
  if (!reliable) notes.push(`最高相似度 ${best.toFixed(1)}% 低于阈值 ${minConfidence}%：只当线索，不要据此下结论`);
  if (reliable && works.filter(Boolean).length > 1) notes.push("高分候选指向多个不同作品，存在矛盾，需人工确认");
  return { reliable, confidence: best, reason: notes.join("；") };
}

function flattenCarried(carried: Array<{ engine: string; items: MergedCandidate[] }>): MergedCandidate[] {
  const out: MergedCandidate[] = [];
  for (const entry of carried) for (const item of entry.items) out.push({ ...item, engine: entry.engine });
  return out;
}

export interface ImageRoundResult {
  candidates: MergedCandidate[];
  engines: Array<Record<string, unknown>>;
  reliable: boolean;
  confidence: number | null;
  note: string;
  failed: string[];
  handoffs: Array<{ engine: string; url: string }>;
}

export async function runSearch({ image, engines, settings, apiKey, bskCli, useCache = true, signal, root }: {
  image: NormalizedImage;
  engines: string[];
  settings: ImageSearchSettings;
  apiKey?: string;
  /** 仅经 bsk 浏览器的引擎（baidu）需要；缺省时该引擎报失败、其他引擎照常。 */
  bskCli?: BskCli;
  useCache?: boolean;
  signal?: AbortSignal;
  root?: string;
}): Promise<ImageRoundResult> {
  const wanted = enginesFor(engines);
  const maxResults = settings.maxResults;
  const ttl = settings.cacheEnabled && useCache ? settings.cacheTtlHours : 0;
  const cache: ImageCache | null = root && ttl > 0 ? dropExpired(readCache(root), settings.cacheTtlHours) : null;
  const carried: Array<{ engine: string; items: MergedCandidate[] }> = [];
  const reports: Array<Record<string, unknown>> = [];

  const tasks = wanted.map(async (engineId) => {
    const engine = engineSearch(engineId);
    if (!engine) {
      reports.push({ id: engineId, status: "skipped", count: 0, note: "未知引擎" });
      return;
    }
    if (engine.needs === "url" && !image.sourceUrl) {
      reports.push({ id: engineId, status: "skipped", count: 0, note: "只接受公网图片 URL；本地文件/ data URL 跳过" });
      return;
    }
    const key = cacheKey({ sha256: image.sha256, engine: engineId, maxResults });
    if (cache) {
      const hit = getCached(cache, key, settings.cacheTtlHours);
      if (hit) {
        const items = hit.items.map((item) => ({ ...(item as unknown as MergedCandidate), engine: engineId }));
        carried.push({ engine: engineId, items });
        reports.push({ id: engineId, status: "cached", count: items.length, ms: Math.round(hit.ageMs / 1000) });
        return;
      }
    }
    const started = Date.now();
    try {
      const outcome = await withRetry(() => engine.needs === "url"
        ? engine.search({ imageUrl: image.sourceUrl, timeoutMs: settings.timeoutMs, proxyUrl: settings.proxyUrl, signal })
        : engine.search({ image, apiKey, bskCli, timeoutMs: settings.timeoutMs, proxyUrl: settings.proxyUrl, signal }));
      const items = normalizeCandidates(engineId, Array.isArray(outcome?.results) ? outcome.results : [], maxResults);
      const report: Record<string, unknown> = { id: engineId, status: items.length > 0 ? "ok" : "empty", count: items.length, ms: Date.now() - started };
      if (outcome?.note) report.note = String(outcome.note);
      if (outcome && "handoff" in outcome && outcome.handoff) report.handoff = String(outcome.handoff);
      reports.push(report);
      if (items.length > 0) {
        carried.push({ engine: engineId, items });
        if (cache) putCached(cache, key, items as unknown as Array<Record<string, unknown>>);
      }
    } catch (error) {
      reports.push({ id: engineId, status: "fail", count: 0, ms: Date.now() - started, error: describeError(error).slice(0, 200) });
    }
  });

  await Promise.all(tasks);
  if (cache && root) {
    try { writeCache(root, cache); } catch { /* read-only cache dir */ }
  }

  const merged = mergeCandidates(flattenCarried(carried)).map((candidate) => ({
    ...candidate,
    scores: candidate.scores.sort((left, right) => right.score - left.score).slice(0, 4),
  }));
  merged.sort((left, right) => {
    const leftScore = Number.isFinite(left.score) ? Number(left.score) : -1;
    const rightScore = Number.isFinite(right.score) ? Number(right.score) : -1;
    if (rightScore !== leftScore) return rightScore - leftScore;
    return left.engines.length - right.engines.length;
  });

  const judgement = judge(merged, settings.minConfidence);
  const failed = reports.filter((report) => report.status === "fail");
  const handoffs = reports.filter((report) => report.handoff).map((report) => ({ engine: String(report.id), url: String(report.handoff) }));
  return {
    candidates: merged,
    engines: reports.sort((left, right) => String(left.id).localeCompare(String(right.id))),
    reliable: judgement.reliable,
    confidence: judgement.confidence,
    note: judgement.reason,
    failed: failed.map((report) => `${String(report.id)}: ${String(report.error)}`),
    handoffs,
  };
}
