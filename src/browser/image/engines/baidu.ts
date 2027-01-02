/**
 * 百度识图（graph.baidu.com，经 bsk 浏览器上传识图）。
 *
 * 2027-01-02 用户定案「加入百度识图等，直接通过 bsk 操作浏览器」：
 * 百度识图没有公开的免鉴权上传接口（直接 POST /upload 会返回 Reject），
 * 必须走页面内的上传控件 + 风控令牌，所以这里用 bsk CLI 开一个短命会话：
 *   session start → open 识图首页 → cooperate sync 取控制上下文 →
 *   upload --selector input[type=file] 上传本地临时文件 → 轮询 get-html 直到结果页出现
 *   （window.cardData / graph-result-card）→ 解析 → stop session。
 *
 * ⚠️ 浏览器扩展必须开启「允许访问文件网址」（chrome://extensions → 扩展详情），
 * 否则 bsk upload 会在 preflight 直接拒绝（cdp_failed / set_file_input_failed）。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEntities, tidy } from "../../html.js";
import type { BskCli } from "../../fetch/browser.js";
import type { NormalizedImage } from "../input.js";
import type { ImageCandidate } from "./saucenao.js";

export const id = "baidu";
export const label = "百度识图";
export const needs = "bytes";

const PAGE_URL = "https://graph.baidu.com/pcpage/index?tpl_from=pc";
const FILE_SELECTOR = "input[type=file]";
const POLL_INTERVAL_MS = 1500;

function externalUrl(value: unknown): string {
  const text = decodeEntities(String(value ?? "").trim());
  return /^https?:\/\//i.test(text) ? text : "";
}

interface BaiduCard {
  cardName?: unknown;
  tplData?: unknown;
}

/** 从结果页 HTML 抠出 `window.cardData = [...]` 里的 JSON 数组（做括号配对，处理字符串转义）。 */
export function extractBaiduCardData(html: string): BaiduCard[] {
  const text = String(html || "");
  const marker = /window\.cardData\s*=\s*/.exec(text);
  if (!marker) return [];
  const start = marker.index + marker[0].length;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
          return Array.isArray(parsed) ? parsed as BaiduCard[] : [];
        } catch {
          return [];
        }
      }
    }
  }
  return [];
}

/**
 * 判断 get-html 拿到的 HTML 是否已经是「结果页」。
 *
 * ⚠️ 不能只看 `window.cardData`：识图首页本身就带 `window.cardData`（`index` 卡，
 * 展示商品/素材/植物/人物等入口），上传后第一次 get-html 往往还是首页，只看它会把
 * 首页误判成结果页、解析出 0 条候选。真正的结果页有相似图片瀑布流
 * （`general-imgcol-item`）、结果卡（`graph-result-card`）或非 `index` 的卡片。
 */
export function isBaiduResultHtml(html: string): boolean {
  const text = String(html || "");
  if (!text) return false;
  if (text.includes("general-imgcol-item") || text.includes("graph-result-card")) return true;
  return extractBaiduCardData(text).some((card) => {
    const name = String(card?.cardName || "");
    return name !== "" && name !== "index";
  });
}

/**
 * 解析百度识图结果页：
 * - `cardData` 的 `product` 卡片 → 商品/实体命中（标题、价格、商城图、购买链接）；
 * - DOM 里的 `.general-imgcol-item` 瀑布流 → 相似图片（href 的 image 参数是原图地址，img src 是缩略图）。
 *
 * 百度不给相似度分数，所以 score 一律 null、scoreKind = "none"：这些结果只当线索（judge 会如实提示）。
 */
