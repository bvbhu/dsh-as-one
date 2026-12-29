/**
 * 身份与模型头。
 *
 * 迁移自 as-one `core/connectors/astudio.ts`，重写为零依赖 ES module，
 * 不 import `@as-one/core`。风控头必须逐字固定；升级 AStudio 客户端后同步核对。
 */
export const ASTUDIO_MODEL_BASE = "https://astronstudio-api-volces-prod.xf-yun.com";
/** as-one 桥按 `config.npm` 选 responses 族并在此 base 后拼 /responses。 */
export const MODEL_GATEWAY_BASE = `${ASTUDIO_MODEL_BASE}/model-gateway/v1`;
export const ASTUDIO_RESPONSES_PATH = "/model-gateway/v1/responses";
/** 计费站/签到/模型路径常量（迁移自 core/connectors/astudio.ts）。 */
export const ASTUDIO_POINTS_BALANCE_PATH = "/points/balance";
export const ASTUDIO_MEMBERSHIP_PATH = "/membership/me";
export const ASTUDIO_POINTS_DETAILS_PATH = "/points/details";
export const ASTUDIO_POPUPS_PENDING_PATH = "/client-popups/pending";
export const ASTUDIO_POPUPS_COMPLETE_PATH = "/client-popups/complete";
export const ASTUDIO_MODELS_PATH = "/api/v1/model-manager/models";
export const ASTUDIO_BEARER_TOKEN_PATH = "/auth/bearer-token";

export const ASTUDIO_CLIENT_TYPE = "21";
export const ASTUDIO_STUDIO_VERSION = "3.7.3";
export const ASTUDIO_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "AStudio/3.7.3 Chrome/140.0.0.0 Safari/537.36";

/** AStudio 方言开关（由 as-one 桥在 responses 族处理，这里只作事实声明）。 */
export const ASTUDIO_QUIRKS = Object.freeze({
  systemField: "instructions",
  sendTools: true,
  imageShape: "string",
  effortShape: "reasoning_effort",
});

/**
 * 与 `core/connectors/astudio.ts` 逐字一致：Bearer + 风控头。
 * stream=false 时关掉流式标识。
 */
export function build_astudio_model_headers(token, stream) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    clientType: ASTUDIO_CLIENT_TYPE,
    studioVersion: ASTUDIO_STUDIO_VERSION,
    clientVersion: ASTUDIO_STUDIO_VERSION,
    "X-Client-Type": "8",
    "X-Requested-With": "XMLHttpRequest",
    "lang-code": "zh",
    "User-Agent": ASTUDIO_USER_AGENT,
    ...(stream ? { Accept: "text/event-stream" } : {}),
  };
}

/** 计费/签到站点基址与 Cookie 风控头（用量/签到模块复用）。 */
export const ASTUDIO_AGENT_BASE = "https://agent.xfyun.cn/xingchen-studio";

export function build_astudio_agent_headers(extra = {}) {
  return {
    "Content-Type": "application/json",
    clientType: ASTUDIO_CLIENT_TYPE,
    studioVersion: ASTUDIO_STUDIO_VERSION,
    clientVersion: ASTUDIO_STUDIO_VERSION,
    "X-Client-Type": "8",
    "X-Requested-With": "XMLHttpRequest",
    "lang-code": "zh",
    "User-Agent": ASTUDIO_USER_AGENT,
    ...extra,
  };
}

export function build_astudio_agent_cookies(cookies) {
  return [
    `ssoSessionId=${cookies.ssoSessionId}`,
    `account_id=${cookies.accountId}`,
    `token=${cookies.token}`,
  ].join("; ");
}

/** loader 用的身份头（不含 Authorization；SDK 自己加 Bearer）。 */
export function clientIdentityHeaders() {
  return {
    clientType: ASTUDIO_CLIENT_TYPE,
    studioVersion: ASTUDIO_STUDIO_VERSION,
    clientVersion: ASTUDIO_STUDIO_VERSION,
    "X-Client-Type": "8",
    "X-Requested-With": "XMLHttpRequest",
    "lang-code": "zh",
    "User-Agent": ASTUDIO_USER_AGENT,
  };
}
