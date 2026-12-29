/**
 * 设备码登录（RFC 8628 + PKCE S256）—— 从 as-one 内置 minimax 插件搬运。
 *
 * 背景：minimax access token 约 12 小时过期，refresh_token 被上游轮换作废后
 * 只能重新授权。这里把命令行 scripts/minimax-device-login.mjs 的同一流程
 * 编成 magpie 的 auth.methods：面板「接入账号」区自动出现登录入口。
 *
 * ⚠️ 设备指纹：每次授权生成**新** uuid / device_id（官方客户端每账号一套）。
 * ⚠️ 身份：access token 是不透明令牌（mmoat_…），uid 按 phone > email >
 * user_id 取；全都没有时**不写 uid**（写 access_token 哈希会让每次重登都开新座位）。
 */

import { randomUUID, randomBytes, createHash } from "node:crypto";

import {
  CheckinError,
  MINIMAX_ACCOUNT_ORIGINS,
  MINIMAX_OAUTH_CLIENT_ID,
  MINIMAX_IDENTITY_TIMEOUT_MS,
  minimaxAccountOf,
  minimaxMembershipIdentity,
} from "./auth.mjs";

const DEVICE_OAUTH_SCOPE = "agent.default";
const DEVICE_OAUTH_AUDIENCE = "agent-backend";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/** base64url（无 padding）—— PKCE 与挑战串都要求这个编码。 */
function b64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** PKCE：verifier 32 字节随机，challenge = base64url(sha256(verifier))。 */
function pkcePair() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

