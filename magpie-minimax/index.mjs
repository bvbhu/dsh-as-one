/**
 * MiniMax 独立 magpie 插件入口 —— 从 as-one 内置 minimax 插件迁移。
 *
 * minimax 的 LLM 端点 `POST {base}/mavis/api/v1/llm/v1/messages` 是 **Anthropic Messages**
 * 形态。config 声明 `npm: "@ai-sdk/anthropic"`，让宿主桥执行 OpenAI ↔ Anthropic
 * Messages 转换；loader 的 fetch 负责把传入 URL 改写到该端点、并带上请求头。
 *
 * ⚠️ 与签到接口的区别：LLM 端点**不签名、不带设备查询串**
 * （x-signature / yy / device_platform 只属于 /minimax-cloud/api/v1/*）。
 * access token 是不透明令牌（mmoat_…），约 12 小时过期。
 *
 * 硬约束（resolveHooks 契约）：
 * - 只导出 default `{ id, server }`，**不能**顶层具名 `server`（否则被当 page 插件跳过）。
 * - 零 `@as-one/core` 依赖：签名/登录/额度代码全在本目录 src/ 下。
 */

import { pluginBaseUrlOf } from "./src/auth.mjs";
import { deviceLoginMethod } from "./src/login.mjs";
import { usageOf, checkinOf } from "./src/quota.mjs";

const PLUGIN_ID = "minimax";
const LLM_PATH = "/mavis/api/v1/llm/v1/messages";

/** 宿主给的账号快照 → access token（secret / access / key / cookie 任一）。 */
function accessOf(snapshot) {
  const a = snapshot?.["access"];
  if (typeof a === "string" && a.trim() !== "") return a.trim();
  const k = snapshot?.["key"];
  if (typeof k === "string" && k.trim() !== "") return k.trim();
  const c = snapshot?.["cookie"];
  if (typeof c === "string" && c.trim() !== "") return c.trim();
  const s = snapshot?.["secret"];
  if (typeof s === "string" && s.trim() !== "") return s.trim();
  return "";
}

/** 凭据 raw（快照里 raw 展开在最顶层；显式 raw 对象优先）。 */
function extraOf(snapshot) {
  const raw = snapshot?.["raw"];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  return snapshot ?? {};
}

/** 头去重：同名字段大小写不同只留一份（调用方那份让位给插件自己的）。 */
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

/** 续期通道：`options.renewCredential(username)` → 401/403 时换新 token 重试。 */
function renewOf(options) {
  const renew = options?.["renewCredential"];
  return typeof renew === "function" ? renew : undefined;
}

/** 读设置通道：`options.settingOf(key)` —— 凭据没写 region 时兜底。 */
function settingOf(options) {
  const setting = options?.["settingOf"];
  return typeof setting === "function" ? setting : undefined;
}

function server(input, options = {}) {
  void input;
  const hostFetch =
    typeof options["fetch"] === "function"
      ? options["fetch"]
      : globalThis.fetch.bind(globalThis);
  const renewCredential = renewOf(options);
  const getSetting = settingOf(options);

  /** usage/checkin 钩子共用的账号上下文（含续期通道）。 */
  const hookContextOf = async (getAuth) => {
    const snapshot = await getAuth();
    const extra = extraOf(snapshot);
    const username = typeof snapshot["username"] === "string" ? snapshot["username"] : "";
    return {
      baseURL: pluginBaseUrlOf(extra, getSetting),
      access: accessOf(snapshot),
      extra,
      username,
      ...(renewCredential ? { renewCredential } : {}),
    };
  };

  return {
    config(cfg) {
      const providers =
        cfg["provider"] && typeof cfg["provider"] === "object" ? cfg["provider"] : {};
      cfg["provider"] = providers;
      // 按任务规范固定写入 provider id / npm / api（宿主据此选网关方言）。
      providers[PLUGIN_ID] = {
        name: "MiniMax",
        // 原内置 spec.family = "anthropic"：桥据此执行 OpenAI ↔ Anthropic Messages 转换。
        npm: "@ai-sdk/anthropic",
        // makeBuiltinPlugin 对 api 写入 spec.baseUrlOf({})，国内版默认 base。
        api: "https://agent.minimaxi.com",
      };
    },

    auth: {
      methods: [deviceLoginMethod(hostFetch)],

      /** 网关取凭据快照 → 造 fetch（改写 URL + 头；body/响应由桥处理）。 */
      async loader(getAuth) {
        const snapshot = await getAuth();
        const access = accessOf(snapshot);
        if (access === "") {
          throw new Error(`[${PLUGIN_ID}-plugin] 账号快照里没有 access token`);
        }
        const extra = extraOf(snapshot);
        const baseURL = pluginBaseUrlOf(extra, getSetting);
        const headers = dedupeHeaders({
          Authorization: `Bearer ${access}`,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        });

        /** 当前 token：续期成功后更新，后续请求用新 token。 */
        let currentAccess = access;

        /** 带**当前** token 发一次（闭包头是 loader 时的旧 token）。 */
        const send = (input, init) => {
          const url = `${baseURL.replace(/\/+$/, "")}${LLM_PATH}`;
          if (init === undefined) return hostFetch(url, { method: "POST", headers });
          const outHeaders = dedupeHeaders({
            ...headers,
            Authorization: `Bearer ${currentAccess}`,
          });
          return hostFetch(url, {
            method: "POST",
            ...init,
            headers: outHeaders,
          });
        };

        const pluginFetch = async (input, init) => {
          const response = await send(input, init);
          if (response.status !== 401 && response.status !== 403) return response;
          if (renewCredential === undefined) return response;
          const username = typeof snapshot["username"] === "string" ? snapshot["username"] : "";
          if (username === "") return response;
          let renewed = null;
          try {
            renewed = await renewCredential(username);
          } catch (err) {
            // 只透传宿主错误文本（宿主续期闭包已带「minimax 自动续期失败:」前缀，
            // 再包一层会变双前缀）。
            return new Response(
              JSON.stringify({
                type: "error",
                error: {
                  type: "authentication_error",
                  message: err instanceof Error ? err.message : String(err),
                },
              }),
              { status: response.status, headers: { "content-type": "application/json" } },
            );
          }
          if (renewed === null) return response;
          // 非字符串 body（流 / FormData）：不冒险重放，直接交回原 401。
          if (typeof init?.body !== "string" && init?.body !== undefined) return response;
          currentAccess = renewed.access;
          return send(input, init);
        };

        return { baseURL, headers, fetch: pluginFetch };
      },

      /** 面板额度。 */
      async usage(getAuth) {
        return usageOf(getAuth, hostFetch, await hookContextOf(getAuth));
      },

      /** 面板签到。 */
      async checkin(getAuth) {
        return checkinOf(getAuth, hostFetch, await hookContextOf(getAuth));
      },
    },

    provider: {
      id: PLUGIN_ID,
      /** 面板模型目录：无上游目录能力 = 空清单（不返回 extra，宿主会把它当模型 id）。 */
      async models() {
        return { models: [] };
      },
    },

    /** magpie 请求头链第四层（字面键名）；桥异常会吞掉，不影响请求。 */
    "chat.headers"(_input) {
      return {};
    },
  };
}

/** 唯一导出：default `{ id, server }`（resolveHooks 路径 ②）。 */
export default { id: PLUGIN_ID, server };
