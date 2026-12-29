/**
 * WorkBuddy 额度探针 —— 从 `core/collector/quota.ts` 的 workbuddy 分支迁移，零 @as-one/core 依赖。
 *
 * 口径（原实现实测，不要改）：
 * - 额度走**计费站**（cn=www.codebuddy.cn / global=www.workbuddy.ai），不是聊天主机。
 * - 区域：显式 `region` 优先，否则按 token 的 JWT `iss` 推断；未知值回退 global。
 * - 余量优先取 `*Precise` 字符串字段；一次性包余量 <=0 / 已过期整包剔除。
 * - 计费头带 X-Machine-ID / X-Session-ID / X-No-Enterprise-Id（官方计费路径口径），
 *   与签到头不同，不可混用。
 */

import {
  BILLING_BASES,
  REGION_BASES,
  buildChatHeaders,
  deriveId,
  detectRegionFromToken,
  jwtClaim,
  normalizeRegion,
} from "./auth.mjs";

export const RESOURCE_PATH = "/v2/billing/meter/get-user-resource";
export const QUOTA_TIMEOUT_MS = 30_000;
const BILLING_UA = "CodeBuddy/2.63.2 CLI/2.63.2";
const WINDOW_MS = 100 * 365.25 * 86400 * 1000;

export function numberOf(value) {
  if (typeof value === "boolean" || value == null) return null;
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : NaN;
  return Number.isFinite(n) ? n : null;
}

export function toEpochSeconds(value) {
  const n = numberOf(value);
  if (n !== null) return Math.round(n >= 1e11 ? n / 1000 : n);
  if (typeof value === "string") {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return Math.round(d.getTime() / 1000);
  }
  return null;
}

function precise(raw, preciseKey, numberKey) {
  for (const key of [preciseKey, numberKey]) {
    const n = numberOf(raw?.[key]);
    if (n !== null) return Math.max(0, n);
  }
  return 0;
}

