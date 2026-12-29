/**
 * WorkBuddy 签到逻辑 —— 从 `core/connectors/checkin.ts` 的 wb 分支迁移，零 @as-one/core 依赖。
 *
 * 关键口径（保留原实现，勿"顺手优化"）：
 * - 签到**只在国内版**有（国际版订阅制）；区域只按 `domain` 判定，不按凭据 region
 *   字段 —— 原 `wbRegionOf(domain)` 就是这样。index 传入的 region 不参与门禁。
 * - 状态/领取端点都必须 **POST**（同一路径 GET 会 404）。
 * - 上游用 HTTP 400 + code 10001 + 「今天已签到」表达幂等已签，收敛成 `already:true`，
 *   不是失败。
 * - 签到头是**计费站**那套：`Origin/Referer = https://www.workbuddy.cn`（固定），
 *   **不带** X-Machine-ID / X-Session-ID / X-No-Enterprise-Id —— 那是额度探针的头，
 *   混进来会改变上游对请求形态的判定（2026-12 迁移时踩过，已纠正）。
 */

export const CHECKIN_STATUS_PATH = "/v2/billing/meter/checkin-activity-status";
export const CHECKIN_CLAIM_PATH = "/v2/billing/meter/daily-checkin";
export const CHECKIN_TIMEOUT_MS = 30_000;
export const WB_CODE_ALREADY_CHECKED_IN = 10001;

const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_DOMAINS = ["workbuddy.ai", "codebuddy.ai"];

/** 由 domain 判区域（剥 www.；精确/后缀命中全球域名 → global）。 */
export function wbRegionOf(domain) {
  let d = String(domain ?? "").trim().toLowerCase();
  if (d.startsWith("www.")) d = d.slice(4);
  if (GLOBAL_DOMAINS.some((g) => d === g || d.endsWith(`.${g}`))) return "global";
  return "cn";
}

function num(v) {
  return typeof v === "number" && !Number.isNaN(v) ? v : 0;
}

/** 签到请求头：对齐原 `wbCheckinHeaders`，固定 workbuddy.cn 浏览器身份包装。 */
export function wbCheckinHeaders(token, uid, domain, enterpriseId) {
  const headers = {
    Authorization: `Bearer ${token ?? ""}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    Origin: "https://www.workbuddy.cn",
    Referer: "https://www.workbuddy.cn/",
  };
  if (uid) headers["X-User-Id"] = uid;
  if (enterpriseId) {
    headers["X-Enterprise-Id"] = enterpriseId;
    headers["X-Tenant-Id"] = enterpriseId;
  }
  if (domain) headers["X-Domain"] = domain;
  return headers;
}

/** 非 2xx 且带业务码/文案时保留全部信息（HTTP 400 + code 10001 靠它幂等收敛）。 */
class WbHttpCheckinError extends Error {
  constructor(message, httpStatus, upstreamCode, upstreamMessage) {
    super(message);
    this.name = "WbHttpCheckinError";
    this.httpStatus = httpStatus;
    this.upstreamCode = upstreamCode;
    this.upstreamMessage = upstreamMessage;
  }
}

async function post(fetchFn, path, account, baseUrl) {
  const base = (baseUrl ?? CN_BILLING_BASE).replace(/\/+$/, "");
  const url = `${base}${path}`;
  let response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: wbCheckinHeaders(
        account.token ?? "",
        account.uid,
        account.domain,
        account.enterprise_id,
      ),
      body: "{}",
      signal: AbortSignal.timeout(CHECKIN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`签到请求失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  let text;
  try {
    text = await response.text();
  } catch (err) {
    throw new Error(`签到应答读取失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  const snippet = text.slice(0, 300);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    if (response.status < 200 || response.status >= 300) {
      throw new WbHttpCheckinError(
        `workbuddy 签到端点 ${path} 返回 HTTP ${response.status}: ${snippet}`,
        response.status,
        null,
        "",
      );
    }
    throw new Error(`workbuddy 签到端点 ${path} 应答不是合法 JSON: ${snippet}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`workbuddy 签到端点 ${path} 应答不是对象`);
  }
  const code = typeof payload.code === "number" ? payload.code : null;
  const message =
    (typeof payload.message === "string" && payload.message ? payload.message : "") ||
    (typeof payload.msg === "string" && payload.msg ? payload.msg : "");
  if (response.status < 200 || response.status >= 300) {
    const detail =
      code !== null || message
        ? `（code=${code === null ? "None" : code}${message ? `: ${message}` : ""}）`
        : `: ${snippet}`;
    throw new WbHttpCheckinError(
      `workbuddy 签到端点 ${path} 返回 HTTP ${response.status}${detail}`,
      response.status,
      code,
      message,
    );
  }
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  return { response, code, message, data };
}

/** 签到活动状态（只读，零写请求）。国际版直接抛错，不发任何请求。 */
export async function wbCheckinStatus(account, { fetchFn = fetch, baseUrl } = {}) {
  if (wbRegionOf(account.domain) !== "cn") {
    throw new Error("国际版无签到（订阅制，额度走 payStatus）");
  }
  const res = await post(fetchFn, CHECKIN_STATUS_PATH, account, baseUrl);
  if (res.code !== null && res.code !== 0) {
    throw new Error(
      `workbuddy 签到状态业务失败 code=${res.code}${res.message ? `: ${res.message}` : ""}`,
    );
  }
  const d = res.data;
  const dates = d["checkin_dates"];
  return {
    active: d["active"] === true,
    today_checked_in: d["today_checked_in"] === true,
    streak_days: num(d["streak_days"]),
    daily_credit: num(d["daily_credit"]),
    today_credit: num(d["today_credit"]),
    is_streak_day: d["is_streak_day"] === true,
    checkin_dates: Array.isArray(dates)
      ? dates.filter((x) => typeof x === "string" && x.length > 0)
      : [],
    end_time: typeof d["end_time"] === "string" && d["end_time"] ? d["end_time"] : null,
  };
}

/** 领取签到；HTTP 400 + code 10001 + 「已签到」按幂等成功收敛。 */
export async function wbCheckinClaim(account, { fetchFn = fetch, baseUrl } = {}) {
  if (!account.token) {
    throw new Error("该账号没有可用令牌");
  }
  if (wbRegionOf(account.domain) !== "cn") {
    throw new Error("国际版无签到（订阅制，额度走 payStatus）");
  }
  let res;
  try {
    res = await post(fetchFn, CHECKIN_CLAIM_PATH, account, baseUrl);
  } catch (err) {
    if (
      err instanceof WbHttpCheckinError &&
      err.httpStatus === 400 &&
      err.upstreamCode === WB_CODE_ALREADY_CHECKED_IN &&
      /已签到|已签/.test(err.upstreamMessage)
    ) {
      return {
        already: true,
        credit: 0,
        streak_days: 0,
        is_streak_day: false,
        message: err.upstreamMessage,
      };
    }
    throw err;
  }
  if (res.code === WB_CODE_ALREADY_CHECKED_IN && /已签到|已签/.test(res.message)) {
    return {
      already: true,
      credit: 0,
      streak_days: 0,
      is_streak_day: false,
      message: res.message,
    };
  }
  if (res.code === null || res.code !== 0) {
    throw new Error(`workbuddy 业务失败 code=${res.code === null ? "None" : res.code}: ${res.message}`);
  }
  return {
    already: false,
    credit: num(res.data["credit"]),
    streak_days: num(res.data["streak_days"]),
    is_streak_day: res.data["is_streak_day"] === true,
    message: res.message,
  };
}
