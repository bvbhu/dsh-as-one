/**
 * WorkBuddy 扫码登录 —— 从 core/connectors/workbuddy-login.ts 迁移的 A 类纯逻辑。
 *
 * 零 @as-one/core 依赖：会话状态在本进程内，网络由调用方注入 fetch。
 * 2026-12-14 用户定案：as-one 自己登录一次，独立持有一份会话，不与桌面端换号绑定。
 *
 * 协议：
 * 1. POST {base}/v2/plugin/auth/state?platform=workbuddy → data.state + data.authUrl
 * 2. 用户确认后轮询 GET {base}/v2/plugin/auth/token?state=... → access/refresh
 * 3. GET {base}/v2/plugin/account 取身份（uid/nickname/uin/enterpriseId）
 */

export const PLUGIN_API_PREFIX = "/v2/plugin";
export const LOGIN_TIMEOUT_MS = 600_000;
export const LOGIN_POLL_INTERVAL_MS = 3_000;

/** 登录基址：CN 单宿；global 允许显式覆盖（两个品牌域各自签发）。 */
export function workbuddyLoginBase(region, explicitBase) {
  if (region === "cn") return "https://www.codebuddy.cn";
  const trimmed = String(explicitBase ?? "").trim();
  if (trimmed !== "") return trimmed.replace(/\/+$/, "");
  return "https://www.workbuddy.ai";
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 上游信封的 data 对象；不是对象一律当空。 */
export function envelopeDataOf(document) {
  if (!isRecord(document)) return {};
  return isRecord(document.data) ? document.data : {};
}

/** 取第一个非空字符串（number 也认：uid/uin 有时是 number）。 */
export function firstStringOf(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

export function optionalStringOf(source, keys) {
  const value = firstStringOf(source, keys);
  return value === "" ? undefined : value;
}

/** 到期时间：绝对秒/毫秒或相对 TTL 秒，两种都收。 */
export function expiryMsOf(source, absoluteKeys, ttlKeys, nowMs = Date.now()) {
  for (const key of absoluteKeys) {
    const raw = source[key];
    const value =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim() !== ""
          ? Number(raw)
          : NaN;
    if (Number.isFinite(value) && value > 0) {
      return value > 1e12 ? value : value * 1000;
    }
  }
  for (const key of ttlKeys) {
    const raw = source[key];
    const value = typeof raw === "number" ? raw : NaN;
    if (Number.isFinite(value) && value > 0) return nowMs + value * 1000;
  }
  return undefined;
}

/** 上游签发 state 的应答解析。 */
export function parseStateResponse(document) {
  const data = envelopeDataOf(document);
  const state = firstStringOf(data, ["state", "State"]);
  if (state === "") return null;
  const authUrl = firstStringOf(data, ["authUrl", "auth_url", "url", "Url"]);
  return { state, authUrl };
}

/** 轮询应答解析（code=0/200 且有 accessToken 才算成功）。 */
export function parseTokenResponse(document, nowMs = Date.now()) {
  if (!isRecord(document)) return null;
  const code = typeof document.code === "number" ? document.code : -1;
  if (code !== 0 && code !== 200) return null;
  const data = envelopeDataOf(document);
  const accessToken = firstStringOf(data, ["accessToken", "access_token", "AccessToken"]);
  if (accessToken === "") return null;
  return { accessToken, data };
}

/** access token 的 JWT 载荷 → 身份字段（资料接口缺失时兜底）。 */
export function jwtIdentityOf(token) {
  const empty = { sub: "", nickname: "", uin: "", preferredUsername: "" };
  if (typeof token !== "string") return empty;
  const parts = token.split(".");
  if (parts.length < 2) return empty;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return empty;
  }
  if (!isRecord(payload)) return empty;
  return {
    sub: firstStringOf(payload, ["sub", "Sub"]),
    nickname: firstStringOf(payload, ["nickname", "NickName"]),
    uin: firstStringOf(payload, ["uin", "Uin"]),
    preferredUsername: firstStringOf(payload, [
      "preferred_username",
      "preferredUsername",
    ]),
  };
}

/** 组装登录成功值：身份为空则抛错拒绝入库。 */
export function buildLoginSuccess(
  tokenData,
  accessToken,
  profile,
  nowMs = Date.now(),
) {
  const jwt = jwtIdentityOf(accessToken);
  const uid = firstStringOf(profile, ["uid", "Uid", "userId", "UserID"]) || jwt.sub;
  if (uid === "") {
    throw new Error(
      "无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息。" +
        "通常是上游资料接口临时异常，请稍后重新登录；若一直如此，说明这种登录方式不再提供身份信息。",
    );
  }
  const nickname =
    optionalStringOf(profile, ["nickname", "NickName", "ScreenName"]) ??
    optionalStringOf(jwt, ["nickname"]) ??
    optionalStringOf(jwt, ["preferredUsername"]);
  const uin = optionalStringOf(profile, ["uin", "Uin"]) ?? optionalStringOf(jwt, ["uin"]);
  const enterpriseId = optionalStringOf(profile, ["enterpriseId", "EnterpriseId"]);
  const refreshToken = firstStringOf(tokenData, [
    "refreshToken",
    "refresh_token",
    "RefreshToken",
  ]);
  const expiresAtMs =
    expiryMsOf(tokenData, ["expiresAt", "expires_at"], ["expiresIn", "expires_in"], nowMs) ?? 0;
  const refreshExpiresAtMs = expiryMsOf(
    tokenData,
    ["refreshExpiresAt", "refresh_expires_at"],
    ["refreshExpiresIn", "refresh_expires_in"],
    nowMs,
  );
  const domain =
    firstStringOf(tokenData, ["domain", "Domain"]) ||
    firstStringOf(profile, ["domain", "Domain"]);
  return {
    accessToken,
    refreshToken,
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain,
    uid,
    ...(nickname === undefined ? {} : { nickname }),
    ...(uin === undefined ? {} : { uin }),
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
  };
}

/* ------------------------------------------------------------------ *
 * 会话管理（进程内；零 IO，网络由注入 fetch 提供）
 * ------------------------------------------------------------------ */

const sessions = new Map();
let idCounter = 0;

export function resetWorkbuddyLoginsForTest() {
  sessions.clear();
  idCounter = 0;
}

export function workbuddyLoginCount() {
  return sessions.size;
}

function defaultLoginId() {
  idCounter += 1;
  return `wb-login-${Date.now().toString(36)}-${idCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readJson(response) {
  try {
    const text = await response.text();
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 发起登录：向上游要 state，返回用户要打开的授权页。 */
export async function startWorkbuddyLogin(region, deps = {}) {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.requestTimeoutMs ?? 30_000;
  const base = workbuddyLoginBase(region);
  const url = `${base}${PLUGIN_API_PREFIX}/auth/state?platform=workbuddy`;
  let response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { error: `连不上 ${base} 发起登录：${messageOf(err)}` };
  }
  const document = await readJson(response);
  if (document === undefined) {
    return { error: `登录服务返回了非 JSON 应答（HTTP ${response.status}）` };
  }
  const parsed = parseStateResponse(document);
  if (parsed === null) {
    return { error: `登录服务没有签发 state（HTTP ${response.status}）` };
  }
  const authUrl =
    parsed.authUrl !== ""
      ? parsed.authUrl
      : `${base}/login?platform=workbuddy&state=${encodeURIComponent(parsed.state)}`;
  const loginId = (deps.newId ?? defaultLoginId)();
  sessions.set(loginId, {
    loginId,
    region,
    base,
    state: parsed.state,
    authUrl,
    expiresAtMs: now() + LOGIN_TIMEOUT_MS,
    done: false,
  });
  return { loginId, authUrl, expiresInMs: LOGIN_TIMEOUT_MS };
}

/** 一次轮询的结论：done:false = 用户还没扫完。 */
export async function pollWorkbuddyLogin(loginId, region, deps = {}) {
  const now = deps.now ?? Date.now;
  const session = sessions.get(loginId);
  if (session === undefined) {
    return { done: true, error: "登录会话不存在或已结束，请重新发起" };
  }
  if (region !== undefined && session.region !== region) {
    return { done: true, error: "这个登录会话属于另一个区域，请在对应区域里继续" };
  }
  if (session.done) return terminalPollOf(session);
  if (now() > session.expiresAtMs) {
    session.done = true;
    session.error = "登录超时了，请重新发起";
    sessions.delete(loginId);
    return { done: true, error: session.error };
  }

  const doFetch = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.requestTimeoutMs ?? 30_000;
  let response;
  try {
    response = await doFetch(
      `${session.base}${PLUGIN_API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch {
    // 传输抖动不是登录失败：用户可能还在扫码，交给会话生死线兜底。
    return { done: false };
  }
  const document = await readJson(response);
  if (document === undefined) return { done: false };
  const token = parseTokenResponse(document, now());
  if (token === null) return { done: false };

  session.done = true;
  try {
    const profile = await fetchAccountProfile(
      session,
      token.accessToken,
      token.data,
      doFetch,
      timeoutMs,
    );
    const account = buildLoginSuccess(token.data, token.accessToken, profile, now());
    session.result = account;
    sessions.delete(loginId);
    return { done: true, account };
  } catch (err) {
    session.error = messageOf(err);
    sessions.delete(loginId);
    return { done: true, error: session.error };
  }
}

function terminalPollOf(session) {
  if (session.result !== undefined) return { done: true, account: session.result };
  return { done: true, error: session.error ?? "登录结束了但没有结果" };
}

/** 拉账号资料：/v2/plugin/account → 旧端点 /login/account，都没有就返回空。 */
async function fetchAccountProfile(session, accessToken, tokenData, doFetch, timeoutMs) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  const domain = firstStringOf(tokenData, ["domain", "Domain"]);
  if (domain !== "") headers["X-Domain"] = domain;
  for (const path of [
    `${PLUGIN_API_PREFIX}/account`,
    `${PLUGIN_API_PREFIX}/login/account`,
  ]) {
    try {
      const response = await doFetch(`${session.base}${path}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const document = await readJson(response);
      if (document === undefined) continue;
      const candidate = envelopeDataOf(document);
      if (firstStringOf(candidate, ["uid", "Uid", "userId", "UserID"]) !== "") {
        return candidate;
      }
    } catch {
      /* 资料是展示信息，抖动换下一条路 */
    }
  }
  return {};
}

/** 取消一次登录（用户关弹窗/换区域）。 */
export function cancelWorkbuddyLogin(loginId) {
  const session = sessions.get(loginId);
  if (session === undefined) return { ok: false, error: "登录会话不存在或已结束" };
  session.done = true;
  session.error = "已取消";
  sessions.delete(loginId);
  return { ok: true };
}
