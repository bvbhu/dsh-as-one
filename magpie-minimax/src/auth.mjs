/**
 * MiniMax 签名 / 身份头 / 网络层。
 *
 * 从 as-one 内置插件逐字搬运，零 `@as-one/core` 依赖：
 *   - core/connectors/minimax-wire.ts（三个签名、查询串、响应解析）
 *   - core/connectors/minimax-signin.ts（callJson + 签到 / 余额 / membership）
 *   - core/collector/quota.ts 用到的 minimaxAccountOf
 *
 * ⚠️ 这里只服务**签名类**接口（/minimax-cloud/api/v1/*、/matrix/api/v1/*）。
 * 聊天端点 /mavis/api/v1/llm/v1/messages 是 Anthropic Messages 形态，**不签名**，
 * 只带 Bearer + anthropic-version —— 由 index.mjs 的 loader 负责。
 */

import { createHash } from "node:crypto";

/** 内联错误类型（替代 @as-one/core 的 CheckinError / QuotaError）。 */
export class CheckinError extends Error {
  constructor(message) {
    super(message);
    this.name = "CheckinError";
    this.kind = "checkin";
  }
}

export class QuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = "QuotaError";
    this.kind = "quota";
  }
}

// ---------------------------------------------------------------------------
// 常量（与 as-one wire 层逐字对齐；盐不是秘密，随前端 bundle 下发）
// ---------------------------------------------------------------------------

export const SIGNIN_SIGNATURE_SALT = "I*7Cf%WZ#S&%1RlZJ&C2";
export const SIGNIN_SIGNATURE_SUFFIX = "ooui";
export const OP_TICKET_LITERAL = "undefined";

export const MINIMAX_BASE_CN = "https://agent.minimaxi.com";
export const MINIMAX_BASE_GLOBAL = "https://agent.minimax.io";

export const MINIMAX_SIGNIN_STATUS_PATH = "/minimax-cloud/api/v1/signin/status";
export const MINIMAX_SIGNIN_CLAIM_PATH = "/minimax-cloud/api/v1/signin/claim";
export const MINIMAX_CREDIT_PATH = "/matrix/api/v1/commerce/get_membership_info";
export const MINIMAX_CREDIT_DETAILS_PATH = "/minimax-cloud/api/v1/credit/details";

export const MINIMAX_WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
export const MINIMAX_DESKTOP_USER_AGENT =
  "MiniMaxAgent Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) MiniMaxAgent/{version} " +
  "Chrome/148.0.7778.280 Safari/537.36";
export const MINIMAX_DESKTOP_VERSION = "3.0.73";

export const MINIMAX_TIMEOUT_MS = 60_000;
export const MINIMAX_QUOTA_TIMEOUT_MS = 30_000;
/** 登录链路里 membership 身份探测是**尽力而为**，别拖住落库。 */
export const MINIMAX_IDENTITY_TIMEOUT_MS = 15_000;

/** 账号服务 origin（与 App 端登录 / 续期同一个域，不是 agent 域）。 */
export const MINIMAX_ACCOUNT_ORIGINS = {
  cn: "https://account.minimax.cn",
  global: "https://account.minimax.io",
};
/** 桌面客户端公开的 client_id（续期 / 设备码 grant 必须用它）。 */
export const MINIMAX_OAUTH_CLIENT_ID = "mcode-public";

export const DEFAULT_MINIMAX_SIGNIN_PROFILE = {
  lang: "en",
  osName: "Windows",
  browserName: "Chrome",
  browserLanguage: "en-US",
  browserPlatform: "Win32",
  timezoneOffsetMin: 480,
  deviceMemory: 16,
  cpuCoreNum: 8,
  screenWidth: 1920,
  screenHeight: 1080,
};

// ---------------------------------------------------------------------------
// 摘要与编码
// ---------------------------------------------------------------------------

export function md5Hex(value) {
  return createHash("md5").update(value, "utf8").digest("hex");
}

/** URLSearchParams 口径编码（encodeURIComponent + 空格转 `+`）。 */
export function formEncode(value) {
  return encodeURIComponent(value).replace(/%20/g, "+");
}

