/**
 * WorkBuddy 身份头/区域/提示词改写 —— 从 as-one 内置插件迁移的 A 类纯逻辑。
 *
 * 零 @as-one/core 依赖：REGION_BASES / build_chat_headers / normalize_region /
 * detect_region_from_token / rewriteHostIdentity 全部在本文件内复刻。
 *
 * 历史决策保留：
 * - 区域 cn/global 双区，别名 intl → global，未知值回退 global（workbuddy.ts 实测）。
 * - `workbuddy.cn` 签发 token 的 iss 必须算 CN（2026-11-08 修）。
 * - 桌面端身份头 CN 5.8.3 / Global 5.9.4，CLI 2.168.2 可选（raw.identity="cli"）。
 * - 出站前 system/assistant 提示词整段重写（2026-11-15 用户定案），避免上游
 *   内容指纹扫描（HTTP 400 / code 11128）。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";

/** 区域 → 聊天 API 基址。 */
export const REGION_BASES = {
  cn: "https://copilot.tencent.com",
  global: "https://www.workbuddy.ai",
};

/** 区域 → 计费基址（与聊天主机不同）。 */
export const BILLING_BASES = {
  cn: "https://www.codebuddy.cn",
  global: "https://www.workbuddy.ai",
};

const REGION_ALIASES = {
  intl: "global",
  cn: "cn",
};

/** 区域归一：cn/global（intl 别名），未知值回退 global。 */
export function normalizeRegion(region) {
  const key = String(region ?? "").trim().toLowerCase();
  return REGION_ALIASES[key] ?? "global";
}

/** 从 JWT iss 推断区域：workbuddy.cn 必须算 CN。 */
export function detectRegionFromToken(token) {
  const iss = jwtClaim(token, "iss").toLowerCase();
  if (
    iss.includes("copilot.tencent.com") ||
    iss.includes("codebuddy.cn") ||
    iss.includes("workbuddy.cn")
  ) {
    return "cn";
  }
  return "global";
}

/** 出站身份形态：cli 才切，其余一律 desktop。 */
export function normalizeIdentity(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "cli" ? "cli" : "desktop";
}

const IDENTITY_VERSIONS = {
  cn: {
    ide: "5.8.3",
    ua: "WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0",
  },
  global: {
    ide: "5.9.4",
    ua: "WorkBuddy/5.9.4 workbuddy-ai/5.9.4 CLI/2.165.0",
  },
};

const CLI_IDENTITY = {
  ide: "2.168.2",
  ua: "CLI/2.168.2 CodeBuddy/2.168.2",
};

function jwtClaims(token) {
  try {
    const segment = String(token ?? "").split(".")[1];
    if (!segment) return {};
    // ⚠️ padding 必须按 `(4 - len % 4) % 4`，旧写法会静默判成 global（2026-11-08 修）。
    const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64url").toString("utf-8"));
  } catch {
    return {};
  }
}

export function jwtClaim(token, key) {
  const value = jwtClaims(token)[key];
  return value != null ? String(value) : "";
}