export function parseBaiduHtml(html: string, limit = 20): ImageCandidate[] {
  const results: ImageCandidate[] = [];
  const cards = extractBaiduCardData(html);
  for (const card of cards) {
    if (String(card?.cardName || "") !== "product") continue;
    const tpl = card.tplData && typeof card.tplData === "object" ? card.tplData as Record<string, unknown> : {};
    const list = Array.isArray(tpl.list) ? tpl.list : [];
    for (const entry of list) {
      if (results.length >= limit) break;
      const row = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
      const title = tidy(row.desc || row.title || "", 110);
      const thumbnail = externalUrl(row.imgurl);
      const source = externalUrl(row.buyurl);
      if (!title && !thumbnail && !source) continue;
      results.push({
        score: null,
        scoreKind: "none",
        title,
        work: tidy(row.source || "", 40),
        characters: "",
        author: "",
        tags: "",
        source: source || thumbnail,
        links: [],
        thumbnail,
        evidence: tidy(row.text || "", 60),
      });
    }
  }
  const blocks = String(html || "").match(/<a\b[^>]*general-imgcol-item[^>]*>[\s\S]*?<\/a>/gi) || [];
  for (const block of blocks) {
    if (results.length >= limit) break;
    const href = externalUrl(/href="([^"]+)"/i.exec(block)?.[1] || "");
    const thumbnail = externalUrl(/<img\b[^>]*\bsrc="([^"]+)"/i.exec(block)?.[1] || "");
    if (!thumbnail && !href) continue;
    let source = href;
    if (href) {
      try {
        // href 形如 .../pcpage/similar?...&image=<原图 URL>&...：原图地址比会话态跳转链接更适合当来源。
        const original = new URL(href).searchParams.get("image");
        if (original && /^https?:\/\//i.test(original)) source = original;
      } catch {
        /* 保留 href */
      }
    }
    results.push({
      score: null,
      scoreKind: "none",
      title: "",
      work: "",
      characters: "",
      author: "",
      tags: "",
      source: source || thumbnail,
      links: [],
      thumbnail,
      evidence: "百度识图 · 相似图片",
    });
  }
  return results;
}

export async function search({ image, bskCli, timeoutMs = 45000, signal }: {
  image: NormalizedImage;
  bskCli?: BskCli;
  timeoutMs?: number;
  proxyUrl?: string;
  signal?: AbortSignal;
}): Promise<{ results: ImageCandidate[]; note?: string }> {
  if (!bskCli) throw new Error("百度识图需要 BrowserSkill（bsk CLI 不可用）");
  const budget = Math.max(8000, timeoutMs);
  const deadline = Date.now() + budget;
  const dir = mkdtempSync(join(tmpdir(), "as-one-baidu-"));
  const file = join(dir, image.filename || "image.png");
  writeFileSync(file, image.bytes);
  let sessionId = "";
  try {
    sessionId = await bskCli.startSession("baidu image");
    if (!sessionId) throw new Error("bsk 未能启动浏览器会话（检查 bsk daemon 与浏览器扩展连接）");
    const opened = await bskCli.run(
      ["open", PAGE_URL, "--session", sessionId, "--wait-until", "domcontentloaded", "--timeout-ms", String(Math.min(30000, budget))],
      Math.min(45000, Math.max(10000, budget)),
    );
    if (!opened) throw new Error("bsk 打不开百度识图页面");
    const sync = await bskCli.run(["cooperate", "sync", "--session", sessionId, "--policy", "target"], 30000);
    const contextId = typeof sync?.context_id === "string" ? sync.context_id : "";
    const upload = await bskCli.run(
      ["upload", "--session", sessionId, ...(contextId ? ["--context", contextId] : []), "--selector", FILE_SELECTOR, "--file", file],
      Math.min(60000, Math.max(15000, budget)),
    );
    if (!upload) throw new Error("bsk 上传图片失败（需在浏览器扩展详情开启「允许访问文件网址」）");
    if (signal?.aborted) throw new Error("已取消");
    let html = "";
    let pendingSince = 0;
    // 结果页先渲染「图中可能是 / 相关商品」卡片，相似图片瀑布流（general-imgcol-item）稍后才加载；
    // 太早收工会只拿到商品卡、漏掉相似图片。等网格出现，或结果页出现超过 GRID_GRACE_MS 仍未出现再兜底。
    const GRID_GRACE_MS = 12000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("已取消");
      const page = await bskCli.run(["get-html", "--session", sessionId], 30000);
      const text = typeof page?.html === "string" ? page.html : "";
      if (isBaiduResultHtml(text)) {
        html = text;
        if (text.includes("general-imgcol-item") || text.includes("graph-result-card")) break;
        if (!pendingSince) pendingSince = Date.now();
        if (Date.now() - pendingSince >= GRID_GRACE_MS) break;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    if (!html) throw new Error(`百度识图在 ${Math.round(budget / 1000)} 秒内没有返回结果页`);
    const results = parseBaiduHtml(html);
    return { results, note: results.length === 0 ? "百度识图没有命中" : "via bsk browser" };
  } finally {
    if (sessionId) {
      try { await bskCli.stopSession(sessionId); } catch { /* best effort */ }
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
