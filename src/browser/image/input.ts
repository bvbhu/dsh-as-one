/**
 * 图搜输入归一（移植自源 src/image/input.mjs）：
 * local path | http(s) URL | data:image/...;base64 → { bytes, mime, filename, sha256, sourceUrl }。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { downloadImage } from "../http.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const EXT_MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".gif": "image/gif", ".bmp": "image/bmp", ".avif": "image/avif",
};

export interface NormalizedImage {
  bytes: Buffer;
  mime: string;
  filename: string;
  size: number;
  sha256: string;
  inputKind?: string;
  origin?: string;
  sourceUrl?: string;
}

export function sniffMime(bytes: Buffer, fallback = ""): string {
  if (!bytes || bytes.length < 12) return fallback || "application/octet-stream";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.subarray(0, 3).toString("ascii") === "avif") return "image/avif";
  if (bytes.subarray(4, 12).toString("ascii").startsWith("ftyp")) return "image/avif";
  return fallback || "application/octet-stream";
}

function filenameFor(mime: string, hint?: string): string {
  const ext = Object.entries(EXT_MIME).find(([, value]) => value === mime)?.[0]
    ?? ({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" }[mime] ?? ".png");
  if (hint) return hint.includes(".") ? hint : `${hint}${ext}`;
  return `image${ext}`;
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeDataUrl(value: string): { bytes: Buffer; mime: string } {
  const match = /^data:([^;,]*)((?:;[^;,]*)*?),(.*)$/s.exec(value);
  if (!match) throw new Error("data URL 格式不对（应为 data:image/...;base64,...）");
  const rawMime = match[1] || "image/png";
  if (!/^image\//i.test(rawMime)) throw new Error(`data URL 不是图片: ${rawMime}`);
  const isBase64 = /;base64/i.test(match[2] || "");
  const bytes = isBase64 ? Buffer.from(match[3], "base64") : Buffer.from(decodeURIComponent(match[3]), "binary");
  if (bytes.length === 0) throw new Error("data URL 解码后为空");
  return { bytes, mime: rawMime.toLowerCase() };
}

function readLocalFile(input: string): { path: string; bytes: Buffer; hint: string } {
  const path = isAbsolute(input) ? input : resolve(input);
  if (!existsSync(path)) throw new Error(`图片不存在: ${path}`);
  const info = statSync(path);
  if (!info.isFile()) throw new Error(`不是文件: ${path}`);
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`图片超过上限 ${Math.round(MAX_IMAGE_BYTES / 1024)} KB: ${path}`);
  return { path, bytes: readFileSync(path), hint: basename(path) };
}

function finish(bytes: Buffer, mime: string, filename: string, meta: Partial<NormalizedImage>): NormalizedImage {
  if (!/^image\//i.test(mime)) throw new Error(`不是受支持的图片格式（识别为 ${mime}）`);
  return { bytes, mime, filename, size: bytes.length, sha256: sha256(bytes), ...meta };
}

export async function normalizeImage(image: string, { maxBytes = MAX_IMAGE_BYTES }: { maxBytes?: number } = {}): Promise<NormalizedImage> {
  if (typeof image !== "string" || !image.trim()) throw new Error("image 参数为空");
  const input = image.trim();
  if (/^data:/i.test(input)) {
    const { bytes, mime } = decodeDataUrl(input);
    if (bytes.length > maxBytes) throw new Error(`图片超过上限 ${Math.round(maxBytes / 1024)} KB`);
    return finish(bytes, mime, filenameFor(mime), { inputKind: "data-url", origin: "data URL" });
  }
  if (/^https?:\/\//i.test(input)) {
    const download = await downloadImage(input, { maxBytes });
    const mime = download.mime && /^image\//i.test(download.mime) ? download.mime : sniffMime(download.bytes, "image/jpeg");
    return finish(download.bytes, mime, filenameFor(mime), { inputKind: "url", origin: input, sourceUrl: download.finalUrl || input });
  }
  const file = readLocalFile(input);
  if (file.bytes.length > maxBytes) throw new Error(`图片超过上限 ${Math.round(maxBytes / 1024)} KB`);
  const ext = extname(file.path).toLowerCase();
  const mime = sniffMime(file.bytes, EXT_MIME[ext] || "image/jpeg");
  return finish(file.bytes, mime, file.hint, { inputKind: "path", origin: file.path });
}
