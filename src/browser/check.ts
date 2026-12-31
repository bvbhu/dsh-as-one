/**
 * browser_task P1 优化（2027-01-01 用户「尝试优化浏览器任务部分」）——
 * 独立纯函数，便于单测，不依赖 bsk / 网络 / 真实决策端点。
 *
 * 借鉴 openSkydive / Mars（见 docs/p5-skydive-clones.md §5 P1）：
 *  - 每步本地后置条件（expect/check）：none / state_changed / text_contains:vN /
 *    text_absent:vN / url_contains:uN；无 check 记为「sent, not verified」（不阻断）。
 *  - 状态哈希 = URL + 规范化 VOM 文本 +（text+image 时）当前帧哈希 → 停滞判定。
 *  - 循环检测：最近 ≤12 步的动作签名序列重复 3 次且相位对齐的状态哈希相同 → 停。
 *  - 风险结构信号：凭据/支付输入框、消息框按 Enter、submit/发送/发布按钮
 *    （结构优先，不靠模型描述放行；凭据类硬拦，其余在 allowRiskyActions 时放行）。
 *  - 主机白名单（allowedHosts）与决策错误瞬时性分类。
 */

import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// 后置条件（expect）
// ---------------------------------------------------------------------------

export type ExpectKind = "none" | "state_changed" | "text_contains" | "text_absent" | "url_contains";

export interface ExpectSpec {
  kind: ExpectKind;
  /** 候选值 / 候选 URL 的下标（text_contains、text_absent、url_contains 时有）。 */
  index?: number;
  /** text_contains/text_absent 的文本；url_contains 的完整候选 URL。 */
  operand?: string;
  /** 人类可读的条件描述（进 trace / 告警，不含敏感值以外的额外信息）。 */
  label: string;
  /** 是否是可判定的有效条件（none/无法判定 → valid=false）。 */
  valid: boolean;
}

/** 候选 URL 的匹配片段：有非根路径用 path+search，否则用 host。 */
export function urlFragmentOf(candidate: string): string {
  const raw = String(candidate || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.pathname && u.pathname !== "/") return `${u.pathname}${u.search}`;
    return u.host;
  } catch {
    return raw;
  }
}

/** 当前 URL 是否「包含」候选 URL 的片段（或完整 URL）。 */
export function urlSatisfies(currentUrl: string, candidateUrl: string): boolean {
  const cur = String(currentUrl || "");
  const cand = String(candidateUrl || "").trim();
  if (!cur || !cand) return false;
  if (cur === cand || cur.startsWith(cand)) return true;
  const frag = urlFragmentOf(cand);
  if (frag && cur.includes(frag)) return true;
  return cur.includes(cand);
}

/**
 * 生成 `expect` 问题的 criteria。
 * 键格式：`none`、`state_changed`、`text_contains:vN`、`text_absent:vN`、`url_contains:uN`；
 * 只有存在候选值/候选 URL 时才生成对应选项（「只为有候选值/URL 的选项生成」）。
 */
export function buildExpectCriteria(values: string[], urls: string[]): Record<string, string> {
  const criteria: Record<string, string> = {
    none: "不验证（动作后只确认已发送，记为 sent, not verified）",
    state_changed: "页面状态变化（URL 或页面文本任一变化）",
  };
  values.forEach((value, index) => {
    criteria[`text_contains:v${index}`] = `页面文本出现 v${index} 的文本：${JSON.stringify(value)}`;
  });
  values.forEach((value, index) => {
    criteria[`text_absent:v${index}`] = `页面文本中不再出现 v${index} 的文本：${JSON.stringify(value)}`;
  });
  urls.forEach((url, index) => {
    criteria[`url_contains:u${index}`] = `当前 URL 包含 u${index} 的片段：${urlFragmentOf(url)}`;
  });
  return criteria;
}

const EXPECT_NONE = "不验证";
const EXPECT_STATE_CHANGED = "页面状态变化（URL 或页面文本任一变化）";

