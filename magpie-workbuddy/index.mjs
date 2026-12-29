/**
 * WorkBuddy 独立 magpie 插件 —— 从 as-one 内置插件迁移（`src/plugin-builtin-workbuddy.ts`）。
 *
 * 为什么手写 server、不用通用工厂：workbuddy 有出站前提示词整段重写的硬要求
 * （2026-11-15 用户定案，11128 内容指纹扫描），工厂 loader 原样透传 body，
 * 改写得在这里的 fetch 里做。
 *
 * 入口形状：`export default { id: "workbuddy", server }`；零 @as-one/core 依赖，
 * 身份头/区域/改写/登录/额度/签到全部内联到 src/*.mjs。
 */

import {
  REGION_BASES,
  buildChatHeaders,
  dedupeHeaders,
  normalizeRegion,
  rewriteHostIdentity,
} from "./src/auth.mjs";
import {
  startWorkbuddyLogin,
  pollWorkbuddyLogin,
  cancelWorkbuddyLogin,
  LOGIN_TIMEOUT_MS,
  LOGIN_POLL_INTERVAL_MS,
} from "./src/login.mjs";
import { usageOf } from "./src/quota.mjs";
import { wbCheckinStatus, wbCheckinClaim } from "./src/checkin.mjs";

const PLUGIN_ID = "workbuddy";
const CHAT_PATH = "/v2/chat/completions";

