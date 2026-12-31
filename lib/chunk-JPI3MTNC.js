import {
  readBytesCapped
} from "./chunk-MYJY7K5E.js";

// src/browser/html.ts
var NAMED = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  middot: "·",
  copy: "©",
  reg: "®"
};
function decodeEntities(text) {
  return String(text || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, entity) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    const named = NAMED[entity.toLowerCase()];
    return named === void 0 ? whole : named;
  });
}
function htmlText(html) {
  return decodeEntities(
    String(html).replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ").trim();
}
function absoluteUrl(href, base) {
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
function imageForm(image, { field = "file", extra = [] } = {}) {
  const form = new FormData();
  form.append(field, new Blob([image.bytes], { type: image.mime }), image.filename || "image.png");
  for (const [name, value] of extra) form.append(name, value);
  return form;
}
async function textOf(response, maxBytes = 4 * 1024 * 1024) {
  const { bytes } = await readBytesCapped(response, maxBytes);
  return bytes.toString("utf8");
}
async function jsonOf(response, maxBytes = 4 * 1024 * 1024) {
  const text = await textOf(response, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`返回的不是 JSON（前 120 字符: ${text.slice(0, 120)}）`);
  }
}
function tidy(value, limit = 160) {
  const text = htmlText(String(value ?? ""));
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export {
  decodeEntities,
  htmlText,
  absoluteUrl,
  imageForm,
  textOf,
  jsonOf,
  tidy
};
//# sourceMappingURL=chunk-JPI3MTNC.js.map
