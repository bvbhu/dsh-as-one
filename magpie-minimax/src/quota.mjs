/**
 * 额度探针 + 签到探针 —— 从 as-one 内置 minimax 插件搬运。
 *
 * 依赖全部来自本插件 src/auth.mjs，零 `@as-one/core`：
 *   - probe_minimax_quota ← core/collector/quota.ts
 *   - usageOf / checkinOf ← src/plugin-builtin-minimax.ts
 */

import {
  QuotaError,
  MINIMAX_QUOTA_TIMEOUT_MS,
  minimaxAccountOf,
  minimaxCredit,
  minimaxCreditGrants,
  earliestGrantExpiry,
  minimaxSigninStatus,
  minimaxSigninClaim,
  panelClaimedToday,
  panelTodayPoints,
} from "./auth.mjs";

/** probe 快照的 `expires_at` → usage 窗口的 `resetsAt`（epoch 秒）。 */
export function resetsAtOf(snapshot) {
  const at = snapshot?.expires_at;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined;
}

/**
 * 把宿主续期通道（options.renewCredential）转成签名网络层的 onAuthExpired 回调。
 *
 * ⚠️ 只认 401/403 是 core 的判定，插件这层不猜「探测失败 = token 过期」——
 * 网络抖动不会触发续期，避免浪费 refresh / 触发限流。
 */
function renewHookOf(ctx) {
  const renew = ctx?.renewCredential;
  if (renew === undefined || !ctx || ctx.username === "") return undefined;
  return async (account) => {
    const out = await renew(ctx.username);
    if (out === null) return null;
    // bearer 跟随 kind=oauth 的 token 一起换（桌面凭据），否则下次请求仍用旧 token。
    return { ...account, token: out.access, bearer: account.bearer ? out.access : null };
  };
}

/**
 * 凭据快照 → minimax 账号。
 *
 * ⚠️ 快照形状是 magpie 的 auth 对象：`{ type, key, access, cookie, username, ...raw }`
 * —— raw 的字段直接摊在快照顶层（accountSnapshotOf 把 row.raw 展开在最外层），
 * 所以 `raw` 这个键通常**不存在** —— 真数据就在快照本身。
 */
function accountOfSnapshot(snapshot) {
  const flat = snapshot ?? {};
  const token =
    typeof flat["access"] === "string" && flat["access"] !== ""
      ? flat["access"]
      : typeof flat["key"] === "string" && flat["key"] !== ""
        ? flat["key"]
        : typeof flat["cookie"] === "string" && flat["cookie"] !== ""
          ? flat["cookie"]
          : typeof flat["secret"] === "string"
            ? flat["secret"]
            : "";
  const region = typeof flat["region"] === "string" ? flat["region"] : "cn";
  return { account: minimaxAccountOf({ token, region, extra: flat }), raw: flat };
}

/**
 * minimax 单账号额度探针。
 *
 * - `remaining` = op_credit_summary.total_remaining_amount（余额真源）；
 * - `expires_at` = 仍有余额的发放里最早的 expires_at；
 * - 发放明细读失败不影响余额展示，只把 expires_at 留 null（未知，不虚报）；
 * - `opGroupId` = membership 应答的 op_group_id（上游账号级身份）。
 */
