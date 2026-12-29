/**
 * SenseNova 额度/限流纯函数 —— 从 as-one `core/connectors/sensenova-usage.ts` 内联。
 *
 * 为什么内联：本插件不能 import `@as-one/core`（A 类代码全搬、B 类小工具内联），
 * 这些是零依赖纯函数，原样搬过来保证口径逐字一致。
 */

/** 控制台积分池用量接口（控制台 JWT Bearer；约 3 小时过期的 access token）。 */
export const POOL_USAGE_URL = "https://platform.sensenova.cn/lite/console/v1/tokenplan/pool-usage";
/** 推理端点（chat 族，body 由桥原样透传，插件只改写 URL + Bearer）。 */
export const DEFAULT_BASE_URL = "https://token.sensenova.cn/v1";

// ---------------------------------------------------------------------------
// 429 归因
// ---------------------------------------------------------------------------

/** 账号级额度耗尽 —— 只认这个字符串（用户 2026-12-12 定案）。 */
export const ATTR_ENTITLEMENT = "entitlement_exhausted";
/** 账号级限流（code=8 / rpm exhausted）。 */
export const ATTR_RPM = "rpm_exhausted";
/** 池级限流（code=429003）。 */
export const ATTR_SHARED = "shared_or_transient";
/** 未知归因。 */
export const ATTR_UNKNOWN = "unknown";

const CODE_SHARED_RE = /429003|tpm\/rpm\s+limit/i;
const CODE_ENTITLEMENT_RE = /token\s+plan\s+entitlement\s+exhausted/i;
const CODE_RPM_RE = /code["\s:=]+8\b|rpm\s+exhausted/i;

/**
 * 429 报文 → 归因类别。
 *
 * 判定顺序不能调换：额度耗尽（最具体）→ 池级共享码 → 账号级限流（最宽）。
 * 1 与 3 同为 code=8 + quota_exceeded_error，只有 message 能区分，
 * 两者处置相反（轮换账号 vs 同号硬等）。
 */
export function classify_rate_limit(body) {
  const text = body || "";
  if (CODE_ENTITLEMENT_RE.test(text)) return ATTR_ENTITLEMENT;
  if (CODE_SHARED_RE.test(text)) return ATTR_SHARED;
  if (CODE_RPM_RE.test(text)) return ATTR_RPM;
  return ATTR_UNKNOWN;
}

/** 归一 sensenova 用户名：`sensenova-xxx` → `xxx`。 */
export function sensenova_username(name) {
  return String(name).replace(/^sensenova-/, "");
}

// ---------------------------------------------------------------------------
// pool-usage 解析
// ---------------------------------------------------------------------------

/** 数字或数字字符串 → number；空/非数字 → null。 */
export function numOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value));
  return Number.isFinite(n) ? n : null;
}

/** 任意数值 → epoch 秒；0 / 未知 → null；毫秒(>=1e11)折成秒。 */
export function toEpochSeconds(value) {
  const n = numOrNull(value);
  if (n === null || n === 0) return null;
  return n >= 1e11 ? Math.round(n / 1000) : n;
}

/** 单个窗口(5h / 7d)的用量；上游没给该窗口时整体为 null。 */
export function windowOf(raw) {
  if (!raw || typeof raw !== "object") return null;
  const w = raw;
  const limit = numOrNull(w.limit);
  const used = numOrNull(w.used ?? w.used_tokens);
  const givenRemain = numOrNull(w.remaining ?? w.remain);
  const remaining =
    givenRemain !== null
      ? givenRemain
      : limit !== null && used !== null
        ? Math.max(0, limit - used)
        : null;
  return { limit, used, remaining, reset_at: toEpochSeconds(w.reset_at) };
}

/**
 * 解析积分池报文（纯函数）。
 *
 * 总余量只取通用池(default)：专属池(dedicated)有模型白名单，并进来会让
 * 「可用余额」既不能随便花、也不等于任何单池余额（用户 2026-11-07 定案）。
 */
