/**
 * AStudio 积分余额探针。
 *
 * 迁移自 as-one `core/connectors/astudio-usage.ts` 的配额部分，改为零依赖 ES module：
 * 计费站 GET（风控头 + Cookie 三件套）→ 各积分池合计 → magpie usage windows。
 * 注入 fetchFn；测试用假 fetch，不发真实网络。
 */
import {
  ASTUDIO_AGENT_BASE,
  ASTUDIO_MEMBERSHIP_PATH,
  ASTUDIO_POINTS_BALANCE_PATH,
  build_astudio_agent_cookies,
  build_astudio_agent_headers,
} from "./auth.mjs";

export const ASTUDIO_USAGE_TIMEOUT_MS = 15_000;

/** 数字或数字串 → number；缺失/非数字 → null。 */
function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value));
  return Number.isFinite(n) ? n : null;
}

/** `YYYY-MM-DDTHH:mm:ss` / ISO → epoch 秒；解析不出 → null（不虚报到期）。 */
function expirySeconds(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  // 上游 time 串不带时区，按 Asia/Shanghai 解读。
  const ms = Date.parse(value.length === 19 ? `${value}+08:00` : value);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

function balanceData(balance) {
  const root = balance !== null && typeof balance === "object" ? balance : {};
  const d = root.data;
  return d !== null && typeof d === "object" ? d : root;
}

/** Cookie 三件套（cookie_token 是 adopt 之后真正落库的键）。 */
function cookieInput(extras) {
  const ssoSessionId = typeof extras.ssoSessionId === "string" ? extras.ssoSessionId : "";
  const accountId = typeof extras.accountId === "string" ? extras.accountId : "";
  const token =
    typeof extras.cookie_token === "string" && extras.cookie_token !== ""
      ? extras.cookie_token
      : typeof extras.token === "string"
        ? extras.token
        : "";
  return { ssoSessionId, accountId, token };
}

/** 计费站 GET（风控头 + Cookie；失败抛 Error）。 */
async function usageGet(pathWithQuery, opts) {
  const base = (opts.baseUrl || ASTUDIO_AGENT_BASE).replace(/\/+$/, "");
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? ASTUDIO_USAGE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await (opts.fetchFn ?? fetch)(`${base}${pathWithQuery}`, {
      method: "GET",
      headers: build_astudio_agent_headers({
        Cookie: build_astudio_agent_cookies(opts.cookies),
      }),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(
      controller.signal.aborted
        ? `AStudio ${pathWithQuery} 超时(${timeoutMs}ms)`
        : `AStudio ${pathWithQuery} 连接失败:${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await resp.text();
  if (resp.status >= 400) throw new Error(`AStudio ${pathWithQuery} HTTP ${resp.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`AStudio ${pathWithQuery} 响应不是 JSON: ${text.slice(0, 200)}`);
  }
}

/** 积分余额 + 会员状态 → 快照（纯函数，形状与 as-one core 一致）。 */
export function parse_astudio_points(balance, membership, credentialKey, fetched_at) {
  const d = balanceData(balance);
  const pools = [
    { name: "活动积分", field: "activityBalance", expiryField: "activityNextExpireTime", display: true },
    { name: "会员积分", field: "memberBalance", expiryField: "memberNextExpireTime", display: true },
    { name: "购买积分", field: "buyBalance", expiryField: "buyNextExpireTime", display: true },
    { name: "星火分池", field: "sparkTotalBalance", expiryField: "sparkNextExpireTime", display: false },
  ];
  const packs = [];
  let remaining = 0;
  let remainingKnown = false;
  let earliest = null;
  for (const pool of pools) {
    const remain = numberOrNull(d[pool.field]);
    if (remain !== null && pool.display) {
      remaining += remain;
      remainingKnown = true;
      if (remain > 0) {
        const end = expirySeconds(d[pool.expiryField]);
        if (end !== null && (earliest === null || end < earliest)) earliest = end;
      }
    }
    packs.push({
      name: pool.name,
      limit: null,
      used: pool.display ? (numberOrNull(d[pool.field === "activityBalance" ? "activityTotal" : ""]) ?? null) : null,
      remain: remain ?? 0,
      expires_at: expirySeconds(d[pool.expiryField]),
      counts_for_expiry: pool.display,
      extra: { kind: "points", field: pool.field },
    });
  }
  const memRaw = membership !== null && typeof membership === "object" ? membership : {};
  const memData =
    memRaw.data !== null && typeof memRaw.data === "object" ? memRaw.data : memRaw;
  const planName =
    typeof memData.planName === "string" && memData.planName.trim() !== ""
      ? memData.planName.trim()
      : typeof memData.plan_name === "string" && memData.plan_name.trim() !== ""
        ? memData.plan_name.trim()
        : "会员计划";
  packs.push({
    name: planName,
    limit: null,
    used: null,
    remain: null,
    expires_at: null,
    counts_for_expiry: false,
    extra: {
      kind: "membership",
      planCode: memData.planCode ?? memData.plan_code ?? null,
      active: memData.active === true,
    },
  });
  return {
    credentialKey,
    remaining: remainingKnown ? Math.round(remaining) : null,
    limit: null,
    expires_at: earliest,
    fetched_at,
    packs,
    error: null,
  };
}

/**
 * 额度探针：拉余额 + 会员状态。
 * `account` 的 extras 来自凭据 raw（快照摊在顶层，cookie_token/token 是会话 token）。
 */
export async function astudioProbeQuota(account, opts = {}) {
  const extras = account.extras ?? {};
  const cookies = cookieInput(extras);
  if (!cookies.ssoSessionId || !cookies.accountId || !cookies.token) {
    throw new Error("astudio 账号缺少 ssoSessionId/accountId/token，拉不了积分余额");
  }
  const [balance, membership] = await Promise.all([
    usageGet(ASTUDIO_POINTS_BALANCE_PATH, { ...opts, cookies }),
    usageGet(ASTUDIO_MEMBERSHIP_PATH, { ...opts, cookies }),
  ]);
  const id = account.username || account.uid || cookies.accountId;
  // credentialKey 必须与 as-one 其它渠道同形 `provider/username`；用冒号会让
  // 调度器/聚合按 `split("/")[0]` 推 provider 时读不到该行。
  const key = `astudio/${String(id ?? "")}`;
  return parse_astudio_points(balance, membership, key, Math.floor(Date.now() / 1000));
}

/** 快照 → magpie usage 窗口（与 as-one 内置插件 usageOf 一致）。 */
export function usageWindowOf(result) {
  const limit = result.limit;
  const remaining = result.remaining;
  const used =
    limit !== null && limit > 0 && remaining !== null
      ? Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)))
      : null;
  const resetsAt = result.expires_at;
  return {
    windows: [
      {
        name: "额度",
        used,
        amount: remaining ?? undefined,
        limit: limit ?? undefined,
        ...(typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0
          ? { resetsAt }
          : {}),
      },
    ],
    signIn: "kept",
  };
}
