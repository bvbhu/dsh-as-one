/**
 * Small HTML helpers shared by the search engines and image engines
 * (移植自源插件 src/image/engines/shared.mjs)。
 */

import { readBytesCapped } from "./http.js";

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  laquo: "«", raquo: "»", middot: "·", copy: "©", reg: "®",
};

export interface ImagePayload {
  bytes: Buffer;
  mime: string;
  filename?: string;
}

export function decodeEntities(text: string): string {
  return String(text || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    const named = NAMED[entity.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** Strip markup to readable text: script/style removed, tags → spaces, entities decoded. */
export function htmlText(html: string): string {
  return decodeEntities(
    String(html)
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function absoluteUrl(href: string, base: string): string {
  const value = String(href || "").trim();
  if (!value) return "";
  if (value.startsWith("//")) return `https:${value}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  try {
    return new URL(value, base).toString();
  } catch {
    return "";
  }
}

/** Multipart body for an engine upload; extra fields keep their order. */
export function imageForm(image: ImagePayload, { field = "file", extra = [] }: { field?: string; extra?: Array<[string, string]> } = {}): FormData {
  const form = new FormData();
  form.append(field, new Blob([image.bytes as unknown as BlobPart], { type: image.mime }), image.filename || "image.png");
  for (const [name, value] of extra) form.append(name, value);
  return form;
}

export async function textOf(response: Response, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const { bytes } = await readBytesCapped(response, maxBytes);
  return bytes.toString("utf8");
}

export async function jsonOf(response: Response, maxBytes = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
  const text = await textOf(response, maxBytes);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`返回的不是 JSON（前 120 字符: ${text.slice(0, 120)}）`);
  }
}

/** Trim free text to a sane candidate length and drop markup noise. */
export function tidy(value: unknown, limit = 160): string {
  const text = htmlText(String(value ?? ""));
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