export function jwtClaimNumber(token, key) {
  const raw = jwtClaims(token)[key];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** uid + 加盐 md5 → 稳定的伪设备标识（仅计费/反馈路径）。 */
export function deriveId(uid, salt) {
  return createHash("md5")
    .update(`${salt}:${uid || "anonymous"}`)
    .digest("hex")
    .slice(0, 36);
}

/** 32 位无连字符 hex 请求/消息 id（UUIDv7 形态）。 */
export function newRequestIdHex(nowMs = Date.now()) {
  const ms = Math.trunc(nowMs) % 2 ** 48;
  return `${ms.toString(16).padStart(12, "0")}${randomBytes(10).toString("hex")}`;
}

/** 官方桌面端/CLI 身份标头。 */
export function buildIdentityHeaders(
  token,
  region,
  uid,
  domain,
  enterpriseId,
  conversationId,
  identity,
) {
  const realm = normalizeRegion(region);
  const kind = normalizeIdentity(identity);
  const effectiveDomain =
    domain ||
    (realm === "cn" ? "copilot.tencent.com" : "www.workbuddy.ai");
  const effectiveUid = uid || jwtClaim(token, "sub") || "anonymous";
  const conv = conversationId || randomUUID();
  const convRequestId = newRequestIdHex();
  const messageId = newRequestIdHex();

  if (kind === "cli") {
    const headers = {
      "Content-Type": "application/json",
      "X-Agent-Intent": "craft",
      "X-Agent-Purpose": "conversation",
      "X-Agent-Runtime": "other",
      "X-Agent-Type": "main",
      "X-IDE-Name": "CLI",
      "X-IDE-Type": "CLI",
      "X-IDE-Version": CLI_IDENTITY.ide,
      "X-Product": "SaaS",
      "X-Domain": effectiveDomain,
      "User-Agent": CLI_IDENTITY.ua,
      "X-User-Id": effectiveUid,
      Authorization: `Bearer ${token}`,
      "X-Conversation-ID": conv,
      "X-Conversation-Request-ID": convRequestId,
      "X-Root-Request-ID": convRequestId,
      "X-Conversation-Message-ID": messageId,
      "X-Request-ID": messageId,
    };
    if (enterpriseId) {
      headers["X-Enterprise-Id"] = enterpriseId;
      headers["X-Tenant-Id"] = enterpriseId;
    }
    return headers;
  }

  const cfg = IDENTITY_VERSIONS[realm];
  const headers = {
    "Content-Type": "application/json",
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "X-Agent-Type": "main",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Version": cfg.ide,
    "X-Private-Data": enterpriseId ? "true" : "false",
    "X-Product": "SaaS",
    "X-Domain": effectiveDomain,
    "User-Agent": cfg.ua,
    "X-User-Id": effectiveUid,
    Authorization: `Bearer ${token}`,
    "X-Conversation-ID": conv,
    "X-Conversation-Request-ID": convRequestId,
    "X-Root-Request-ID": convRequestId,
    "X-Conversation-Message-ID": messageId,
    "X-Request-ID": messageId,
  };
  if (enterpriseId) {
    headers["X-Enterprise-Id"] = enterpriseId;
    headers["X-Tenant-Id"] = enterpriseId;
  }
  return headers;
}

/** 聊天出站头：桌面端补浏览器包装；CLI 只留 Accept: application/json。 */
export function buildChatHeaders(
  token,
  region,
  uid,
  domain,
  enterpriseId,
  identity,
) {
  const realm = normalizeRegion(region);
  const origin = REGION_BASES[realm];
  const kind = normalizeIdentity(identity);
  const base = buildIdentityHeaders(
    token,
    realm,
    uid,
    domain,
    enterpriseId,
    undefined,
    kind,
  );
  if (kind === "cli") return { ...base, Accept: "application/json" };
  return {
    ...base,
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    Origin: origin,
    Referer: `${origin}/`,
    "X-CodeBuddy-Request": "1",
    "Accept-Language": realm === "cn" ? "zh-CN" : "en-US",
  };
}

/** 同名字段大小写去重（防 content-type 并存合并）。 */
export function dedupeHeaders(headers) {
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

/* ------------------------------------------------------------------ *
 * 出站提示词改写：system/assistant 文本整段重写（2026-11-15 用户定案）
 * ------------------------------------------------------------------ */

const NEUTRAL_HEAD = "You are a helpful assistant.";

const HOST_IDENTITY_REWRITES = [
  // ACP 记账标记（宿主注入，不是散文）：整条剥掉。
  [/<acp\b[^>]*>[\s\S]*?<\/acp>/giu, ""],
  [/<acp\b[^>]*\/>/giu, ""],
  // Web GUI 自述（先于通用品牌替换，避免 "the the" 病句）。
  [
    /\byou\s+are\s+interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness(?:\s+web\s+gui)?\b/giu,
    "You are interacting with the user through the web interface",
  ],
  // agent 身份从句（含模型插值形态）。
  [/\byou\s+are\s+(?:an?\s+)?[\w-]*\s*agent\s+powered\s+by\s+[^.\n]{1,160}/giu, NEUTRAL_HEAD],
  [
    /\byou\s+are\s+(?:an?\s+|the\s+)?(?:[\w.-]+\s+){0,3}?(?:agent|assistant|model|ai|llm)?[\s,]{0,2}(?:built\s+on|built\s+by|created\s+by|developed\s+by|made\s+by|trained\s+by)[^.\n]{0,160}/giu,
    NEUTRAL_HEAD,
  ],
  // Claude Code 身份句（2026-11-26 补）。
  [
    /\byou\s+are\s+claude\s+code,\s*anthropic'?s\s+official\s+cli\s+for\s+claude(?:,\s*running\s+within\s+the\s+claude\s+agent\s+sdk)?\.?/giu,
    NEUTRAL_HEAD,
  ],
  // @ 文件引用说明段（整段连续才是指纹，只在 A 句补 that，语义不变）。
  [
    /(tokens\s+prefixed\s+with\s+@\s+are\s+paths\s+)(?!that\s)(the\s+user\s+explicitly\s+referenced\.)/giu,
    "$1that $2",
  ],
  // 品牌短语兜底（先吃 the，避免 "the the"）。
  [/\bthe\s+deepseek\s+harness\b/giu, "the deployment assistant"],
  [/\bdeepseek\s+harness\b/giu, "the deployment assistant"],
];

/** 单条文本重写（幂等）。 */
export function rewriteHostIdentityText(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const [pattern, replacement] of HOST_IDENTITY_REWRITES) {
    out = out.replace(pattern, replacement);
  }
  if (out === text) return text;
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function isTextPart(part) {
  return (
    part !== null &&
    typeof part === "object" &&
    !Array.isArray(part) &&
    typeof part.text === "string"
  );
}

function isScannedRole(role) {
  return role === "system" || role === "developer" || role === "assistant";
}

/** 对 system/assistant 消息的每个 text part 重写；user/tool 不扫。 */
export function rewriteHostIdentity(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) return m;
    if (!isScannedRole(m.role)) return m;
    if (typeof m.content === "string") {
      const next = rewriteHostIdentityText(m.content);
      if (next === m.content) return m;
      changed = true;
      return { ...m, content: next };
    }
    if (Array.isArray(m.content)) {
      let any = false;
      const parts = m.content.map((part) => {
        if (!isTextPart(part)) return part;
        const next = rewriteHostIdentityText(part.text);
        if (next === part.text) return part;
        any = true;
        return { ...part, text: next };
      });
      if (!any) return m;
      changed = true;
      return { ...m, content: parts };
    }
    return m;
  });
  return changed ? out : messages;
}
