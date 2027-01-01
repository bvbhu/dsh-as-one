/**
 * ffmpeg 支持（移植自源 src/image/ffmpeg.mjs）：探测二进制、视频抽帧、裁剪上半张。
 * ffmpeg 可选：没有它时 video 输入 / crop:"top" 给出可读原因，不拖垮整个搜索。
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function candidates(): string[] {
  const list = ["ffmpeg"];
  const local = process.env.LOCALAPPDATA;
  const profile = process.env.USERPROFILE;
  if (local) {
    list.push(join(local, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
    list.push(join(local, "Programs", "ffmpeg", "bin", "ffmpeg.exe"));
  }
  if (profile) {
    list.push(join(profile, "scoop", "shims", "ffmpeg.exe"));
    list.push(join(profile, "ffmpeg", "bin", "ffmpeg.exe"));
  }
  list.push(
    "C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe",
    "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe",
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
    "D:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe",
    "/usr/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/opt/homebrew/bin/ffmpeg",
  );
  return list;
}

function run(file: string, args: string[], timeoutMs = 30000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr || "") }));
      else resolvePromise({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

let cached: { key: string; value: { path: string; ok: boolean; detected?: boolean; error?: string } } | undefined;

export async function resolveFfmpeg(preferred?: string): Promise<{ path: string; ok: boolean; detected?: boolean; error?: string }> {
  const wanted = String(preferred || "").trim() || String(process.env.FFMPEG_PATH || "").trim();
  const key = wanted || "(auto)";
  if (cached && cached.key === key) return cached.value;
  const list = wanted ? [wanted, ...candidates()] : candidates();
  let reason = "";
  for (const candidate of [...new Set(list)]) {
    if (candidate !== "ffmpeg" && !existsSync(candidate)) continue;
    try {
      await run(candidate, ["-version"], 8000);
      cached = { key, value: { path: candidate, ok: true, detected: candidate !== wanted } };
      return cached.value;
    } catch (error) {
      const err = error as { code?: string; message?: string };
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        reason = `无法启动 ffmpeg（${err.code}）：进程禁止 spawn，请在宿主里运行或手动指定可用路径`;
        break;
      }
      if (err?.code === "ENOENT") continue;
      if (!reason) reason = `${candidate}: ${String(err?.message || error).slice(0, 120)}`;
    }
  }
  cached = { key, value: { path: "", ok: false, error: reason || "没有找到 ffmpeg（可在设置页填写路径，或设置 FFMPEG_PATH）" } };
  return cached.value;
}

async function withTempDir<T>(task: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-image-search-"));
  try {
    return await task(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Extract one frame per timestamp (seconds) as JPEG; returns [{ at, path, bytes }]. */
export async function extractFrames({ video, at = [], ffmpegPath, signal }: {
  video: string;
  at?: number[];
  ffmpegPath?: string;
  signal?: AbortSignal;
}): Promise<Array<{ at: number; path: string; bytes: Buffer }>> {
  const ffmpeg = await resolveFfmpeg(ffmpegPath);
  if (!ffmpeg.ok) throw new Error(ffmpeg.error || "ffmpeg 不可用");
  const source = String(video || "").trim();
  if (!source || !existsSync(source)) throw new Error(`视频不存在: ${source}`);
  const times = (Array.isArray(at) ? at : [at]).map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 0);
  if (times.length === 0) throw new Error("at 里没有合法时间点（秒）");
  return withTempDir(async (dir) => {
    const frames: Array<{ at: number; path: string; bytes: Buffer }> = [];
    for (const [index, seconds] of times.entries()) {
      if (signal?.aborted) break;
      const out = join(dir, `frame-${index}.jpg`);
      await run(ffmpeg.path, ["-v", "error", "-ss", String(seconds), "-i", source, "-frames:v", "1", "-vf", "scale=720:-1", "-q:v", "3", "-y", out]).catch(() => undefined);
      if (!existsSync(out)) continue;
      frames.push({ at: seconds, path: out, bytes: await readFile(out) });
    }
    if (frames.length === 0) throw new Error("抽帧失败（时间点超出视频长度？）");
    return frames;
  });
}

/** Crop to the top half via ffmpeg. */
export async function cropTop({ bytes, ffmpegPath, mime }: { bytes: Buffer; ffmpegPath?: string; mime: string }): Promise<{ bytes: Buffer; mime?: string; note?: string; cropped: boolean }> {
  return cropRegion({ bytes, ffmpegPath, mime, region: { xMin: 0, yMin: 0, xMax: 1, yMax: 0.5 } });
}

/** 按 DSH 的归一化区域（0..1 比例）裁剪查图区域；ffmpeg 不可用时如实回落整图。 */
export async function cropRegion({ bytes, ffmpegPath, mime, region }: {
  bytes: Buffer;
  ffmpegPath?: string;
  mime: string;
  region: { xMin: number; yMin: number; xMax: number; yMax: number };
}): Promise<{ bytes: Buffer; mime?: string; note?: string; cropped: boolean }> {
  const r = region;
  const valid = [r.xMin, r.yMin, r.xMax, r.yMax].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
    && r.xMax > r.xMin && r.yMax > r.yMin;
  if (!valid) return { bytes, note: "区域坐标非法，改用整张图", cropped: false };
  const ffmpeg = await resolveFfmpeg(ffmpegPath);
  if (!ffmpeg.ok) return { bytes, note: ffmpeg.error, cropped: false };
  return withTempDir(async (dir) => {
    const ext = mime === "image/png" ? ".png" : ".jpg";
    const input = join(dir, `in${ext}`);
    const output = join(dir, "out.jpg");
    await writeFile(input, bytes);
    const filter = `crop=iw*${r.xMax - r.xMin}:ih*${r.yMax - r.yMin}:iw*${r.xMin}:ih*${r.yMin}`;
    await run(ffmpeg.path, ["-v", "error", "-i", input, "-vf", filter, "-q:v", "3", "-y", output]).catch(() => undefined);
    if (!existsSync(output)) return { bytes, note: "裁剪失败，改用整张图", cropped: false };
    return { bytes: await readFile(output), mime: "image/jpeg", note: "已按区域裁剪", cropped: true };
  });
}
