/**
 * AStudio 每日登录签到。
 *
 * 迁移自 as-one `core/connectors/astudio-usage.ts` 的签到三步，改为零依赖 ES module：
 * ① points/details 当日「每日登录赠送」GRANT 零写短路；
 * ② client-popups/pending 筛 DAILY_REWARD_DIALOG；
 * ③ client-popups/complete 领取（实测 +100 分）。
 * 注入 fetchFn；测试用假 fetch，不发真实网络。
 */
import {
  ASTUDIO_AGENT_BASE,
  ASTUDIO_POPUPS_COMPLETE_PATH,
  ASTUDIO_POPUPS_PENDING_PATH,
  ASTUDIO_POINTS_DETAILS_PATH,
  build_astudio_agent_cookies,
  build_astudio_agent_headers,
} from "./auth.mjs";

export const ASTUDIO_DAILY_REWARD_DIALOG = "DAILY_REWARD_DIALOG";
export const ASTUDIO_DAILY_GRANT_TITLE = "每日登录赠送";
const ASTUDIO_USAGE_TIMEOUT_MS = 15_000;

/** 从凭据/快照读 Cookie 三件套（显式字段 > cookie_token > token 兜底）。 */
function cookiesOf(account, extras) {
  const ssoSessionId =
    account.ssoSessionId ?? (typeof extras.ssoSessionId === "string" ? extras.ssoSessionId : "");
  const accountId =
    account.accountId ?? (typeof extras.accountId === "string" ? extras.accountId : "");
  const token =
    account.token ??
    (typeof extras.cookie_token === "string" && extras.cookie_token !== ""
      ? extras.cookie_token
      : typeof extras.token === "string"
        ? extras.token
        : "");
  return { ssoSessionId, accountId, token };
}

async function request(method, path, body, opts, cookies) {
  const base = (opts.baseUrl || ASTUDIO_AGENT_BASE).replace(/\/+$/, "");
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? ASTUDIO_USAGE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await (opts.fetchFn ?? fetch)(`${base}${path}`, {
      method,
      headers: build_astudio_agent_headers({
        Cookie: build_astudio_agent_cookies(cookies),
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(
      controller.signal.aborted
        ? `AStudio ${path} 超时(${timeoutMs}ms)`
        : `AStudio ${path} 连接失败:${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await resp.text();
  if (resp.status >= 400) throw new Error(`AStudio ${path} HTTP ${resp.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`AStudio ${path} 响应不是 JSON: ${text.slice(0, 200)}`);
  }
}

/** 解析 pending 响应，找 DAILY_REWARD_DIALOG（popupId 正整数 + instanceKey 非空）。 */
export function parse_astudio_pending_popups(body) {
  const root = body !== null && typeof body === "object" ? body : {};
  const list = Array.isArray(root.data) ? root.data : Array.isArray(root.popups) ? root.popups : [];
  const out = [];
  for (const item of list) {
    if (item === null || typeof item !== "object") continue;
    const componentType = typeof item.componentType === "string" ? item.componentType : "";
    if (componentType !== ASTUDIO_DAILY_REWARD_DIALOG) continue;
    const popupId = Number(item.popupId);
    const instanceKey = typeof item.instanceKey === "string" ? item.instanceKey : "";
    if (!Number.isInteger(popupId) || popupId <= 0 || instanceKey.trim() === "") continue;
    out.push({ popupId, instanceKey, componentType });
  }
  return out;
}

/**
 * 当日明细里是否已有「每日登录赠送」GRANT（零写短路）。
 * 上游明细数组在 `data.items`，类型字段是 `operation`；`list`/`records`/`type` 保留兼容。
 */
export function astudioDailyGrantExists(body) {
  const root = body !== null && typeof body === "object" ? body : {};
  const data =
    root.data !== null && typeof root.data === "object" ? root.data : root;
  const rows = Array.isArray(data.items)
    ? data.items
    : Array.isArray(data.list)
      ? data.list
      : Array.isArray(data.records)
        ? data.records
        : [];
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const r = row;
    const title =
      typeof r.title === "string" ? r.title : typeof r.reason === "string" ? r.reason : "";
    const when = typeof r.createTime === "string" ? r.createTime : typeof r.time === "string" ? r.time : "";
    const op = String(r.operation ?? r.type ?? "").toUpperCase();
    if (op !== "GRANT") continue;
    if (!title.includes(ASTUDIO_DAILY_GRANT_TITLE)) continue;
    if (when !== "" && !when.startsWith(today)) continue;
    return true;
  }
  return false;
}

/**
 * AStudio 签到：details 零写短路 → pending 找弹窗 → confirm=true complete。
 * 账号缺 Cookie 三件套抛 Error；已签到/无可领弹窗/完成结果分别返回。
 */
export async function astudioCheckin(account, opts) {
  const extras = account.extras ?? {};
  const cookies = cookiesOf(account, extras);
  if (!cookies.ssoSessionId || !cookies.accountId || !cookies.token) {
    throw new Error("该 astudio 账号缺少 ssoSessionId/accountId/token Cookie");
  }
  const day = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const base = {
    provider: "astudio",
    username: account.username,
    index: account.index,
    day,
    credit: 0,
  };
  const http = { confirm: opts.confirm, fetchFn: opts.fetchFn };

  // ① 当日明细是唯一签到判据（2026-12-15 定案）：有 GRANT ⇒ 已签，零写。
  const details = await request("GET", `${ASTUDIO_POINTS_DETAILS_PATH}?direction=CREDIT`, undefined, http, cookies);
  if (astudioDailyGrantExists(details)) {
    return { ...base, claimed: false, already: true, would_claim: false, enabled: true, code: null, message: "今日已领取每日登录赠送（明细已入账）", popup: null };
  }

  // ② 明细没有今日赠送 → 看还有没有可领取弹窗；没有则明确说「今日未收到」而非报错。
  const pending = await request("GET", ASTUDIO_POPUPS_PENDING_PATH, undefined, http, cookies);
  const popups = parse_astudio_pending_popups(pending);
  const popup = popups[0] ?? null;
  if (popup === null) {
    return { ...base, claimed: false, already: false, would_claim: false, enabled: false, code: null, message: "今日未收到签到奖励（明细无每日登录赠送）", popup: null };
  }
  if (!opts.confirm) {
    return { ...base, claimed: false, already: false, would_claim: true, enabled: true, code: null, message: "今日可签到；需显式确认(confirm=true)才会领取", popup };
  }

  // ③ complete 领取。
  const result = await request("POST", ASTUDIO_POPUPS_COMPLETE_PATH, { popupId: popup.popupId, instanceKey: popup.instanceKey }, http, cookies);
  const body = result !== null && typeof result === "object" ? result : {};
  const envelopeCode = Number(body.code ?? body.status ?? 0);
  if (Number.isFinite(envelopeCode) && envelopeCode !== 0) {
    return { ...base, claimed: false, already: false, would_claim: false, enabled: true, code: envelopeCode, message: typeof body.message === "string" ? body.message : "领取失败", popup };
  }
  return { ...base, claimed: true, already: false, would_claim: false, enabled: true, code: 0, message: typeof body.message === "string" && body.message !== "" ? body.message : "领取成功", credit: 100, popup };
}