/** `x-signature` = md5(unixSeconds + salt + 原始 body)。 */
export function xSignature(unixSeconds, body) {
  return md5Hex(`${unixSeconds}${SIGNIN_SIGNATURE_SALT}${body}`);
}

/** `yy` = md5(encodeURIComponent(signUrl) + "_" + body + md5(String(unixMs)) + "ooui")。 */
export function yy(signUrl, body, unixMs) {
  return md5Hex(
    `${encodeURIComponent(signUrl)}_${body}${md5Hex(String(unixMs))}${SIGNIN_SIGNATURE_SUFFIX}`,
  );
}

// ---------------------------------------------------------------------------
// base / 查询串
// ---------------------------------------------------------------------------

/** 解析账号 base：显式 baseUrl > 国内默认 > 国际默认。 */
export function baseUrlOf(cred) {
  const explicit = (cred.baseUrl ?? "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  return cred.region === "cn" ? MINIMAX_BASE_CN : MINIMAX_BASE_GLOBAL;
}

/**
 * 插件级 base（与 builtin spec.baseUrlOf 同口径：只看 region）。
 *
 * `settingOf` 是 magpie options 注入的读设置通道：凭据 raw 没写 region 时兜底。
 * 读不到 / 抛错都退化到 cn —— 设置只是兜底，不能盖掉凭据里的真值。
 */
export function pluginBaseUrlOf(extra, settingOf) {
  let region = typeof extra?.region === "string" ? extra.region : "";
  if (region.trim() === "" && typeof settingOf === "function") {
    try {
      const fromSetting = settingOf("minimax.region");
      if (typeof fromSetting === "string") region = fromSetting;
    } catch {
      /* 设置读不到 = 用默认 cn */
    }
  }
  return region.trim().toLowerCase() === "global" ? MINIMAX_BASE_GLOBAL : MINIMAX_BASE_CN;
}

/** UA：桌面画像（有 bearer）用桌面 UA，否则 Web UA。 */
export function userAgentOf(cred) {
  return cred.bearer
    ? MINIMAX_DESKTOP_USER_AGENT.replace("{version}", MINIMAX_DESKTOP_VERSION)
    : MINIMAX_WEB_USER_AGENT;
}

/** 查询串里的 user_id：**只接受纯数字**，其余一律当「没给」（发 "0"）。 */
export function numericUserIdOf(userId) {
  const value = String(userId ?? "").trim();
  return /^\d+$/.test(value) ? value : "0";
}

/**
 * 签到查询串，**顺序即契约**（Web 包按此顺序拼，重排会让 yy 失效）。
 * forSignature=true 时保留 op_ticket（字面量 "undefined"）；为 false 时丢弃它。
 */
export function buildSigninQuery(
  cred,
  unixMs,
  forSignature,
  profile = DEFAULT_MINIMAX_SIGNIN_PROFILE,
) {
  const width = cred.screenWidth || profile.screenWidth;
  const height = cred.screenHeight || profile.screenHeight;
  const pairs = [
    ["device_platform", "web"],
    ["biz_id", "3"],
    ["app_id", "3001"],
    ["version_code", "22201"],
    ["unix", String(unixMs)],
    ["timezone_offset", String(profile.timezoneOffsetMin * 60)],
    ["sys_language", profile.lang],
    ["lang", profile.lang],
    ["uuid", cred.uuid],
    ["device_id", cred.deviceId],
    ["os_name", profile.osName],
    ["browser_name", profile.browserName],
    ["device_memory", String(profile.deviceMemory)],
    ["cpu_core_num", String(profile.cpuCoreNum)],
    ["browser_language", profile.browserLanguage],
    ["browser_platform", profile.browserPlatform],
    ["user_id", numericUserIdOf(cred.userId)],
    ["op_ticket", OP_TICKET_LITERAL],
    ["screen_width", String(width)],
    ["screen_height", String(height)],
    ["token", cred.bearer ? "" : cred.token],
    ["client", "web"],
  ];
  const out = [];
  for (const [key, value] of pairs) {
    if (key === "op_ticket" && !forSignature) continue;
    if (!value && key !== "op_ticket") continue;
    out.push(`${key}=${formEncode(value)}`);
  }
  return out.join("&");
}

/** 构造签到类请求：签名基址是相对路径 + 查询串，线上 URL 是 base + 查询串。 */
export function signinTarget(
  cred,
  path,
  opts = {},
  profile = DEFAULT_MINIMAX_SIGNIN_PROFILE,
) {
  const unixMs = opts.unixMs ?? Date.now();
  const method = opts.method ?? "GET";
  const body = opts.body ?? "";
  const signed = `${path}?${buildSigninQuery(cred, unixMs, true, profile)}`;
  const wire = `${path}?${buildSigninQuery(cred, unixMs, false, profile)}`;
  return {
    method,
    url: `${baseUrlOf(cred)}${wire}`,
    signUrl: signed,
    unixMs,
    body,
    checkin: true,
  };
}

/** 造请求头：签到类 yy/x-signature 的 body 口径与普通接口不同。 */
export function minimaxHeaders(cred, target) {
  const base = baseUrlOf(cred);
  const unixSeconds = Math.floor(target.unixMs / 1000);
  const yyBody = target.checkin ? "{}" : target.body;
  const headers = {
    accept: target.checkin ? "*/*" : "application/json, text/plain, */*",
    "content-type": "application/json",
    origin: base,
    referer: `${base}/`,
    "user-agent": userAgentOf(cred),
    token: cred.token,
    "x-timestamp": String(unixSeconds),
    "x-signature": xSignature(unixSeconds, target.body),
    yy: yy(target.signUrl, yyBody, target.unixMs),
  };
  if (cred.bearer) {
    headers["Authorization"] = `Bearer ${cred.bearer}`;
    delete headers["token"];
  }
  return headers;
}

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

function num(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function str(value) {
  return typeof value === "string" ? value : "";
}

/** `core` = payload.data(dict) 或 payload 本身。 */
export function coreOf(payload) {
  const data = payload["data"];
  return typeof data === "object" && data !== null && !Array.isArray(data)
    ? data
    : payload;
}

export function parseSigninPanel(core) {
  const days = [];
  const raw = core["days"];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      days.push({
        dayNo: num(item["day_no"]),
        points: num(item["points"]),
        status: num(item["status"]),
        isToday: item["is_today"] === true,
      });
    }
  }
  return { scene: num(core["scene"]), days };
}