/** 把决策模型对 `expect` 的选择解析成可判定条件；缺失/非法 → kind=none、valid=false。 */
export function parseExpectChoice(choice: unknown, values: string[], urls: string[]): ExpectSpec {
  const raw = typeof choice === "string" ? choice.trim() : "";
  if (raw === "state_changed") {
    return { kind: "state_changed", label: EXPECT_STATE_CHANGED, valid: true };
  }
  const valueMatch = /^(text_contains|text_absent):v(\d+)$/.exec(raw);
  if (valueMatch) {
    const index = Number(valueMatch[2]);
    const text = values[index];
    if (typeof text === "string" && text.length > 0) {
      const kind = valueMatch[1] as "text_contains" | "text_absent";
      const label = kind === "text_contains"
        ? `页面文本出现 v${index}（${JSON.stringify(text.slice(0, 40))}）`
        : `页面文本中不再出现 v${index}（${JSON.stringify(text.slice(0, 40))}）`;
      return { kind, index, operand: text, label, valid: true };
    }
  }
  const urlMatch = /^url_contains:u(\d+)$/.exec(raw);
  if (urlMatch) {
    const index = Number(urlMatch[1]);
    const url = urls[index];
    if (typeof url === "string" && url.length > 0) {
      return { kind: "url_contains", index, operand: url, label: `URL 包含 u${index} 的片段（${urlFragmentOf(url)}）`, valid: true };
    }
  }
  if (!raw || raw === "none") {
    return { kind: "none", label: EXPECT_NONE, valid: false };
  }
  return { kind: "none", label: `无法判定的后置条件（${raw.slice(0, 40)}）`, valid: false };
}

/** 文本状态哈希用的规范化：去首尾空白、压缩连续空白。 */
export function normalizeForHash(text: unknown): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

export function hashBase64(base64: string): string {
  return createHash("sha256").update(String(base64 || "")).digest("hex");
}

