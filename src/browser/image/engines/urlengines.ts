/** URL-only engines: Yandex Images / Google Lens — 移植自源 src/image/engines/urlengines.mjs。 */
import { fetchWithProxy } from "../../http.js";
import { absoluteUrl, htmlText, tidy } from "../../html.js";
import type { ImageCandidate } from "./saucenao.js";

const TITLE_LIMIT = 110;

function isNoise(url: string): boolean {
  return !url || /yandex|google\.|gstatic|yastatic|schema\.org|w3\.org|youtube\.com|wikipedia\.org\/wiki\/Special/i.test(url);
}

function parseYandex(html: string): ImageCandidate[] {
  const text = String(html);
  const results: ImageCandidate[] = [];
  const blocks = text.split(/<div[^>]*class="[^"]*serp-item[^"]*"[^>]*>/i).slice(1);
  const pool = blocks.length > 0 ? blocks : [text];
  const seen = new Set<string>();
  for (const block of pool) {
    const hrefs = [...block.matchAll(/href="(https?:\/\/[^"\\]+)"/gi)]
      .map((match) => absoluteUrl(match[1], "https://yandex.com"))
      .filter((url) => !isNoise(url));
    for (const url of hrefs) {
      if (seen.has(url)) continue;
      seen.add(url);
      results.push({
        score: null, scoreKind: "none", title: tidy(htmlText(block), TITLE_LIMIT), work: "", characters: "", author: "",
        source: url, links: [], thumbnail: "", evidence: "yandex 页面链接（无相似度）",
      });
      if (results.length >= 8) return results;
    }
  }
  return results;
}

function blocked(location: string): boolean {
  return /showcaptcha|captcha|back-soon|sorry|consent/i.test(String(location || ""));
}

async function yandex({ imageUrl, timeoutMs, proxyUrl, signal }: { imageUrl: string; timeoutMs?: number; proxyUrl?: string; signal?: AbortSignal }): Promise<{ results: ImageCandidate[]; note?: string; handoff?: string }> {
  const searchUrl = `https://yandex.com/images/search?rpt=imageview&url=${encodeURIComponent(imageUrl)}`;
  const response = await fetchWithProxy(searchUrl, { method: "GET", headers: { referer: "https://yandex.com/images/" }, redirect: "manual" }, { timeoutMs, proxyUrl, signal });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") || "";
    return { results: [], note: blocked(location) ? "Yandex 跳转到拦截页（CAPTCHA），没有结果" : `Yandex 跳转（${location.slice(0, 80)}），没有结果`, handoff: searchUrl };
  }
  if (!response.ok) throw new Error(`Yandex HTTP ${response.status}`);
  const html = await response.text();
  if (/showcaptcha|not a robot|SmartCaptcha/i.test(html)) return { results: [], note: "Yandex 要求验证码，没有结果", handoff: searchUrl };
  const results = parseYandex(html);
  return { results, note: results.length === 0 ? "Yandex 页面里没有可提取的链接" : "", handoff: searchUrl };
}

async function lens({ imageUrl, timeoutMs, proxyUrl, signal }: { imageUrl: string; timeoutMs?: number; proxyUrl?: string; signal?: AbortSignal }): Promise<{ results: ImageCandidate[]; note?: string; handoff?: string }> {
  const lensUrl = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(imageUrl)}`;
  const response = await fetchWithProxy(lensUrl, { method: "GET", redirect: "manual" }, { timeoutMs, proxyUrl, signal });
  if (response.status >= 300 && response.status < 400) return { results: [], note: "Google Lens 被拦截/需要登录，没有结果", handoff: lensUrl };
  if (!response.ok) throw new Error(`Google Lens HTTP ${response.status}`);
  const html = await response.text();
  if (/unusual traffic|recaptcha|enablejs|consent\.google/i.test(html)) return { results: [], note: "Google Lens 返回验证码/跳转页，没有结果", handoff: lensUrl };
  if (!/lens|visual matches|visual_matches/i.test(html)) return { results: [], note: "Google Lens 返回了无法解析的页面", handoff: lensUrl };
  const results: ImageCandidate[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/href="(https?:\/\/[^"\\]+)"/gi)) {
    const url = absoluteUrl(match[1], "https://lens.google.com");
    if (isNoise(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({
      score: null, scoreKind: "none", title: "", work: "", characters: "", author: "",
      source: url, links: [], thumbnail: "", evidence: "Google Lens 页面链接（无相似度）",
    });
    if (results.length >= 8) break;
  }
  return { results, note: results.length === 0 ? "Google Lens 页面里没有可提取的链接" : "", handoff: lensUrl };
}

export const engines = {
  yandex: { id: "yandex", label: "Yandex Images", search: yandex },
  lens: { id: "lens", label: "Google Lens", search: lens },
};
