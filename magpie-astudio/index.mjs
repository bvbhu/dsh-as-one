import {
  MODEL_GATEWAY_BASE,
  build_astudio_model_headers,
  clientIdentityHeaders,
} from "./src/auth.mjs";
import { astudioProbeQuota, usageWindowOf } from "./src/quota.mjs";
import { astudioCheckin } from "./src/checkin.mjs";

export const id = "astudio";

function stringOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sessionOf(snapshot) {
  const metadata = snapshot?.metadata && typeof snapshot.metadata === "object" ? snapshot.metadata : {};
  const nested = metadata.session && typeof metadata.session === "object" ? metadata.session : {};
  // as-one accountSnapshotOf 展开 raw 到顶层；标准 magpie 则把字段放 metadata.session。
  const merged = { ...snapshot, ...metadata, ...nested };
  return {
    username: stringOf(snapshot?.username) || stringOf(metadata.uid) || stringOf(snapshot?.accountId),
    ssoSessionId: stringOf(merged.ssoSessionId),
    accountId: stringOf(merged.accountId),
    token:
      stringOf(merged.cookie_token) ||
      stringOf(merged.token) ||
      stringOf(nested.cookie_token) ||
      stringOf(nested.token) ||
      stringOf(snapshot?.cookie),
    extras: merged,
  };
}

function modelKeyOf(snapshot) {
  return stringOf(snapshot?.key) || stringOf(snapshot?.access) || stringOf(snapshot?.apiKey) || stringOf(snapshot?.secret);
}

function proxyFetchOf(options) {
  return typeof options?.fetch === "function" ? options.fetch : globalThis.fetch.bind(globalThis);
}

/**
 * Standalone magpie server. `@ai-sdk/openai` is intentional: AStudio only accepts
 * OpenAI Responses requests, not Chat Completions.
 */
export function server(_input = {}, options = {}) {
  const fetchImpl = proxyFetchOf(options);

  const auth = {
    provider: id,
    methods: [
      {
        type: "api",
        label: "粘贴 modelBearerToken",
        prompts: [
          {
            type: "password",
            key: "modelBearerToken",
            message: "modelBearerToken（AStudio 模型凭据）",
            validate: (value) => (stringOf(value) ? undefined : "必填"),
          },
          { type: "text", key: "uid", message: "账号 uid（可选，用于显示）" },
          {
            type: "password",
            key: "sessionToken",
            message: "网页会话 token（用于积分余额与每日签到）",
          },
          { type: "text", key: "accountId", message: "账号 accountId（与 sessionToken 一起填）" },
          { type: "password", key: "ssoSessionId", message: "ssoSessionId（可选）" },
        ],
        async authorize(inputs = {}) {
          const key = stringOf(inputs.modelBearerToken);
          if (!key) return { type: "failed", error: "modelBearerToken 必填" };
          if (key.length > 4096) return { type: "failed", error: "凭据异常地长" };
          const uid = stringOf(inputs.uid);
          const sessionToken = stringOf(inputs.sessionToken);
          const accountId = stringOf(inputs.accountId);
          const ssoSessionId = stringOf(inputs.ssoSessionId);
          const session =
            sessionToken && accountId
              ? { token: sessionToken, accountId, ...(ssoSessionId ? { ssoSessionId } : {}) }
              : undefined;
          return {
            type: "success",
            key,
            accountId: accountId || uid || undefined,
            metadata: {
              uid: uid || undefined,
              method: "paste",
              ...(session ? { session } : {}),
              // 同时摊平字段，兼容 as-one accountSnapshotOf(raw) 口径。
              ...(sessionToken ? { cookie_token: sessionToken } : {}),
              ...(accountId ? { accountId } : {}),
              ...(ssoSessionId ? { ssoSessionId } : {}),
            },
          };
        },
      },
    ],

    async loader(getAuth) {
      const snapshot = await getAuth();
      const key = modelKeyOf(snapshot);
      if (!key) return {};
      const identity = clientIdentityHeaders();
      const signedFetch = (input, init = {}) => {
        const headers = new Headers(init.headers ?? undefined);
        for (const [name, value] of Object.entries(identity)) headers.set(name, value);
        // 保留 SDK 已生成的 Authorization/Accept；这里只补 AStudio 身份头。
        return fetchImpl(input, { ...init, headers });
      };
      return {
        baseURL: MODEL_GATEWAY_BASE,
        apiKey: key,
        headers: identity,
        fetch: signedFetch,
      };
    },

    async usage(getAuth) {
      const snapshot = await getAuth();
      const session = sessionOf(snapshot);
      if (!session.ssoSessionId || !session.accountId || !session.token) {
        return { signIn: "kept", windows: [], error: "该账号没有完整网页会话，无法读取 AStudio 积分" };
      }
      try {
        const result = await astudioProbeQuota(
          { username: session.username, extras: session.extras },
          { fetchFn: fetchImpl },
        );
        return usageWindowOf(result);
      } catch (error) {
        return { signIn: "kept", windows: [], error: error instanceof Error ? error.message : String(error) };
      }
    },

    async checkin(getAuth) {
      const snapshot = await getAuth();
      const session = sessionOf(snapshot);
      if (!session.ssoSessionId || !session.accountId || !session.token) {
        return { outcome: "ineligible", message: "该账号缺少 ssoSessionId/accountId/token，无法执行 AStudio 签到" };
      }
      try {
        const result = await astudioCheckin(
          {
            index: 0,
            username: session.username,
            ssoSessionId: session.ssoSessionId,
            accountId: session.accountId,
            token: session.token,
            extras: session.extras,
          },
          { fetchFn: fetchImpl, confirm: true },
        );
        if (result.already) return { outcome: "done", credit: result.credit, message: result.message };
        if (result.claimed) return { outcome: "claimed", credit: result.credit, message: result.message };
        return { outcome: "failed", message: result.message };
      } catch (error) {
        return { outcome: "failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
  };

  return {
    config(cfg = {}) {
      cfg.provider ??= {};
      // 保留宿主对同名 provider 的显式配置，但默认必须是 Responses 族。
      cfg.provider[id] ??= {
        name: "AStudio",
        npm: "@ai-sdk/openai",
        api: MODEL_GATEWAY_BASE,
      };
    },
    auth,
    provider: { id },
  };
}

export default { id, server };

const _internal = { sessionOf, modelKeyOf, usageWindowOf, build_astudio_model_headers };