/** 今日是否已领。status：1=未来不可领、2=今日未领、3=已领。 */
export function panelClaimedToday(panel) {
  const today = panel.days.find((d) => d.isToday);
  return today !== undefined && today.status === 3;
}

/** 今日那笔的积分（不论已签 / 未签，一律给当日条目真实值）。 */
export function panelTodayPoints(panel) {
  const today = panel.days.find((d) => d.isToday);
  return today ? today.points : 0;
}

export function parseSigninClaim(core) {
  const panelRaw = core["panel"];
  return {
    claimId: num(core["claim_id"]),
    result: num(core["claim_result"]),
    dayNo: num(core["day_no"]),
    points: num(core["points"]),
    panel:
      typeof panelRaw === "object" && panelRaw !== null && !Array.isArray(panelRaw)
        ? parseSigninPanel(panelRaw)
        : null,
  };
}

export function parseCredit(core) {
  const summary = core["op_credit_summary"];
  let credit;
  if (typeof summary === "object" && summary !== null && !Array.isArray(summary)) {
    credit = {
      planName: str(core["plan_name"]),
      planType: num(core["plan_type"]),
      total: num(summary["total_remaining_amount"]),
      free: num(summary["free_remaining_amount"]),
      purchased: num(summary["purchased_remaining_amount"]),
    };
  } else {
    credit = {
      planName: str(core["plan_name"]),
      planType: num(core["plan_type"]),
      total: num(core["opcredit_balance"]) || num(core["total_remains_credit"]),
      free: 0,
      purchased: 0,
    };
  }
  // 上游账号身份：membership 应答的 op_group_id，字段缺失 / 空串时不给键。
  const opGroupId = str(core["op_group_id"]);
  if (opGroupId !== "") credit.opGroupId = opGroupId;
  return credit;
}

