/**
 * SenseNova 独立 magpie 插件（迁移自 as-one 内置 `plugin-builtin-sensenova.ts`，2026-12-20）。
 *
 * 为什么自研（用户 m79283 定案）：复刻原生请求形态，上游看到的就是它认识的客户端。
 * 推理端点 `token.sensenova.cn/v1/chat/completions` + Bearer api_key，body 由桥原样透传，
 * 插件只改写 URL + 换 Bearer 头。方言 chat 族（@ai-sdk/openai-compatible）。
 *
 * 凭据：沿用 credential.provider='sensenova' 的行 —— secret 槽就是 api_key；
 * provider id = "sensenova"（不变，复用凭据）。
 *
 * ⚠️ 迁移边界（2026-12-20）：本插件**不 import @as-one/core**。两类宿主状态经
 * 工厂 options 注入（宿主 plugin-migrate-core 负责接线）：
 * - `options.sensenovaLoginFrozen`（boolean）：SENSENOVA_LOGIN_STATE.frozen 冻结开关，**缺省冻结**（只有显式 false 才解冻）；
 * - `options.resetAtOf(provider, username) => epoch秒 | null`：原 quotaHub 额度重置时刻；
 * - `options.fetch`：宿主代理 fetch（原工厂注入，所有出站请求必须走它）。
 * 三者缺省时走安全默认（**冻结** / 查不到时刻 / 全局 fetch）。
 */

import { makeUsageOf } from "./src/login.mjs";
import {
  classify_rate_limit,
  ATTR_ENTITLEMENT,
  ATTR_RPM,
  ATTR_SHARED,
} from "./src/quota.mjs";
import { resetAtOf, resetAtHeaders, resetAtOfFromOptions } from "./src/reset.mjs";

export const PLUGIN_ID = "sensenova";
export const BASE_URL = "https://token.sensenova.cn/v1";
export { SENSENOVA_RESET_AT_HEADER } from "./src/reset.mjs";

/**
 * 429 同号退避表（用户 2026-11-28 m15681 定案，原插件逐字同值）：
 * 窗口型(tpm/rpm 码) 5s→10s，末位停 10s；瞬时型 5s；单次硬顶 10s。
 * 总预算由外层 signal（网关 real.wait_budget_s 剩余预算 = 请求超时时间）唯一控制。
 */
const WINDOW_RETRY_BACKOFF_S = [5, 10];
const COOLDOWN_ON_HOLD = 5;
const MAX_HOLD_DELAY_S = 10;

/** 这条响应是否值得连接器内部重试：仅 429，且非额度耗尽（额度耗尽要立刻交回换号）。 */
function isRetryableRateLimit(status, bodyText) {
  return status === 429 && classify_rate_limit(bodyText) !== ATTR_ENTITLEMENT;
}

/** 等待秒数：窗口型按 [5,10] 递增（末位停 10s），瞬时型 5s；都硬顶 10s。 */
function backoffSeconds(bodyText, windowedRounds) {
  const attr = classify_rate_limit(bodyText);
  const windowed = attr === ATTR_RPM || attr === ATTR_SHARED;
  const step = windowed
    ? WINDOW_RETRY_BACKOFF_S[Math.min(windowedRounds, WINDOW_RETRY_BACKOFF_S.length - 1)]
    : COOLDOWN_ON_HOLD;
  return Math.min(step, MAX_HOLD_DELAY_S);
}

/** 可被 abort 打断的等待——总预算一到立刻放行重试循环。 */
function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** 头去重：同名字段（大小写不同）只留后到的那份（防 content-type 大小写并存合并）。 */
function dedupeHeaders(headers) {
  const out = {};
  const seen = new Map();
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    const existing = seen.get(lower);
    if (existing !== undefined) delete out[existing];
    out[key] = value;
    seen.set(lower, key);
  }
  return out;
}

/** 从账号快照取 access token（secret / access / key 任一）。 */
function accessOf(snapshot) {
  const a = snapshot?.access;
  if (typeof a === "string" && a.trim() !== "") return a.trim();
  const k = snapshot?.key;
  if (typeof k === "string" && k.trim() !== "") return k.trim();
  return "";
}

/** 从账号快照取凭据 raw（raw 展开在最前）。 */
function extraOf(snapshot) {
  const raw = snapshot?.raw;
  return raw && typeof raw === "object" ? raw : snapshot ?? {};
}

/**
 * 造连接器 fetch：改写 URL + Bearer 头 + 429 同号退避重试 + 额度耗尽附恢复时刻。
 *
 * @param {typeof fetch} baseFetch 工厂 baseFetch（改写 URL/头，body 原样透传）。
 * @param {() => { username: string, extra: Record<string, unknown> }} getContext 出站上下文。
 * @param {typeof fetch} hostFetch 宿主 fetch（错误路径查 pool-usage 用）。
 * @param {Function|null} resetFn 宿主注入的 resetAtOf(provider, username)。
 */