/** 宿主快照取 access：secret 同时塞在 key/access/cookie 三处，这里都认。 */
function accessOf(snapshot) {
  for (const key of ["access", "key", "cookie", "secret"]) {
    const value = snapshot?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** raw 摊在顶层（`raw` 键基本不存在），有 raw 时优先用 raw。 */
function extraOf(snapshot) {
  return snapshot?.raw && typeof snapshot.raw === "object" && !Array.isArray(snapshot.raw)
    ? snapshot.raw
    : snapshot ?? {};
}

/**
 * 双区：凭据 raw.region 优先，其次工厂 options.region/defaultRegion，
 * 缺省与内置插件同口径用 cn（normalize_region("cn") = cn；unknown → global）。
 */
function regionOf(raw, optionsRegion) {
  return normalizeRegion(String(raw?.region ?? optionsRegion ?? "cn"));
}

function server(_input, options = {}) {
  const hostFetch =
    typeof options.fetch === "function" ? options.fetch : globalThis.fetch.bind(globalThis);
  const optionRegion = options.region ?? options.defaultRegion;

  return {
    config(cfg) {
      const providers =
        cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
      cfg.provider = providers;
      providers[PLUGIN_ID] = {
        name: "WorkBuddy",
        npm: "@ai-sdk/openai-compatible",
        api: REGION_BASES.cn,
      };
    },

    auth: {
      methods: [
        {
          type: "oauth",
          label: "扫码 / 网页登录",
          keyless: true,
          async authorize() {
            const started = await startWorkbuddyLogin("cn", { fetchImpl: hostFetch });
            if ("error" in started) return { type: "failed", error: started.error };
            return {
              url: started.authUrl,
              instructions:
                "在打开的页面里确认登录（未登录就扫码或输入账号）。完成后窗口会自动关掉，回到这里即可看到账号。",
              method: "auto",
              opened: false,
              async callback() {
                // 宿主给的 callbackMs(600s) 与会话生死线同量级，自己再兜一层。
                const deadline = Date.now() + LOGIN_TIMEOUT_MS;
                for (;;) {
                  if (Date.now() > deadline) {
                    cancelWorkbuddyLogin(started.loginId);
                    return { type: "failed", error: "登录超时了，请重新发起" };
                  }
                  const polled = await pollWorkbuddyLogin(started.loginId, "cn", {
                    fetchImpl: hostFetch,
                  });
                  if (polled.done === true) {
                    if ("account" in polled) {
                      const a = polled.account;
                      return {
                        type: "success",
                        access: a.accessToken,
                        refresh: a.refreshToken,
                        expires: a.expiresAtMs > 0 ? Math.floor(a.expiresAtMs / 1000) : undefined,
                        uid: a.uid,
                        metadata: {
                          source: "workbuddy-qr-login",
                          region: "cn",
                          domain: a.domain,
                          ...(a.nickname ? { nickname: a.nickname } : {}),
                          ...(a.uin ? { uin: a.uin } : {}),
                          ...(a.enterpriseId ? { enterprise_id: a.enterpriseId } : {}),
                          ...(a.refreshExpiresAtMs
                            ? { refresh_expires_at_ms: a.refreshExpiresAtMs }
                            : {}),
                        },
                      };
                    }
                    return { type: "failed", error: polled.error };
                  }
                  await new Promise((resolve) => setTimeout(resolve, LOGIN_POLL_INTERVAL_MS));
                }
              },
            };
          },
        },
      ],

      async loader(getAuth) {
        const snapshot = await getAuth();
        const access = accessOf(snapshot);
        if (!access) throw new Error(`[${PLUGIN_ID}-plugin] 账号快照里没有 access token`);
        const raw = extraOf(snapshot);
        const region = regionOf(raw, optionRegion);
        const baseURL = REGION_BASES[region];
        const headers = dedupeHeaders({
          ...buildChatHeaders(
            access,
            region,
            String(raw.uid ?? ""),
            String(raw.domain ?? ""),
            String(raw.enterprise_id ?? ""),
            raw.identity,
          ),
          "Content-Type": "application/json",
        });
        const pluginFetch = async (_input, init = {}) => {
          // 出站前两件硬要求：system/assistant 身份句整段改写（11128 指纹扫描）；
          // chat 端点恒走 SSE（stream + stream_options.include_usage）。
          let bodyText = typeof init.body === "string" ? init.body : "{}";
          try {
            const body = JSON.parse(bodyText);
            if (Array.isArray(body.messages)) {
              const rewritten = rewriteHostIdentity(body.messages);
              if (Array.isArray(rewritten)) body.messages = rewritten;
            }
            body.stream = true;
            body.stream_options = { include_usage: true };
            bodyText = JSON.stringify(body);
          } catch {
            /* body 不是 JSON 就原样发（桥侧保证是 JSON） */
          }
          return hostFetch(`${baseURL.replace(/\/+$/, "")}${CHAT_PATH}`, {
            method: "POST",
            headers,
            body: bodyText,
            ...(init.signal ? { signal: init.signal } : {}),
          });
        };
        // 只回 {baseURL, fetch}：标准 magpie hooks 形状；headers 留在闭包里，
        // 不随 loader 返回值多塞字段（原内置插件亦如此）。
        return { baseURL, fetch: pluginFetch };
      },

      async usage(getAuth) {
        return usageOf(getAuth, hostFetch, {
          region: typeof optionRegion === "string" ? optionRegion : undefined,
        });
      },

      async checkin(getAuth) {
        const snapshot = await getAuth();
        const raw = extraOf(snapshot);
        const access = accessOf(snapshot);
        if (!access) throw new Error(`[${PLUGIN_ID}-plugin] 账号快照里没有 access token`);
        const account = {
          index: 0,
          username: typeof snapshot?.username === "string" ? snapshot.username : "",
          token: access,
          domain: typeof raw.domain === "string" ? raw.domain : null,
          uid: typeof raw.uid === "string" ? raw.uid : null,
          enterprise_id: typeof raw.enterprise_id === "string" ? raw.enterprise_id : null,
        };
        const opts = { fetchFn: hostFetch };
        const status = await wbCheckinStatus(account, opts);
        if (status.today_checked_in) {
          return {
            outcome: "done",
            credit: status.today_credit,
            streak: status.streak_days,
            message: "今日已签到",
          };
        }
        const claim = await wbCheckinClaim(account, opts);
        if (claim.already) {
          return {
            outcome: "done",
            credit: 0,
            streak: claim.streak_days,
            message: claim.message || "今日已签到",
          };
        }
        return {
          outcome: "claimed",
          credit: claim.credit,
          streak: claim.streak_days,
          message: claim.message || "已签到",
        };
      },
    },

    provider: {
      id: PLUGIN_ID,
      // 无上游目录能力 → 空清单（不回 extra，否则宿主把凭据 raw 的键名当模型 id）。
      async models() {
        return { models: [] };
      },
    },
  };
}

export default { id: PLUGIN_ID, server };
