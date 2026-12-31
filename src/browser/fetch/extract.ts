/** HTML → readable text extraction (dependency-free, bounded) — 移植自 src/fetch/extract.mjs。 */
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…",
  mdash: "—", ndash: "–", laquo: "«", raquo: "»", middot: "·", copy: "©", reg: "®",
};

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

function stripNoise(html: string): string {
  return String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
    .replace(/<template\b[\s\S]*?<\/template>/gi, " ")
    .replace(/<head\b[\s\S]*?<\/head>/gi, " ");
}

export function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ""));
  return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim() : "";
}

function htmlToText(fragment: string): string {
  let text = String(fragment || "");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<li[^>]*>/gi, "\n- ");
  text = text.replace(/<\/li>/gi, "\n");
  text = text.replace(/<\/(p|div|section|article|main|h[1-6]|tr|table|ul|ol|blockquote|pre)>/gi, "\n");
  text = text.replace(/<(h[1-6])[^>]*>/gi, "\n");
  text = text.replace(/<\/t[dh]>/gi, " | ");
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeEntities(text);
  text = text.replace(/[ \t\f\v\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return text;
}

function pickMain(html: string): string {
  const article = /<article\b[\s\S]*?<\/article>/i.exec(html);
  if (article && article[0].replace(/<[^>]+>/g, "").trim().length > 200) return article[0];
  const main = /<main\b[\s\S]*?<\/main>/i.exec(html);
  if (main && main[0].replace(/<[^>]+>/g, "").trim().length > 200) return main[0];
  const bodyMatch = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html);
  return bodyMatch ? bodyMatch[1] : html;
}

export function extractPage(html: string, maxChars = 200000): { title: string; text: string; chars: number; truncated: boolean } {
  const raw = String(html || "");
  const title = extractTitle(raw);
  const main = pickMain(stripNoise(raw));
  let text = htmlToText(main);
  if (!text && title) text = title;
  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars);
  return { title, text, chars: text.length, truncated };
}

export function textPage(content: string, maxChars = 200000): { title: string; text: string; chars: number; truncated: boolean } {
  const text = String(content || "").replace(/\r\n/g, "\n").trim();
  const truncated = text.length > maxChars;
  return { title: "", text: truncated ? text.slice(0, maxChars) : text, chars: Math.min(text.length, maxChars), truncated };
}

/** Heuristic: does the page look like an empty JS shell or a wall? */
export function looksLikeWall(text: string, html = ""): string {
  const t = String(text || "").toLowerCase();
  const h = String(html || "").toLowerCase();
  if (t.length < 400) {
    if (/enable javascript|javascript is required|请开启\s*javascript|请启用\s*javascript/.test(t)) return "js-wall";
    if (/captcha|验证码|人机验证|verify you are human|access denied|访问受限/.test(t)) return "challenge";
    if (/sign in|log in|登录|登录后查看|请先登录/.test(t) && t.length < 200) return "login-wall";
  }
  if (h.length < 2000 && /<div[^>]+id=["'](?:root|app|__next)["'][^>]*>\s*<\/div>/i.test(h)) return "spa-shell";
  return "";
}