export async function probe_minimax_quota(account, opts = {}) {
  const raw = account.extras ?? {};
  // ⚠️ 凭据构造**必须走 minimaxAccountOf**（kind=oauth → bearer=token 是唯一真源）。
  const cred = minimaxAccountOf({
    token: account.token,
    region: (account.region ?? "").toString().trim().toLowerCase() || "cn",
    extra: raw,
  });
  if (!cred.uuid || !cred.deviceId) {
    throw new QuotaError("minimax 账号缺少 uuid / device_id,无法构造签名请求");
  }
  if (opts.baseUrl) cred.baseUrl = opts.baseUrl;
  const fetchedAt = Math.floor(Date.now() / 1000);
  const httpOpts = {
    fetchFn: opts.fetchFn,
    timeoutMs: opts.timeoutMs ?? MINIMAX_QUOTA_TIMEOUT_MS,
    onAuthExpired: opts.onAuthExpired,
  };

  const credit = await minimaxCredit(cred, httpOpts);

  let packs = [];
  let expiresAt = null;
  let grantError = null;
  if (opts.withGrants !== false) {
    try {
      const grants = await minimaxCreditGrants(cred, httpOpts);
      expiresAt = earliestGrantExpiry(grants);
      packs = grants.map((g, i) => ({
        name: `grant#${i + 1}`,
        limit: g.granted,
        used: Math.max(0, g.granted - g.remaining),
        remain: g.remaining,
        expires_at: g.expiresAt > 0 ? g.expiresAt : null,
        counts_for_expiry: g.remaining > 0 && g.expiresAt > 0,
        extra: { granted_at: g.grantedAt },
      }));
    } catch (err) {
      // 明细失败降级：余额照常展示，只是不知道到期时间。
      grantError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    credentialKey: account.credentialKey,
    remaining: credit.total,
    // minimax 没有「总额」概念（充值 / 活动发放），同 workbuddy 口径给 null。
    limit: null,
    expires_at: expiresAt,
    fetched_at: fetchedAt,
    packs,
    error: grantError,
    ...(credit.opGroupId !== undefined ? { opGroupId: credit.opGroupId } : {}),
  };
}

/**
 * 面板「额度」：minimax 计费接口 → 窗口。
 *
 * ⚠️ **必须带 resetsAt**：不带 → 面板额度快照 expires_at 恒 null →
 * 「到期时间是必读项」判负 → 渠道页报「0/N 个账号成功」、due-first 排序键全并列。
 * 口径：probe 快照的 expires_at 是唯一来源（earliestGrantExpiry 已算好）。
 */
export async function usageOf(getAuth, hostFetch, ctx) {
  const snapshot = await getAuth();
  const { account, raw } = accountOfSnapshot(snapshot);
  const username = typeof snapshot["username"] === "string" ? snapshot["username"] : "";
  const renew = renewHookOf(ctx);
  const result = await probe_minimax_quota(
    {
      credentialKey: `minimax/${username}`,
      provider: "minimax",
      username,
      token: account.token,
      region: account.region,
      extras: raw,
    },
    {
      fetchFn: hostFetch,
      ...(renew ? { onAuthExpired: renew } : {}),
    },
  );
  const resetsAt = resetsAtOf(result);
  return {
    windows: [
      {
        name: "额度",
        // minimax 没有「总额」概念，used 百分比算不出来，只摆余额。
        used: null,
        amount: result.remaining ?? undefined,
        limit: result.limit ?? undefined,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      },
    ],
    signIn: "kept",
    // 上游账号身份：probe 每轮打 membership 带回 op_group_id，宿主据此回填 raw。
    ...(result.opGroupId ? { opGroupId: result.opGroupId } : {}),
  };
}

/**
 * 面板「签到」：查 7 天签到面板 → 今日状态。
 *
 * ⚠️ 插件协议把「查状态 / 领取」压成同一个钩子（宿主不传 claim 标志），
 * 所以这里自己判：已签 → done；没签 → 领一次（claim 幂等，已领时上游回
 * claim_result=2，不报错）。
 */
export async function checkinOf(getAuth, hostFetch, ctx) {
  const snapshot = await getAuth();
  const { account } = accountOfSnapshot(snapshot);
  const renew = renewHookOf(ctx);
  const opts = {
    fetchFn: hostFetch,
    ...(renew ? { onAuthExpired: renew } : {}),
  };
  const panel = await minimaxSigninStatus(account, opts);
  if (panelClaimedToday(panel)) {
    return {
      outcome: "done",
      credit: panelTodayPoints(panel),
      message: "今日已签到",
    };
  }
  const claim = await minimaxSigninClaim(account, opts);
  return {
    outcome: "claimed",
    credit: claim.points,
    message: "已签到",
  };
}