/** 状态哈希 = URL + 规范化 VOM 文本 +（可选）当前帧哈希。 */
export function stateHashOf(input: { url?: string; text?: string; frameBase64?: string | null }): string {
  const parts = [String(input.url ?? ""), normalizeForHash(input.text)];
  if (input.frameBase64) parts.push(`frame:${hashBase64(input.frameBase64)}`);
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** 对「动作前 / 动作后」观测判定后置条件是否满足（none 不在本函数处理）。 */
export function evaluateExpect(
  spec: ExpectSpec,
  before: { url: string; text: string },
  after: { url: string; text: string },
): boolean {
  const afterText = String(after.text ?? "");
  switch (spec.kind) {
    case "state_changed":
      return String(after.url ?? "") !== String(before.url ?? "")
        || normalizeForHash(afterText) !== normalizeForHash(before.text);
    case "text_contains":
      return Boolean(spec.operand) && afterText.includes(String(spec.operand));
    case "text_absent":
      return Boolean(spec.operand) && !afterText.includes(String(spec.operand));
    case "url_contains":
      return Boolean(spec.operand) && urlSatisfies(after.url, String(spec.operand));
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// 循环检测
// ---------------------------------------------------------------------------

export interface CycleDetection {
  period: number;
  repeats: number;
  /** 命中的周期段总步数（= period × repeats）。 */
  length: number;
  /** 命中的动作签名序列（按时间顺序）。 */
  signatures: string[];
}

/**
 * 最近 ≤window 步的「动作签名(action+target+操作数)」序列连续重复 repeats 次，
 * 且**相位对齐**的状态哈希完全相同（即每一轮同相位到达同一页面状态）→ 判定循环。
 *
 * @param signatures 每个已执行动作的签名（按时间顺序，与 stateHashes 一一对应）
 * @param stateHashes 每个动作执行后的状态哈希（同上）
 */
export function detectSignatureCycle(
  signatures: readonly string[],
  stateHashes: readonly string[],
  opts: { window?: number; repeats?: number } = {},
): CycleDetection | null {
  const window = opts.window ?? 12;
  const repeats = opts.repeats ?? 3;
  const n = Math.min(signatures.length, stateHashes.length);
  if (n < repeats) return null;
  const maxPeriod = Math.floor(window / repeats);
  for (let period = 1; period <= maxPeriod; period += 1) {
    const length = period * repeats;
    if (length > window || n < length) continue;
    const start = n - length;
    let ok = true;
    // 只遍历一个周期内的相位（0..period-1）；每个相位在 3 轮重复中必须签名与状态哈希都相同。
    for (let j = 0; j < period && ok; j += 1) {
      for (let r = 0; r < repeats; r += 1) {
        const idx = start + r * period + j;
        if (signatures[idx] !== signatures[start + j] || stateHashes[idx] !== stateHashes[start + j]) {
          ok = false;
          break;
        }
      }
    }
    if (ok) {
      return { period, repeats, length, signatures: signatures.slice(start) };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 风险动作：label 规则 + 结构信号
// ---------------------------------------------------------------------------

/**
 * 高风险动作的标签规则（2027-01-01 扩充：发送/发布/回复/提交审核/标记已读/同意/
 * 授权/转发/关注 等）。这只是**第一层**；结构信号（见 assessActionRisk）不依赖
 * 模型对动作的描述放行。
 */
export const RISKY_LABEL = /(提交|支付|付款|购买|下单|确认订单|删除|清空|注销|退出登录|退出账号|解绑|转账|提现|确认删除|立即支付|立即购买|发送|发布|发表|回复|提交审核|标记已读|同意|授权|转发|关注|submit|pay now|purchase|delete|remove|place order|checkout|sign out|log out|unsubscribe|publish|reply|mark as read|approve|authorize|grant access|forward|follow)/i;

export function isRiskyActionLabel(desc: string): boolean {
  return RISKY_LABEL.test(String(desc || ""));
}

/** 凭据/支付类输入框：自动填写一律交人工（即便 allowRiskyActions=true）。 */
export const CREDENTIAL_FIELD = /(password|passwd|passcode|密码|验证码|校验码|verification code|one[- ]?time code|\botp\b|2fa|two[- ]?factor|支付密码|付款|支付|卡号|银行卡|信用卡|card number|card no\.?|cvv|cvc|安全码|有效期)/i;

/** 消息/评论/文本域：按 Enter 可能直接发送（按钮类 textbox 不在此列）。 */
export const MESSAGE_FIELD = /(textarea|contenteditable|content editable|rich[- ]?text|消息框|评论框|留言框|留言板|聊天输入|输入消息|编辑框|message box|comment box|chat input|reply box|compose|编辑器|文本域)/i;

export type RiskKind = "label" | "credential_fill" | "message_enter";

export interface RiskAssessment {
  kind: RiskKind;
  /** 结构信号（凭据/消息框）不受 allowRiskyActions 放行（hard=true 时恒拦）。 */
  hard: boolean;
  summary: string;
  needsHuman: string;
}

/**
 * 评估一个候选动作是否属于高风险，返回拦截原因（null = 放行）。
 *
 * - fill 到凭据/支付类输入框：**恒拦**（凭据输入交人工，不依赖模型描述/开关放行）；
 * - press Enter 到 textarea/contenteditable/消息框/评论框：疑似发送，allowRiskyActions
 *   为 false 时拦（结构信号，不依赖 desc 是否命中风险词）；
 * - click / press 目标 desc 命中 RISKY_LABEL：沿用既有「label 规则」语义
 *   （allowRiskyActions=false 时拦；保留原文案「拒绝自动点击高风险元素」）。
 */
export function assessActionRisk(input: {
  action: string;
  targetRef?: string;
  targetDesc: string;
  pressKey?: string;
  allowRiskyActions: boolean;
}): RiskAssessment | null {
  const { action, targetRef = "", targetDesc = "", pressKey, allowRiskyActions } = input;
  const label = targetDesc || "(无描述)";
  if (action === "fill" && CREDENTIAL_FIELD.test(targetDesc)) {
    return {
      kind: "credential_fill",
      hard: true,
      summary: `拒绝自动填写凭据/支付类输入框 ${targetRef}（${label}）。`,
      needsHuman: "该输入框疑似密码、验证码或支付信息；凭据类输入不自动填写，请主模型或用户手动输入。",
    };
  }
  if (action === "press" && pressKey === "Enter" && MESSAGE_FIELD.test(targetDesc) && !allowRiskyActions) {
    return {
      kind: "message_enter",
      hard: false,
      summary: `拒绝自动按 Enter：目标 ${targetRef}（${label}）疑似文本域/消息框，按 Enter 可能直接发送。`,
      needsHuman: "在消息/评论/文本域按 Enter 可能提交内容；请主模型或用户确认后手动继续。",
    };
  }
  if ((action === "click" || action === "press") && isRiskyActionLabel(targetDesc) && !allowRiskyActions) {
    return {
      kind: "label",
      hard: false,
      summary: `拒绝自动点击高风险元素 ${targetRef}（${targetDesc}）。`,
      needsHuman: "该点击可能提交、支付、删除或造成不可逆后果；请主模型或用户确认后手动继续。",
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 主机白名单（allowedHosts）
// ---------------------------------------------------------------------------

/** 规范化 allowedHosts：去空白/小写/去重；支持 `example.com`（精确）、`.example.com` 或 `*.example.com`（子域）。 */
export function normalizeAllowedHosts(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    const raw = String(item ?? "").trim().toLowerCase();
    if (!raw) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

/** 从 URL 取小写主机名（仅 http/https；解析失败 → 空串）。 */
export function hostOfUrl(raw: string): string {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** URL 主机是否在白名单内；白名单为空 = 不限制。 */
export function hostAllowed(url: string, allowedHosts: readonly string[]): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return true;
  const host = hostOfUrl(url);
  if (!host) return false;
  for (const pattern of allowedHosts) {
    const p = pattern.toLowerCase();
    if (p.startsWith("*.")) {
      const suffix = p.slice(1); // ".example.com"
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (p.startsWith(".")) {
      if (host.endsWith(p) && host.length > p.length) return true;
    } else if (host === p) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 决策错误分类（瞬时/不可重试）
// ---------------------------------------------------------------------------

/**
 * 决策调用错误是否值得重试（沿用 DecisionError 的 code/status）：
 * - NETWORK（连接失败/超时）→ 瞬时；
 * - HTTP 408/425/429/≥500 → 瞬时；
 * - BAD_RESPONSE / FAILED → 视为瞬时（上游偶发坏响应，重试有上限）；
 * - NO_API_KEY / NO_ENDPOINT / NO_MODEL / INVALID_REQUEST / BAD_IMAGE / HTTP 4xx → 不重试。
 */
export function isTransientDecisionFailure(error: unknown): boolean {
  const e = error as { code?: string; status?: number } | null | undefined;
  if (!e || typeof e !== "object") return false;
  const code = String(e.code ?? "");
  if (code === "NETWORK" || code === "BAD_RESPONSE" || code === "FAILED") return true;
  if (code === "HTTP") {
    const status = Number(e.status ?? 0);
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
  return false;
}

/** 动作签名（循环检测用）：action + target + 操作数（key/value/url 下标）。 */
export function actionSignature(input: {
  action: string;
  target?: string;
  key?: string;
  valueIndex?: number;
  urlIndex?: number;
}): string {
  return [
    input.action,
    input.target ?? "",
    input.key ?? "",
    typeof input.valueIndex === "number" ? `v${input.valueIndex}` : "",
    typeof input.urlIndex === "number" ? `u${input.urlIndex}` : "",
  ].join("|");
}