/** 申请一次设备码挑战：POST `{origin}/oauth2/device/code`。 */
export async function minimaxDeviceChallenge(region, deps = {}) {
  const origin = MINIMAX_ACCOUNT_ORIGINS[region];
  const { verifier, challenge } = pkcePair();
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  let resp;
  try {
    resp = await fetchFn(`${origin}/oauth2/device/code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: MINIMAX_OAUTH_CLIENT_ID,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: DEVICE_OAUTH_SCOPE,
        audience: DEVICE_OAUTH_AUDIENCE,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new CheckinError(`minimax 申请设备码超时(${timeoutMs}ms)`);
    }
    throw new CheckinError(
      `minimax 申请设备码失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const text = await resp.text();
  if (resp.status >= 400) {
    throw new CheckinError(`minimax 申请设备码被拒(HTTP ${resp.status}): ${text.slice(0, 300)}`);
  }
  let json;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    json = parsed;
  } catch {
    throw new CheckinError(`minimax 设备码响应形状不对: ${text.slice(0, 300)}`);
  }
  const deviceCode = typeof json["device_code"] === "string" ? json["device_code"] : "";
  const userCode = typeof json["user_code"] === "string" ? json["user_code"] : "";
  if (deviceCode === "" || userCode === "") {
    throw new CheckinError(
      `minimax 设备码响应缺少 device_code/user_code: ${text.slice(0, 300)}`,
    );
  }
  const verifyUrl =
    typeof json["verification_uri_complete"] === "string" &&
    json["verification_uri_complete"] !== ""
      ? json["verification_uri_complete"]
      : `${origin}/oauth-authorize?user_code=${encodeURIComponent(userCode)}`;
  const expiresInRaw = json["expires_in"];
  const intervalRaw = json["interval"];
  return {
    deviceCode,
    userCode,
    verifyUrl,
    verifier,
    expiresInS:
      typeof expiresInRaw === "number" && Number.isFinite(expiresInRaw) && expiresInRaw > 0
        ? expiresInRaw
        : 300,
    intervalS:
      typeof intervalRaw === "number" && Number.isFinite(intervalRaw) && intervalRaw > 0
        ? intervalRaw
        : 3,
  };
}

/** 解 JWT payload（不解签）—— 只取 user_id / 邮箱 / 手机号当展示名，不当权限。 */
function jwtClaimsOf(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length < 2) return {};
  try {
    // 不补 padding：Node 的 base64url 解码器本就接受无 padding 输入。
    const parsed = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function claimStringOf(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/**
 * 轮询设备码换 token。
 * - authorization_pending → 继续等；
 * - slow_down → 间隔 +5s（上限 30s）；
 * - expired_token / access_denied → 终结并如实带原因；
 * - 设备码有效期到 → 报「未被授权，请重新发起」。
 *
 * sleep / now 可注入（单测零真实等待）；signal 被取消时立即退出。
 */
export async function minimaxDeviceToken(challenge, region, opts = {}) {
  const origin = MINIMAX_ACCOUNT_ORIGINS[region];
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let intervalS = Math.max(1, challenge.intervalS || 3);
  const deadline = now() + challenge.expiresInS * 1000;
  let lastError = "";
  while (now() < deadline) {
    if (opts.signal?.aborted) throw new CheckinError("minimax 设备码授权已取消");
    await sleep(intervalS * 1000);
    if (opts.signal?.aborted) throw new CheckinError("minimax 设备码授权已取消");
    let resp;
    try {
      resp = await fetchFn(`${origin}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: MINIMAX_OAUTH_CLIENT_ID,
          grant_type: DEVICE_GRANT_TYPE,
          device_code: challenge.deviceCode,
          code_verifier: challenge.verifier,
        }).toString(),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
    } catch (err) {
      lastError =
        err instanceof Error && err.name === "TimeoutError"
          ? "轮询超时"
          : err instanceof Error
            ? err.message
            : String(err);
      continue;
    }
    const text = await resp.text();
    let json;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("not object");
      }
      json = parsed;
    } catch {
      lastError = `非 JSON 响应(HTTP ${resp.status}): ${text.slice(0, 200)}`;
      continue;
    }
    const accessToken = typeof json["access_token"] === "string" ? json["access_token"] : "";
    if (accessToken !== "") {
      // 身份优先级：id_token claims > access_token claims > 应答顶层。
      const idClaims = jwtClaimsOf(typeof json["id_token"] === "string" ? json["id_token"] : "");
      const accessClaims = jwtClaimsOf(accessToken);
      const pick = (keys) =>
        claimStringOf(idClaims, keys) ||
        claimStringOf(accessClaims, keys) ||
        claimStringOf(json, keys);
      const expiresIn = json["expires_in"];
      return {
        accessToken,
        refreshToken: typeof json["refresh_token"] === "string" ? json["refresh_token"] : "",
        expiresInS:
          typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
            ? expiresIn
            : null,
        userId: pick(["user_id", "sub", "userId", "uid", "id"]),
        email: pick(["email"]),
        phone: pick(["phone", "phone_number", "mobile", "phoneNumber"]),
      };
    }
    const err = typeof json["error"] === "string" ? json["error"] : "";
    if (err === "authorization_pending" || err === "") {
      lastError = "";
      continue;
    }
    if (err === "slow_down") {
      intervalS = Math.min(intervalS + 5, 30);
      lastError = "";
      continue;
    }
    const desc = typeof json["error_description"] === "string" ? json["error_description"] : "";
    throw new CheckinError(`minimax 设备授权失败(${err || "unknown"}): ${desc.slice(0, 200)}`);
  }
  throw new CheckinError(
    `minimax 设备码在有效期内未被授权${lastError ? `(${lastError})` : ""} —— 请重新发起`,
  );
}

/**
 * 构造 magpie 的 auth.methods[0]（设备码登录 / 重新授权）。
 *
 * `hostFetch` 由 server(options) 注入（用户代理 fetch）。callback 的 opts 允许
 * 注入 sleep/now —— 生产不传用默认等待，测试传空实现即可零真实等待。
 */
export function deviceLoginMethod(hostFetch) {
  return {
    type: "oauth",
    label: "设备码登录 / 重新授权",
    keyless: true,
    async authorize(_inputs, _opts) {
      const device = await minimaxDeviceChallenge("cn", { fetchFn: hostFetch });
      return {
        url: device.verifyUrl,
        instructions:
          `在打开的页面里登录并授权（国内版，用户码 ${device.userCode}）。` +
          "完成后这里会自动继续，无需手动刷新。",
        method: "auto",
        // 浏览器由面板打开（opened:false），不抢用户的窗口管理权。
        opened: false,
        callback: async (_code, opts = {}) => {
          const tok = await minimaxDeviceToken(device, "cn", {
            fetchFn: hostFetch,
            signal: opts.signal,
            sleep: opts.sleep,
            now: opts.now,
          });
          // 身份优先级 phone > email > userId；全都没有时**不写 uid**。
          const uid = tok.phone || tok.email || tok.userId || "";
          // metadata → raw_json（persistSuccess）：与脚本 / 既有行逐字对齐。
          const metadata = {
            kind: "oauth",
            region: "cn",
            uuid: randomUUID(),
            device_id: String(Math.floor(10000000 + Math.random() * 89999999)),
            user_id: tok.userId,
            email: tok.email,
            phone: tok.phone,
            source: "device",
          };
          // 上游账号身份：换到新 token 后**只读**打一次 membership 取 op_group_id。
          // 探测失败（网络 / 401 / 超时 / 字段缺失）不写 opGroupId，登录照常成功。
          let opGroupId;
          try {
            const identity = await minimaxMembershipIdentity(
              minimaxAccountOf({ token: tok.accessToken, region: "cn", extra: metadata }),
              { fetchFn: hostFetch, timeoutMs: MINIMAX_IDENTITY_TIMEOUT_MS },
            );
            if (identity !== null) opGroupId = identity.opGroupId;
          } catch {
            /* 身份探测失败不影响登录：宿主按旧判据判重 */
          }
          return {
            type: "success",
            access: tok.accessToken,
            refresh: tok.refreshToken,
            ...(tok.expiresInS !== null && tok.expiresInS > 0
              ? { expires: Math.floor(Date.now() / 1000) + tok.expiresInS }
              : {}),
            ...(uid !== "" ? { uid } : {}),
            metadata: opGroupId !== undefined ? { ...metadata, opGroupId } : metadata,
          };
        },
      };
    },
  };
}