function accountsOf(payload) {
  try {
    const a = payload?.data?.Response?.Data?.Accounts;
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

/** 解析计费应答 → 快照（纯函数，导出给测试）。 */
export function parseWorkbuddy(
  payload,
  credentialKey,
  fetchedAt = Math.floor(Date.now() / 1000),
  now = Date.now() / 1000,
) {
  let remaining = 0;
  let nearest = null;
  const packs = [];
  for (const a of accountsOf(payload)) {
    if (!a || typeof a !== "object") continue;
    const monthly = a["CapacityType"] === 4;
    const remain = monthly
      ? precise(a, "CycleCapacityRemainPrecise", "CycleCapacityRemain")
      : precise(a, "CapacityRemainPrecise", "CapacityRemain");
    const size = monthly
      ? precise(a, "CycleCapacitySizePrecise", "CycleCapacitySize")
      : precise(a, "CapacitySizePrecise", "CapacitySize");
    const expires = monthly
      ? null
      : toEpochSeconds(a["ExpiredTime"]) ?? toEpochSeconds(a["CycleEndTime"]);
    const refresh = monthly ? toEpochSeconds(a["CycleEndTime"]) : null;
    // 一次性包：余量 <=0 或已过期 → 整包剔除（对可用额度零贡献）。
    if (!monthly && (remain <= 0 || (expires !== null && expires <= now))) continue;
    remaining += remain;
    if (expires !== null && (nearest === null || expires < nearest)) nearest = expires;
    packs.push({
      name: typeof a["PackageName"] === "string" && a["PackageName"] ? a["PackageName"] : "(未命名)",
      limit: size === null ? null : Math.round(size * 100) / 100,
      used: null,
      remain: Math.round(remain * 100) / 100,
      expires_at: expires,
      counts_for_expiry: expires !== null,
      extra: { monthly, refresh_at: refresh },
    });
  }
  return {
    credentialKey,
    remaining: Math.round(remaining),
    limit: null,
    expires_at: nearest,
    fetched_at: fetchedAt,
    packs,
    error: null,
  };
}

/** 计费请求头：复用聊天身份头，再补计费站专属头。 */
export function workbuddyQuotaHeaders(account, region) {
  const realm = normalizeRegion(region);
  const origin = BILLING_BASES[realm];
  const headers = buildChatHeaders(
    account.token,
    realm,
    account.uid ?? undefined,
    undefined,
    account.enterprise_id ?? undefined,
  );
  headers["Origin"] = origin;
  headers["Referer"] = `${origin}/`;
  headers["User-Agent"] = BILLING_UA;
  headers["Accept"] = "application/json";
  const uid = account.uid || jwtClaim(account.token, "sub") || "anonymous";
  headers["X-Machine-ID"] = deriveId(uid, "machine");
  headers["X-Session-ID"] = deriveId(uid, "session");
  if (account.enterprise_id) {
    headers["X-Enterprise-Id"] = account.enterprise_id;
    headers["X-Tenant-Id"] = account.enterprise_id;
  } else {
    headers["X-No-Enterprise-Id"] = "1";
  }
  return headers;
}

function requestBody(now = new Date()) {
  const end = new Date(now.getTime() + WINDOW_MS);
  const fmt = (d) => {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: "p_tcaca",
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(end),
  };
}

/** 单账号额度探针：显式 region 优先，否则按 token iss 推断。 */
export async function probeWorkbuddyQuota(
  account,
  { fetchFn = fetch, timeoutMs = QUOTA_TIMEOUT_MS, baseUrl } = {},
) {
  const region = String(account.region ?? "")
    .trim()
    .toLowerCase() || detectRegionFromToken(account.token);
  const realm = region === "cn" ? "cn" : "global";
  const base = (baseUrl ?? BILLING_BASES[realm]).replace(/\/+$/, "");
  const url = `${base}${RESOURCE_PATH}`;
  let response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: workbuddyQuotaHeaders(account, realm),
      body: JSON.stringify(requestBody()),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(`workbuddy 额度查询超时(${timeoutMs}ms)`);
    }
    throw new Error(`workbuddy 额度查询连接失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  let text;
  try {
    text = await response.text();
  } catch (err) {
    throw new Error(`workbuddy 额度响应读取失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (response.status >= 400) {
    throw new Error(`workbuddy 计费接口 HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`workbuddy 额度响应不是 JSON(HTTP ${response.status})`);
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("workbuddy 额度响应不是对象");
  }
  return parseWorkbuddy(payload, account.credentialKey, Math.floor(Date.now() / 1000));
}

/** probe 快照的 expires_at → usage 窗口的 resetsAt（唯一来源，不自己算窗口）。 */
export function resetsAtOf(snapshot) {
  const at = snapshot?.expires_at;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined;
}

/**
 * 只读判别「会话是否已被上游拒绝」—— 401 时打聊天主机的 GET /v2/plugin/account。
 *
 * ⚠️ 绝不能拿 refresh 端点当探测：refresh token 是单次轮换的，打一次就作废。
 * 计费主机不是聊天主机，会话鉴权层在聊天主机上，所以 base 用 REGION_BASES，
 * 不是 BILLING_BASES（迁移时这里踩过坑，已按原实现纠正）。
 */
export async function probeSessionDead(fetchFn, access, extra) {
  const region = normalizeRegion(String(extra?.region ?? "cn"));
  const base = (REGION_BASES[region] ?? "https://copilot.tencent.com").replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${access}`, Accept: "application/json" };
  if (typeof extra?.domain === "string" && extra.domain !== "") headers["X-Domain"] = extra.domain;
  if (typeof extra?.uid === "string" && extra.uid !== "") headers["X-User-Id"] = extra.uid;
  let resp;
  try {
    resp = await fetchFn(`${base}/v2/plugin/account`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return "unknown";
  }
  return resp.status === 401 ? "dead" : "alive";
}

/** 面板 usage 钩子：探针 → 窗口，含 401 会话失效的可操作文案。 */
export async function usageOf(getAuth, fetchFn, options = {}) {
  const snapshot = await getAuth();
  const raw = snapshot?.raw && typeof snapshot.raw === "object" && !Array.isArray(snapshot.raw)
    ? snapshot.raw
    : snapshot ?? {};
  const token =
    [snapshot?.access, snapshot?.key, snapshot?.cookie, snapshot?.secret].find(
      (x) => typeof x === "string" && x.trim(),
    )?.trim() ?? "";
  if (!token) throw new Error(`[workbuddy-plugin] 账号快照里没有 access token`);
  const username = typeof snapshot?.username === "string" ? snapshot.username : "";
  // 区域优先级：凭据 raw > 工厂 options（双区支持）。没有显式值时探针按 token iss 推断。
  const explicitRegion = raw.region ?? options.region ?? options.defaultRegion;
  const regionArg =
    typeof explicitRegion === "string" && explicitRegion.trim() !== ""
      ? normalizeRegion(explicitRegion)
      : null;
  try {
    const snap = await probeWorkbuddyQuota(
      {
        credentialKey: `workbuddy/${username}`,
        provider: "workbuddy",
        username,
        token,
        region: regionArg,
        uid: typeof raw.uid === "string" ? raw.uid : null,
        enterprise_id: typeof raw.enterprise_id === "string" ? raw.enterprise_id : null,
        extras: raw,
      },
      { fetchFn },
    );
    const remaining = snap.remaining;
    const limit = snap.limit;
    const used =
      limit !== null && limit > 0 && remaining !== null
        ? Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)))
        : null;
    const resetsAt = resetsAtOf(snap);
    return {
      windows: [
        {
          name: "额度",
          used,
          amount: remaining ?? undefined,
          limit: limit ?? undefined,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        },
      ],
      signIn: "kept",
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // 只有计费接口 HTTP 401 才值得怀疑会话已死；用聊天主机只读端点二次确认。
    if (/计费接口 HTTP 401\b/.test(detail) && (await probeSessionDead(fetchFn, token, raw)) === "dead") {
      return {
        error:
          "登录已失效：上游已拒绝该账号的会话（模型与计费接口均 401）。" +
          "请在渠道页重新扫码登录该账号，登录后会就地覆盖当前座位，不会新建账号。",
        signIn: "expired",
      };
    }
    throw err;
  }
}