function makeFetch(baseFetch, getContext, hostFetch, resetFn) {
  return async (_input, init) => {
    const signal = init?.signal ?? undefined;
    let windowedRounds = 0;
    /** 最近一次真实 429 的原文（预算耗尽时原样交回，用户 2026-11-18 定案）。 */
    let lastRateLimitBody = null;

    /** 取本账号限流恢复时刻（epoch 秒）；宿主注入没接 ⇒ null。 */
    const resetAtForAccount = async () => {
      const ctx = getContext();
      return await resetAtOf(resetFn, ctx.username, Math.floor(Date.now() / 1000));
    };

    /**
     * 交回 429 时附恢复时刻：上游 body 逐字不变，时刻走自定义 header。
     * 只有额度耗尽(ATTR_ENTITLEMENT)才附；繁忙限流不附（2026-12-16 定案）。
     */
    const withResetAt = async (body) => {
      const at = classify_rate_limit(body) === ATTR_ENTITLEMENT ? await resetAtForAccount() : null;
      return new Response(body, {
        status: 429,
        headers: { "content-type": "application/json", ...resetAtHeaders(at) },
      });
    };

    for (;;) {
      // 总预算由外层 signal 唯一控制；abort 时把最近一次真实 429 交回。
      if (signal?.aborted && lastRateLimitBody !== null) return await withResetAt(lastRateLimitBody);
      try {
        const response = await baseFetch(_input, init);
        if (response.ok) return response;
        if (response.status !== 429) return response;
        const bodyText = await response.clone().text().catch(() => "");
        lastRateLimitBody = bodyText;
        // 额度耗尽不内部重试（交网关换号），但仍要把恢复时刻用 header 带出去。
        if (!isRetryableRateLimit(response.status, bodyText)) {
          return classify_rate_limit(bodyText) === ATTR_ENTITLEMENT
            ? await withResetAt(bodyText)
            : response;
        }
        const attr = classify_rate_limit(bodyText);
        if (attr === ATTR_RPM || attr === ATTR_SHARED) windowedRounds += 1;
        const delay = backoffSeconds(bodyText, Math.max(0, windowedRounds - 1));
        await waitAbortable(delay * 1000, signal);
      } catch (err) {
        if (signal?.aborted) {
          // 预算耗尽：交回最近一次真实 429 原文（没有才编一条），让网关看到真实错误。
          return await withResetAt(
            lastRateLimitBody ??
              JSON.stringify({ error: { message: "sensenova 请求总超时预算耗尽" } }),
          );
        }
        throw err;
      }
    }
  };
}

/**
 * 插件工厂：返回标准 magpie hooks（config / auth / provider）。
 * 第二参 options 是宿主注入的能力（fetch / sensenovaLoginFrozen / resetAtOf）。
 */
export function server(_input, options = {}) {
  const hostFetch =
    typeof options.fetch === "function" ? options.fetch : globalThis.fetch.bind(globalThis);
  // ⚠️ **缺省必须冻结**（2026-12-20）：本源默认是 `SENSENOVA_LOGIN_STATE.frozen = true`
  // （用户定案「sensenova 整渠道冻结，直到网页能登录」）。宿主没注入这个开关时，
  // 旧版 as-one 或手工加载都可能走到这里 —— 若按 `=== true` 判，缺省就是「不冻结」，
  // 三个死号会立刻去打上游 token 端点，正好踩用户禁止的风控。所以只有宿主**显式**
  // 注入 `false` 才解冻。
  const frozen = options.sensenovaLoginFrozen !== false;
  const resetFn = resetAtOfFromOptions(options);

  const accountOf = async (getAuth) => {
    const snapshot = await getAuth();
    const access = accessOf(snapshot);
    if (access === "") throw new Error(`[${PLUGIN_ID}-plugin] 账号快照里没有 access token`);
    const username = typeof snapshot?.username === "string" ? snapshot.username : "";
    return { access, extra: extraOf(snapshot), username };
  };

  return {
    /** 静态描述：npm 决定线族（chat），api 给桥推导 base URL。 */
    config(cfg) {
      const providers = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
      cfg.provider = providers;
      providers[PLUGIN_ID] = {
        name: "SenseNova",
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
      };
    },

    auth: {
      provider: PLUGIN_ID,
      /**
       * 网关取凭据快照 → 造 fetch（改写 URL + Bearer 头，body/响应由桥处理）。
       * 包裹 429 同号退避 + 额度耗尽恢复时刻 header。
       */
      async loader(getAuth) {
        const { access, extra, username } = await accountOf(getAuth);
        const headers = dedupeHeaders({
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
        });
        const baseFetch = async (_url, init) => {
          const url = `${BASE_URL.replace(/\/+$/, "")}/chat/completions`;
          // 只允许 init.headers 的 Authorization 覆盖（续期重试换 token 用），
          // 其余头仍由插件决定，不让调用方改写。
          let outHeaders = headers;
          const overrideAuth =
            init?.headers instanceof Headers
              ? init.headers.get("Authorization")
              : init?.headers && typeof init.headers === "object"
                ? init.headers.Authorization ?? init.headers.authorization
                : undefined;
          if (typeof overrideAuth === "string" && overrideAuth !== "") {
            outHeaders = dedupeHeaders({ ...headers, Authorization: overrideAuth });
          }
          return hostFetch(url, {
            method: "POST",
            headers: outHeaders,
            body: typeof init?.body === "string" ? init.body : "{}",
            ...(init?.signal ? { signal: init.signal } : {}),
          });
        };
        const fetch = makeFetch(
          baseFetch,
          () => ({ username, extra }),
          hostFetch,
          resetFn,
        );
        return { baseURL: BASE_URL, fetch };
      },

      /** 面板额度：控制台 pool-usage（要 JWT，不是推理用的 api_key）。 */
      async usage(getAuth) {
        return await makeUsageOf({ frozen, hostFetch })(getAuth);
      },
    },

    provider: {
      id: PLUGIN_ID,
      /**
       * 无上游目录能力 = 空清单（不回 extra —— 那是凭据 raw，宿主会把键名当模型 id）。
       * 保留 { models: [] } 包装形态，宿主据此收窄出 0 个 id 并如实说「无目录能力」。
       */
      async models() {
        return { models: [] };
      },
    },
  };
}

export default { id: PLUGIN_ID, server };