/** membership 的 model_display → 可用上游模型串集合；字段缺失回 null（不过滤）。 */
export function parseModelDisplay(core) {
  const raw = core["model_display"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const available = new Set();
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    if (value["access_state"] !== "available") continue;
    const upstream = String(key ?? "").trim().replace(/^minimax\//i, "");
    if (upstream !== "") available.add(upstream);
  }
  return available;
}

/** 时间字段归一化到 epoch 秒（> 1e11 视为毫秒）。 */
function epochSeconds(value) {
  const n = num(value);
  if (n <= 0) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : n;
}

export function parseCreditGrants(core) {
  const raw = core["details"];
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    out.push({
      grantedAt: epochSeconds(item["granted_at_ms"] ?? item["granted_at"]),
      expiresAt: epochSeconds(
        item["expire_at_ms"] ?? item["expires_at"] ?? item["expire_at"],
      ),
      granted: num(item["granted_amount"] ?? item["granted"]),
      remaining: num(item["remaining_amount"] ?? item["remaining"]),
    });
  }
  return out;
}

/** 「最早到期」= 仍有余额的发放里最小的 expires_at（epoch 秒）。 */
export function earliestGrantExpiry(grants) {
  let best = null;
  for (const g of grants) {
    if (g.remaining <= 0) continue;
    if (g.expiresAt <= 0) continue;
    if (best === null || g.expiresAt < best) best = g.expiresAt;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 凭据 → 账号（唯一真源）
// ---------------------------------------------------------------------------

/**
 * 凭据行 / 账号快照 → 账号。
 *
 * ⚠️ kind=oauth 的行没有 bearer 字段：bearer 从 kind 派生（桌面凭据的
 * access token 同时就是 bearer）。手搓字段会走 web JWT 路径直接 401。
 * ⚠️ userId 只认纯数字 user_id，不认 uid（uid 是显示名哈希，塞进去会 400）。
 */
export function minimaxAccountOf(input) {
  const raw = input.extra ?? {};
  const strOf = (key) => {
    const v = raw[key];
    return typeof v === "string" ? v.trim() : "";
  };
  const numOf = (key) => {
    const v = raw[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const token = input.token ?? "";
  const bearer = strOf("bearer") || (strOf("kind") === "oauth" && token ? token : "");
  return {
    region: (input.region ?? "").trim().toLowerCase() === "global" ? "global" : "cn",
    token,
    bearer: bearer || null,
    uuid: strOf("uuid"),
    deviceId: strOf("device_id"),
    userId: strOf("user_id") || null,
    baseUrl: strOf("base_url") || null,
    screenWidth: numOf("screen_width"),
    screenHeight: numOf("screen_height"),
  };
}

/** uuid / device_id 是签名的组成部分，缺了必然被上游认成另一台设备。 */
function requireDevice(account) {
  if (!(account.uuid ?? "").trim() || !(account.deviceId ?? "").trim()) {
    throw new CheckinError("minimax 账号缺少 uuid / device_id,无法构造签名请求");
  }
  if (!(account.token ?? "").trim() && !(account.bearer ?? "").trim()) {
    throw new CheckinError("minimax 账号没有可用令牌");
  }
}

// ---------------------------------------------------------------------------
// 网络层（签名请求）
// ---------------------------------------------------------------------------

function targetOf(account, path, opts = {}) {
  const target = signinTarget(account, path, {
    method: opts.method ?? "GET",
    body: opts.body ?? "",
  });
  return {
    url: target.url,
    method: target.method,
    headers: minimaxHeaders(account, target),
    body: target.body === "" ? undefined : target.body,
  };
}

/** 发一次签名请求并把响应体解析成对象（统一错误口径）。 */
async function callJson(account, path, label, opts = {}) {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? MINIMAX_TIMEOUT_MS;

  const send = async (acct) => {
    const req = targetOf(acct, path, { method: opts.method, body: opts.body });
    try {
      return await fetchFn(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new CheckinError(`minimax ${label} 请求超时(${timeoutMs}ms)`);
      }
      throw new CheckinError(
        `minimax ${label} 请求失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  let resp = await send(account);
  let renewFailure = null;
  let retriedWithNewToken = false;

  // 401/403 → 自动续期并**重试一次**（只一次：仍 401 说明 refresh_token 也废了）。
  if ((resp.status === 401 || resp.status === 403) && opts.onAuthExpired) {
    try {
      const renewed = await opts.onAuthExpired(account);
      if (renewed !== null) {
        retriedWithNewToken = true;
        resp = await send(renewed);
      } else {
        renewFailure = "没有可用的 refresh_token(续期回调返回 null)";
      }
    } catch (err) {
      renewFailure = err instanceof Error ? err.message : String(err);
    }
  }

  let text;
  try {
    text = await resp.text();
  } catch (err) {
    throw new CheckinError(
      `minimax ${label} 读取响应失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 401/403 在读 body 之前判定：上游常回空 body，空就是唯一信号。
  if (resp.status === 401 || resp.status === 403) {
    let suffix = "";
    if (opts.onAuthExpired) {
      suffix =
        renewFailure !== null
          ? `(自动续期未成功: ${renewFailure})`
          : retriedWithNewToken
            ? "(已用 refresh_token 换新令牌并重试,上游仍拒绝:请检查设备指纹或账号状态)"
            : "(已尝试用 refresh_token 自动续期,仍失败)";
    }
    throw new CheckinError(
      `minimax ${label} 鉴权失败(HTTP ${resp.status}):凭据可能已过期${suffix}`,
    );
  }
  if (resp.status >= 400) {
    throw new CheckinError(`minimax ${label} HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    throw new CheckinError(`minimax ${label} 返回非 JSON: ${trimmed.slice(0, 200)}`);
  }
  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    throw new CheckinError(`minimax ${label} 返回非法 JSON: ${trimmed.slice(0, 200)}`);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new CheckinError(`minimax ${label} 返回非对象`);
  }
  return payload;
}

export async function minimaxSigninStatus(account, opts = {}) {
  requireDevice(account);
  const payload = await callJson(account, MINIMAX_SIGNIN_STATUS_PATH, "signin status", opts);
  return parseSigninPanel(coreOf(payload));
}

/** 领取今日积分。幂等：今天已领时上游回 claim_result=2，不是错误。 */
export async function minimaxSigninClaim(account, opts = {}) {
  requireDevice(account);
  const payload = await callJson(account, MINIMAX_SIGNIN_CLAIM_PATH, "signin claim", {
    ...opts,
    method: "POST",
    body: "{}",
  });
  return parseSigninClaim(coreOf(payload));
}

/** 读余额（POST `{}`）。 */
export async function minimaxCredit(account, opts = {}) {
  requireDevice(account);
  const payload = await callJson(account, MINIMAX_CREDIT_PATH, "credit", {
    ...opts,
    method: "POST",
    body: "{}",
  });
  return parseCredit(coreOf(payload));
}

/** 读发放明细（GET）—— 「最早到期」的唯一证据来源。 */
export async function minimaxCreditGrants(account, opts = {}) {
  requireDevice(account);
  const payload = await callJson(account, MINIMAX_CREDIT_DETAILS_PATH, "credit details", opts);
  return parseCreditGrants(coreOf(payload));
}

/**
 * 只读探测 membership 的 `op_group_id`（账号级身份）。
 *
 * ⚠️ 绝不透传 onAuthExpired：探测失败（网络 / 401 / 字段缺失）一律回 null，
 * 由调用方退化到旧判据 —— 探测失败不能让登录失败。
 */
export async function minimaxMembershipIdentity(account, opts = {}) {
  try {
    requireDevice(account);
    const payload = await callJson(account, MINIMAX_CREDIT_PATH, "membership identity", {
      fetchFn: opts.fetchFn,
      timeoutMs: opts.timeoutMs ?? MINIMAX_IDENTITY_TIMEOUT_MS,
      method: "POST",
      body: "{}",
    });
    const raw = coreOf(payload)["op_group_id"];
    const opGroupId = typeof raw === "string" ? raw.trim() : "";
    return opGroupId !== "" ? { opGroupId } : null;
  } catch {
    return null;
  }
}
