/** trace.moe — 移植自源 src/image/engines/tracemoe.mjs。 */
import { fetchWithProxy } from "../../http.js";
import { imageForm, jsonOf, tidy } from "../../html.js";
import type { ImageCandidate } from "./saucenao.js";

export const id = "tracemoe";
export const label = "trace.moe";
export const needs = "bytes";

const ENDPOINT = "https://api.trace.moe/search?anilistInfo";

function formatTime(seconds: unknown): string {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

function anilistTitle(anilist: Record<string, unknown> | undefined): string {
  if (!anilist) return "";
  const titles = (anilist.title && typeof anilist.title === "object" ? anilist.title : {}) as Record<string, unknown>;
  const synonyms = Array.isArray(anilist.synonyms) ? anilist.synonyms : [];
  return tidy(titles.english || titles.romaji || titles.native || synonyms[0] || "", 110);
}

export function parseResults(payload: unknown): ImageCandidate[] {
  const list = Array.isArray((payload as { result?: unknown[] } | null)?.result)
    ? (payload as { result: Array<Record<string, unknown>> }).result : [];
  const results: ImageCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const similarity = Number(entry?.similarity);
    const anilist = entry?.anilist && typeof entry.anilist === "object" ? entry.anilist as Record<string, unknown> : undefined;
    const work = anilistTitle(anilist);
    const episode = entry?.episode ?? entry?.episode_start ?? "";
    const key = `${work}|${String(episode)}`;
    if (work && seen.has(key)) continue;
    if (work) seen.add(key);
    const from = Number(entry?.from);
    results.push({
      score: Number.isFinite(similarity) ? Math.round(similarity * 1000) / 10 : null,
      scoreKind: "similarity",
      title: episode === "" ? formatTime(from) : `episode ${String(episode)} · ${formatTime(from)}`,
      work,
      characters: "",
      author: "",
      source: anilist?.id ? `https://anilist.co/anime/${String(anilist.id)}` : String(entry?.image || ""),
      links: entry?.video ? [String(entry.video)] : [],
      thumbnail: entry?.image ? String(entry.image) : "",
      evidence: tidy(entry?.filename || "", 90),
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
  const response = await fetchWithProxy(ENDPOINT, { method: "POST", body: imageForm(image, { field: "image" }) }, { timeoutMs, proxyUrl, signal });
  if (!response.ok) throw new Error(`trace.moe HTTP ${response.status}`);
  const payload = await jsonOf(response);
  if (payload?.error) throw new Error(`trace.moe 报错: ${String(payload.error).slice(0, 120)}`);
  const results = parseResults(payload);
  return { results, note: results.length === 0 ? "不是动画画面（trace.moe 只索引番剧截帧）" : "" };
}
