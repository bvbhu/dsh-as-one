import {
  createCipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { POOL_USAGE_URL, sensenova_username } from "./quota.mjs";

/** 独立插件内联的最小上游错误类型（原自 core/connectors/types.ts）。 */
export class UpstreamError extends Error {
  constructor(kind, message, retryable, httpStatus) {
    super(message);
    this.name = "UpstreamError";
    this.kind = kind;
    this.retryable = retryable;
    this.httpStatus = httpStatus;
  }
}

/** IAM 基础地址。 */
export const IAM_BASE = "https://iam.sensecoreapi.cn";
/** OIDC 授权地址（必须用这个发起，CSRF cookie 域问题）。 */
export const OIDC_AUTH = "https://platform.sensenova.cn/oauth2/auth";
/** OIDC token 地址。 */
export const OIDC_TOKEN = "https://signin.sensecore.cn/oauth2/token";
/** JWKS 地址。 */
export const JWKS_URL = "https://signin.sensecore.cn/.well-known/jwks.json";
/** apiKeys 地址。 */
export const APIKEYS_URL = `${IAM_BASE}/iam/idp/v1/apiKeys`;
/**
 * 浏览器 UA —— 登录链与积分池接口都带它。平台侧对非浏览器 UA 的处理不稳定。
 */
export const SENSENOVA_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
export const CLIENT_ID = "nova";
export const REDIRECT_URI = "https://platform.sensenova.cn";
export const SCOPE = "openid offline offline_access";
export const JWKS_KID = "public:hydra.openid.id-token";

/** PKCE S256：(verifier 字符串, challenge)。 */
export function pkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

/** 密码 → 标准 JWE 紧凑五段（RSA-OAEP + A256GCM），与网页端一致。 */
export function encrypt_password_jwe(password, jwk) {
  const modulus = Buffer.from(jwk.n, "base64url");
  const exponent = Buffer.from(jwk.e, "base64url");
  const publicKey = createPublicKey({
    key: { kty: "RSA", n: modulus.toString("base64url"), e: exponent.toString("base64url") },
    format: "jwk",
  });
  const protectedHeader = { alg: "RSA-OAEP", enc: "A256GCM" };
  const protectedB64 = base64url(Buffer.from(JSON.stringify(protectedHeader), "utf-8"));
  const cek = randomBytes(32);
  const iv = randomBytes(12);
  const encryptedKey = publicEncrypt(
    { key: publicKey, padding: 4, oaepHash: "sha1" },
    cek,
  );
  const cipher = createCipheriv("aes-256-gcm", cek, iv);
  cipher.setAAD(Buffer.from(protectedB64, "utf-8"));
  const ciphertext = Buffer.concat([cipher.update(password, "utf-8"), cipher.final()]);
  const tagBytes = cipher.getAuthTag();
  return [protectedB64, base64url(encryptedKey), base64url(iv), base64url(ciphertext), base64url(tagBytes)].join(".");
}

/** base64url 编码（无填充）。 */
export function base64url(buf) {
  return buf.toString("base64url");
}

function sensenovaSnippet(body) {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  return text.replace(/\s+/g, " ").slice(0, 160);
}

/**
 * SenseNova 认证流 —— OAuth2 + PKCE + JWE 完整实现。
 * 所有网络请求通过构造时注入的 fetchFn，测试使用假 fetch，不发真实网络。
 */
export class SensenovaAuthFlow {
  #jwks = null;
  #jwtCache = new Map();
  #refreshTokenCache = new Map();

  constructor(fetchFn = globalThis.fetch) {
    this.fetchFn = fetchFn;
  }

  /** 账号密码 → 控制台 JWT（约 3h）。 */
  async login(account, username, password) {
    const name = sensenova_username(account) || sensenova_username(username);
    if (!username || !password) {
      throw new UpstreamError("auth", "登录需要 username 与 password", false, 401);
    }
    const { verifier, challenge } = pkce();
    const state = base64url(randomBytes(16));
    const jar = new CookieJar();
    const authUrl =
      `${OIDC_AUTH}?client_id=${CLIENT_ID}&code_challenge=${challenge}` +
      `&code_challenge_method=S256&redirect_uri=${REDIRECT_URI}` +
      `&response_type=code&scope=${SCOPE.replace(/ /g, "%20")}&state=${state}`;
    const challengeUrl = await this._followUntil(authUrl, (u) => u.includes("login_challenge="), 8, jar);
    const loginChallenge = new URL(challengeUrl).searchParams.get("login_challenge");
    if (!loginChallenge) throw new UpstreamError("auth", "未能解析 login_challenge", false, 401);
    const jwk = await this._pubkey();
    const encrypted = encrypt_password_jwe(password, jwk);
    const loginHeaders = {
      "Content-Type": "application/json",
      Origin: "https://platform.sensenova.cn",
      Referer: "https://platform.sensenova.cn/",
      "User-Agent": SENSENOVA_UA,
      Accept: "*/*",
    };
    const loginCookie = jar.header();
    if (loginCookie) loginHeaders.Cookie = loginCookie;
    const loginResp = await this.fetchFn(`${IAM_BASE}/iam/authn/v1/auth/nova/login`, {
      method: "POST",
      headers: loginHeaders,
      body: JSON.stringify({ username, password: encrypted, challenge: loginChallenge, is_encrypt: true }),
    });
    jar.absorb(loginResp);
    const loginBody = await loginResp.json();
    const redirect = loginBody.redirect;
    if (!redirect) {
      const msg = loginBody.message ?? loginBody.error ?? "无 redirect 字段";
      throw new UpstreamError("auth", `登录失败: ${msg}`, false, 401);
    }
    const codeUrl = await this._followUntil(redirect, (u) => u.includes("code="), 8, jar);
    const code = new URL(codeUrl).searchParams.get("code");
    if (!code) throw new UpstreamError("auth", "未能从回调地址解析 code", false, 401);
    const tokenResp = await this.fetchFn(OIDC_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": SENSENOVA_UA },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: SCOPE,
      }),
    });
    const token = await tokenResp.json();
    const access = token.access_token;
    if (!access) {
      const err = token.error_description ?? token.error ?? "未知";
      throw new UpstreamError("auth", `未返回 access_token: ${err}`, false, 401);
    }
    this.#jwtCache.set(sensenova_username(account), access);
    const refresh = token.refresh_token;
    if (typeof refresh === "string" && refresh !== "") {
      this.#refreshTokenCache.set(sensenova_username(account), refresh);
    }
    void name;
    return access;
  }

  /** 本次登录/续期拿到的 refresh_token（没有则 undefined）。 */
  refreshTokenFor(account) {
    return this.#refreshTokenCache.get(sensenova_username(account));
  }

  /** 用 refresh_token 换一个新的控制台 JWT —— 不需要密码。 */
  async refreshConsoleJwt(account, refreshToken) {
    if (!refreshToken) throw new UpstreamError("auth", "没有 refresh_token", false, 401);
    const resp = await this.fetchFn(OIDC_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: SCOPE,
      }),
    });
    const token = await resp.json();
    const access = token.access_token;
    if (!access) {
      const err = token.error_description ?? token.error ?? "未知";
      throw new UpstreamError("auth", `刷新 JWT 失败: ${err}`, false, 401);
    }
    this.#jwtCache.set(sensenova_username(account), access);
    const next = token.refresh_token;
    if (typeof next === "string" && next !== "") this.#refreshTokenCache.set(sensenova_username(account), next);
    return access;
  }

  /** 拉取控制台积分池用量(pool-usage)。 */
  async fetch_pool_usage(account, jwt) {
    const token = jwt ?? this.#jwtCache.get(sensenova_username(account));
    if (!token) throw new UpstreamError("auth", `账号 ${account} 没有可用 JWT`, false, 401);
    const resp = await this.fetchFn(POOL_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        Referer: "https://platform.sensenova.cn/console",
        "User-Agent": SENSENOVA_UA,
      },
    });
    if (resp.status >= 400) {
      throw new UpstreamError("auth", `sensenova 积分池接口 HTTP ${resp.status}`, false, resp.status);
    }
    return resp.json();
  }

  /** 获取缓存的 JWT。 */
  jwtFor(account) {
    return this.#jwtCache.get(sensenova_username(account));
  }

  async #pubkey() {
    if (this.#jwks) return this.#jwks;
    const resp = await this.fetchFn(JWKS_URL);
    if (resp.status !== 200) throw new UpstreamError("auth", `JWKS 拉取失败 HTTP ${resp.status}`, false, resp.status);
    const body = await resp.json();
    const keys = Array.isArray(body.keys) ? body.keys : [];
    const jwk = keys.find((k) => k.kid === JWKS_KID);
    if (!jwk) throw new UpstreamError("auth", `JWKS 中没有 ${JWKS_KID}`, false, 401);
    this.#jwks = { n: jwk.n, e: jwk.e };
    return this.#jwks;
  }

  async #followUntil(start, predicate, maxHops = 8, jar) {
    let location = start;
    for (let i = 0; i < maxHops; i += 1) {
      if (location && predicate(location)) return location;
      const headers = { Accept: "*/*", "User-Agent": SENSENOVA_UA };
      const cookie = jar?.header();
      if (cookie) headers.Cookie = cookie;
      const resp = await this.fetchFn(location, { redirect: "manual", headers });
      jar?.absorb(resp);
      const loc = resp.headers.get("location");
      if (loc) {
        location = new URL(loc, location).toString();
        continue;
      }
      if (resp.status === 200 || resp.status === 201) {
        const text = await resp.text();
        const next = this.#nextFromHtml(text);
        if (next) {
          location = new URL(next, location).toString();
          continue;
        }
      }
      break;
    }
    if (location && predicate(location)) return location;
    throw new UpstreamError("auth", "登录回调链中断:未取到 authorization code", false, 401);
  }

  #nextFromHtml(html) {
    if (!html) return null;
    const codeUrl = html.match(/(https?:\/\/[^"'\s<>]+[?&]code=[^&"'\s<>]+)/);
    if (codeUrl) return codeUrl[1];
    const meta = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+url=["']([^"']+)/i);
    if (meta) return meta[1].replace(/&amp;/g, "&");
    for (const pattern of [
      /window\.location\.replace\(["']([^"']+)["']\)/,
      /window\.location\.href\s*=\s*["']([^"']+)["']/,
      /location\.href\s*=\s*["']([^"']+)["']/,
      /window\.location\s*=\s*["']([^"']+)["']/,
    ]) {
      const js = html.match(pattern);
      if (js) return js[1].replace(/&amp;/g, "&");
    }
    return null;
  }
}

/** 极简 cookie jar：合并 Set-Cookie，逐跳回传。 */
export class CookieJar {
  #cookies = new Map();

  absorb(resp) {
    const withSet = resp.headers;
    const lines = typeof withSet.getSetCookie === "function" ? withSet.getSetCookie() : [];
    const raw = lines.length > 0 ? lines : [resp.headers.get("set-cookie") ?? ""];
    for (const line of raw) {
      if (!line) continue;
      const pair = line.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) this.#cookies.set(pair.slice(0, eq).trim(), pair);
    }
  }

  header() {
    return [...this.#cookies.values()].join("; ");
  }
}
