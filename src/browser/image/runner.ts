/**
 * 图搜 runner（移植自源 src/image/runner.mjs）：单图或视频抽帧 → 归一化 → 各引擎搜索。
 * SauceNAO API Key 从 DSH 凭据中心读（SAUCENAO_API_KEY），不落日志。
 */

import { runSearch, type ImageRoundResult } from "./search.js";
import { normalizeImage } from "./input.js";
import { cropTop, extractFrames, resolveFfmpeg } from "./ffmpeg.js";
import { resolveKey } from "../dsh-credentials.js";
import type { BrowserConfig } from "../config.js";
import type { BskCli } from "../fetch/browser.js";

export interface ImageSearchOutcome {
  rounds: Array<ImageRoundResult & { at: number | null }>;
  reliable: boolean;
  confidence: number | null;
  note: string;
  image: Record<string, unknown>;
}

export async function runImageSearch({ image, video, at, engines, config, ctx, bskCli, signal }: {
  image?: string;
  video?: string;
  at?: number[];
  engines?: string[];
  config: BrowserConfig;
  ctx?: unknown;
  /** 百度识图（经 bsk 浏览器上传）需要。 */
  bskCli?: BskCli;
  signal?: AbortSignal;
}): Promise<ImageSearchOutcome> {
  const settings = {
    maxResults: config.imageMaxResults,
    timeoutMs: config.imageTimeoutMs,
    minConfidence: config.imageMinConfidence,
    cacheEnabled: config.cacheEnabled,
    cacheTtlHours: config.cacheTtlHours,
    proxyUrl: config.proxyUrl,
  };
  const requested = (Array.isArray(engines) && engines.length ? engines : config.imageEngines).filter((id) => config.imageEngines.includes(id));
  const apiKey = await resolveKey(ctx, "SAUCENAO_API_KEY");
  const root = config.root;
  const useCache = true;

  if (video) {
    const times = (Array.isArray(at) ? at : []).map((v) => Number(v)).filter((v) => Number.isFinite(v)).slice(0, 6);
    if (times.length === 0) throw new Error("给了 video 但没有合法 at 时间点（秒）");
    const ffmpeg = await resolveFfmpeg(config.ffmpegPath);
    if (!ffmpeg.ok) throw new Error(`需要 ffmpeg 才能抽帧：${ffmpeg.error}`);
    const frames = await extractFrames({ video: String(video), at: times, ffmpegPath: ffmpeg.path, signal });
    const rounds: Array<ImageRoundResult & { at: number | null }> = [];
    for (const frame of frames) {
      const normalized = await normalizeImage(`data:image/jpeg;base64,${frame.bytes.toString("base64")}`);
      const round = await runSearch({ image: normalized, engines: requested, settings, apiKey, bskCli, useCache, signal, root });
      rounds.push({ at: frame.at, ...round });
    }
    return {
      rounds,
      reliable: rounds.some((r) => r.reliable),
      confidence: rounds.reduce((m, r) => Math.max(m, r.confidence ?? -1), -1) || null,
      note: "",
      image: { kind: "video", frames: rounds.length },
    };
  }

  let normalized = await normalizeImage(String(image ?? ""));
  let cropped = false;
  if (config.imageCrop === "top") {
    const ffmpeg = await resolveFfmpeg(config.ffmpegPath);
    if (ffmpeg.ok) {
      const result = await cropTop({ bytes: normalized.bytes, ffmpegPath: ffmpeg.path, mime: normalized.mime });
      if (result.cropped) {
        normalized = await normalizeImage(`data:image/jpeg;base64,${result.bytes.toString("base64")}`);
        normalized.sourceUrl = undefined;
        cropped = true;
      }
    }
  }
  const round = await runSearch({ image: normalized, engines: requested, settings, apiKey, bskCli, useCache, signal, root });
  return {
    rounds: [{ at: null, ...round }],
    reliable: round.reliable,
    confidence: round.confidence,
    note: round.note,
    image: { kind: normalized.inputKind || "image", origin: normalized.origin, sha256: normalized.sha256, size: normalized.size, cropped },
  };
}

/** Map image-search candidates to the plugin's `images[]` shape. */
export function candidatesToImages(rounds: Array<ImageRoundResult | (ImageRoundResult & { at: number | null })>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const round of rounds) {
    for (const candidate of round.candidates || []) {
      const pageUrl = candidate.source || (candidate.links || [])[0] || "";
      const imageUrl = candidate.thumbnail || pageUrl;
      out.push({
        url: imageUrl,
        ...(candidate.thumbnail ? { thumbnail: candidate.thumbnail } : {}),
        ...(candidate.source ? { originUrl: candidate.source } : {}),
        alt: candidate.characters || candidate.work || candidate.title || candidate.evidence || "",
        ...(pageUrl ? { pageUrl } : {}),
        title: [candidate.work, candidate.title].filter(Boolean).join(" · "),
        engine: candidate.engine,
        ...(Number.isFinite(candidate.score) ? { score: candidate.score } : {}),
        ...(candidate.engines?.length > 1 ? { engines: candidate.engines } : {}),
      });
    }
  }
  return out.slice(0, 30);
}