export function parse_pool_usage(data) {
  const root = data && typeof data === "object" ? data : {};
  const planRaw = root.plan && typeof root.plan === "object" ? root.plan : {};
  const poolsRaw = root.pools;
  const poolList = Array.isArray(poolsRaw)
    ? poolsRaw
    : poolsRaw && typeof poolsRaw === "object"
      ? Object.values(poolsRaw)
      : [];

  const pools = [];
  let grantKnown = false;
  let grantSum = 0;
  let weekLimit = 0;
  let weekRemaining = 0;
  let weekFound = false;

  for (const item of poolList) {
    if (!item || typeof item !== "object") continue;
    const pool = item;
    const typeRaw = typeof pool.pool_type === "string" ? pool.pool_type.trim() : "";
    const nameRaw =
      typeof pool.name === "string" && pool.name.trim() !== ""
        ? pool.name.trim()
        : typeRaw !== ""
          ? typeRaw
          : "(未命名)";
    const isDedicated = typeRaw === "dedicated";

    const grant = numOrNull(pool.grant_balance) === null ? null : Math.round(numOrNull(pool.grant_balance));
    if (grant !== null && !isDedicated) {
      grantKnown = true;
      grantSum += grant;
    }

    const w5 = windowOf(pool.window_5h);
    const w7 = windowOf(pool.window_7d);
    // 周窗口：7d 优先，5h 兜底，再退池级 week_* 字段；专属池不进总余量。
    const week = w7 ?? w5;
    if (!isDedicated) {
      if (week) {
        if (week.limit !== null) weekLimit += week.limit;
        if (week.remaining !== null) {
          weekRemaining += week.remaining;
          weekFound = true;
        }
      } else {
        const fallbackLimit = numOrNull(pool.week_limit);
        const fallbackRemain = numOrNull(pool.week_balance ?? pool.week_remaining);
        if (fallbackLimit !== null) weekLimit += fallbackLimit;
        if (fallbackRemain !== null) {
          weekRemaining += fallbackRemain;
          weekFound = true;
        }
      }
    }

    pools.push({
      pool_type: typeRaw !== "" ? typeRaw : nameRaw,
      pool_name: nameRaw,
      grant_balance: grant,
      grant_expiry: toEpochSeconds(pool.nearest_grant_expiry),
      grant_expiring_balance: numOrNull(pool.nearest_grant_expiring_balance),
      w5,
      w7,
    });
  }

  const grantTotal = grantKnown ? grantSum : null;
  const remaining =
    grantKnown || weekFound ? Math.round((grantTotal ?? 0) + weekRemaining) : null;
  const limit = weekLimit > 0 ? Math.round(weekLimit) : null;
  return {
    plan_name: typeof planRaw.name === "string" ? planRaw.name : null,
    plan_type: typeof planRaw.type === "string" ? planRaw.type : null,
    pools,
    grant_total: grantTotal,
    grant_known: grantKnown,
    remaining,
    limit,
  };
}

/** 控制台 JWT 的 exp(epoch 秒)；解析不出(坏段/坏 base64/无 exp) → null。 */
export function jwt_expiry_epoch_s(token) {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const exp = Number(payload.exp);
  return Number.isFinite(exp) && exp > 0 ? exp : null;
}

/**
 * 渠道页「额度」显示口径（用户 2026-12-14 定案）：
 * 5h/7d 两个窗口里**剩余较小**的那个「可用」+ 同一窗口自己的 reset_at。
 *
 * 两侧相等 → 取 5h（口径稳定，不随字段顺序漂移）；未知 remaining 不参与取小。
 * 必须只回一个窗口：桥的 quotaSnapshotOf 会把同单位的 amount/limit 累加，
 * 两个都回会显示成两窗口之和（既不是较小值也不是任何真实窗口余额）。
 */
export function display_window_of(input) {
  const w5 = input?.w5 ?? null;
  const w7 = input?.w7 ?? null;
  if (w5 === null && w7 === null) return null;
  if (w5 === null) return w7;
  if (w7 === null) return w5;
  const r5 = w5.remaining;
  const r7 = w7.remaining;
  if (r5 === null && r7 === null) return w5;
  if (r5 === null) return w7;
  if (r7 === null) return w5;
  return r5 <= r7 ? w5 : w7;
}

/** probe 快照的 expires_at → usage 窗口的 resetsAt（epoch 秒）；无 → undefined。 */
export function resetsAtOf(snapshot) {
  const at = snapshot?.expires_at;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined;
}
