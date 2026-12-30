/**
 * minimax 凭据的**自动续期**(2026-11-07 用户报「凭据可能已过期」后加)。
 *
 * ## 为什么需要
 *
 * minimax 的 access token 寿命很短(实测 `expires_in` 43200 秒 = 12 小时,
 * 首次登录时甚至是 3600 秒),而 `refresh_token` 长期有效。以前 401 直接抛错,
 * 用户必须手动点刷新 —— 面板上就显示成「签到查询失败 / 未采集」。
 *
 * ## 做法
 *
 * 网络层(`minimax-signin.ts` / `collector/quota.ts`)在 401/403 时调用
 * `onAuthExpired` 回调;本模块提供那个回调的实现:
 *   1. 读凭据的 `refresh_secret`;
 *   2. 调 `minimaxRefreshToken` 换新 token(上游会轮换 refresh_token);
 *   3. **写回库**(`vault.rotate`:secret + refreshSecret + expiresAt 秒);
 *   4. 返回带新 token 的账号供网络层重试。
 *
 * ## 并发(task-118,2026-12-30 修双路径竞态)
 *
 * 同一账号的刷新**不止一条入口**:
 *   - A(401 自动续期):`renewMinimaxAccount`(网络层回调);
 *   - B(面板手动/自动刷新):`panel/channels.ts` 的 `refreshOne`。
 * 旧实现两表各按 `provider/username` 与 `pid:index` 单飞,**互不相通** ——
 * A、B 并发时同一个一次性 refresh_token 被用两次,先成功的轮换掉它,输的
 * 拿到 `invalid_grant`;若输的是 A,它的 revoked 分支还会把账号永久标
 * `raw.signIn="expired"`(即便 B 已拿到有效新令牌)。
 * 现在两条路径都经 {@link refreshMinimaxShared}(**同一个** `provider/username`
 * 单飞表),锁覆盖「读凭据 → 打上游 → 写回」全过程:同一时刻同一账号最多一次
 * 上游 refresh,并发调用复用同一结果。
 */

import type { CredentialVault } from "@as-one/core/src/config/credentials.js";
import { CheckinError } from "@as-one/core/src/connectors/checkin.js";
import {
  minimaxAccountOf,
  minimaxRefreshToken,
  type MinimaxAccount,
} from "@as-one/core/src/connectors/minimax-signin.js";

/** 续期成功后把新 token 写回库。 */
export interface MinimaxRenewDeps {
  vault: CredentialVault;
  /** 该账号在库里的 provider(通常就是 "minimax")。 */
  provider: string;
  /** 该账号的 username(credential 表主键之一)。 */
  username: string;
}

/** 共享刷新所需的凭据视图(refreshOne 的 `cred` 与 `vault.get` 结果都满足)。 */
export interface MinimaxRefreshCred {
  secret: string;
  refreshSecret: string | null;
  raw: Record<string, unknown>;
}

/** 一次上游刷新换来的新凭据(expiresAtMs = epoch 毫秒,null = 上游没给到期)。 */
export interface MinimaxRefreshOutcome {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs: number | null;
}

/** 共享刷新的依赖(vault + 账号定位)。 */
export type MinimaxRefreshDeps = MinimaxRenewDeps;

/**
 * 单飞表:`provider/username` → 进行中的共享刷新 Promise。
 *
 * ⚠️ A(401 续期)与 B(面板刷新)**共用这一张表** —— 这是 task-118 的修复本体:
 * 两表分开时同一账号可并发打两次上游,输的一方拿到 `invalid_grant`,若输的是
 * A 还会把账号永久标死。
 */
const inflight = new Map<string, Promise<MinimaxRefreshOutcome>>();

/** 无 refresh token:调用方各自按口径处理(401 路径回 null),不算上游失败。 */
class MinimaxNoRefreshTokenError extends Error {}

/**
 * 共享刷新入口(2026-12-29 task-118):401 自动续期、面板手动/自动刷新、
 * 签到前刷新全部经这里 —— **同一个** `provider/username` 单飞锁,锁覆盖
 * 读凭据 → 打上游 → 写回全过程;并发调用复用同一 Promise(同一结果)。
 *
 * @param cred 凭据视图(refreshOne 传入库内行;上游调用以 vault.get 重读的为准)
 * @param allowExpired `raw.signIn="expired"` 的死号是否仍打上游:
 *   - `false`(401 自动续期,默认):死号**不再打上游**,直接抛「已标记失效、
 *     不再尝试续期」(task-9 语义);
 *   - `true`(面板手动 refresh_run):用户显式要求刷新,允许再试一次 ——
 *     成功即按 {@link refreshMinimaxShared} 内的写回清掉死号标记复活账号。
 *     自动 tick 遇死号在 `autoRefreshTick` 层就跳过(零上游调用),不会走到这里。
 */
export async function refreshMinimaxShared(
  cred: MinimaxRefreshCred,
  deps: MinimaxRefreshDeps,
  opts: { allowExpired?: boolean } = {},
): Promise<MinimaxRefreshOutcome> {
  const key = `${deps.provider}/${deps.username}`;
  const running = inflight.get(key);
  if (running !== undefined) return running;

  const run = (async (): Promise<MinimaxRefreshOutcome> => {
    const stored = await deps.vault.get(deps.provider, deps.username).catch(() => null);
    const refreshToken = String(stored?.refreshSecret ?? cred.refreshSecret ?? "").trim();
    if (!refreshToken) throw new MinimaxNoRefreshTokenError("无 refresh token");
    // task-9(2026-12-18):已确证作废的凭据(raw.signIn="expired",revoked 分支落的
    // 标记)**不再打上游** —— 模型路径 fetchOf 的在途请求也会调本函数,不能因为
    // 「调度/额度已跳过」就让在途请求继续用死 refresh token 撞上游。手动刷新
    // (allowExpired=true)是唯一例外:用户显式要求,成功后清标记复活。
    if (!opts.allowExpired && stored?.raw?.signIn === "expired") {
      throw new Error(
        "minimax 自动续期已跳过:该账号凭据已标记失效(raw.signIn=expired),不再尝试续期;" +
          "如需恢复请重新授权:node scripts/minimax-device-login.mjs",
      );
    }

    let res;
    try {
      res = await minimaxRefreshToken({
        refreshToken,
        region: String(stored?.raw?.["region"] ?? cred.raw?.["region"] ?? "") === "global"
          ? "global"
          : "cn",
      });
    } catch (err) {
      // 2026-11-08:上游的 `invalid_grant / this refresh token can no longer be used`
      // 是**确定答案**(refresh_token 已作废,常见于被诊断脚本消耗过或在别处重新登录),
      // 重试无意义。以前这里 return null,错误在两层 catch 里被吞成
      // 「已尝试自动续期,仍失败」—— 用户完全看不出要做的是重新授权。
      // 现在把上游原因 + 可操作指引抛给调用方,由它接进最终文案。
      const detail = err instanceof Error ? err.message : String(err);
      const revoked = /invalid_grant|no longer be used|invalid.?refresh|expired/i.test(detail);
      if (revoked) {
        // task-9(2026-12-18):确证死号 ⇒ 把结论写进凭据 raw(`raw.signIn =
        // "expired"`),调度(src/repo.ts)与额度探测(panel/channels-sync.ts)
        // 读到该标记后**跳过该行** —— 不只靠 15 分钟 endpoint_cooldown
        // 到期又拉出来撞一次 401 的反复死号循环。写库失败不挡报错(报错优先)。
        try {
          await deps.vault.rotate(deps.provider, deps.username, { rawPatch: { signIn: "expired" } });
        } catch {
          /* 写标记失败不影响本次如实报错；下次续期失败还会再试写 */
        }
      }
      throw new Error(
        `minimax 自动续期失败: ${detail} —— ` +
          (revoked
            ? "该账号的 refresh_token 已作废,需重新授权:node scripts/minimax-device-login.mjs"
            : "请检查网络后重试(若持续失败,同样需要重新授权)"),
      );
    }

    // 写回库:expiresAt 单位是**秒**(vault 契约)。
    // task-118(B):成功刷新必须清死号标记 —— `signIn:"kept"` 不是 `isExpiredCredentialRaw`
    // 的死号值(它只认 "expired"),调度/探测随即恢复该账号;不写这一笔的话,
    // 「标记过期 + 令牌已被成功刷新」并存,账号永不自愈。
    await deps.vault.rotate(deps.provider, deps.username, {
      secret: res.accessToken,
      refreshSecret: res.refreshToken ?? undefined,
      expiresAt:
        res.expiresInSec !== null && Number.isFinite(res.expiresInSec)
          ? Math.floor(Date.now() / 1000) + res.expiresInSec
          : undefined,
      rawPatch: { signIn: "kept" },
    });

    return {
      accessToken: res.accessToken,
      refreshToken: res.refreshToken ?? undefined,
      expiresAtMs:
        res.expiresInSec !== null && Number.isFinite(res.expiresInSec)
          ? Math.round(Date.now() + res.expiresInSec * 1000)
          : null,
    };
  })().finally(() => inflight.delete(key));

  inflight.set(key, run);
  return run;
}

/**
 * 用 refresh_token 续期并写回库(401 自动续期入口,委托共享刷新)。
 *
 * @returns 带新 token 的账号(可直接重试);`null` = 库里根本没有 refresh_token
 * @throws 上游拒绝续期 / 网络失败 / 写库失败时抛 {@link CheckinError},消息里带
 *         上游原因;网络层会把它接进最终 401 文案,不再静默吞掉(2026-11-08)。
 */
export async function renewMinimaxAccount(
  account: MinimaxAccount,
  deps: MinimaxRenewDeps,
): Promise<MinimaxAccount | null> {
  const stored = await deps.vault.get(deps.provider, deps.username).catch(() => null);
  if (!stored?.refreshSecret) return null; // 无 refresh_token:不重试,按原 401 报错
  try {
    // task-118(A):401 续期与面板刷新共用同一把 `provider/username` 锁 ——
    // 并发时复用同一结果,不再出现「两条路径各打一次上游、输的把账号标死」。
    const outcome = await refreshMinimaxShared(
      { secret: account.token, refreshSecret: stored.refreshSecret, raw: stored.raw ?? {} },
      deps,
      { allowExpired: false },
    );
    // 用新 token 重建账号:桌面凭据(kind=oauth)时 bearer 也要跟着换。
    return {
      ...account,
      token: outcome.accessToken,
      bearer: account.bearer ? outcome.accessToken : null,
    };
  } catch (err) {
    if (err instanceof MinimaxNoRefreshTokenError) return null;
    // 网络层按 CheckinError 接文案(自动续期未成功:…),消息原样保留。
    throw new CheckinError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * 从库里的凭据构造账号 + 绑定自动续期回调 —— 面板各处读 minimax 时用这个,
 * 免得每处都手写一遍 onAuthExpired。
 *
 * @returns `{ account, httpOptions }`,直接展开给网络层
 */
export async function minimaxAccountFor(
  vault: CredentialVault,
  provider: string,
  username: string,
): Promise<{
  account: MinimaxAccount;
  httpOptions: {
    onAuthExpired: (acct: MinimaxAccount) => Promise<MinimaxAccount | null>;
  };
} | null> {
  const stored = await vault.get(provider, username).catch(() => null);
  if (stored === null) return null;
  const token = await vault.secret(provider, username).catch(() => null);
  if (!token) return null;
  const raw = stored.raw ?? {};
  const account = minimaxAccountOf({
    token,
    region: raw["region"] == null ? null : String(raw["region"]),
    extra: raw,
  });
  return {
    account,
    httpOptions: {
      onAuthExpired: (acct) => renewMinimaxAccount(acct, { vault, provider, username }),
    },
  };
}

/** 测试/诊断用:清空单飞表。 */
export function resetMinimaxRenewInflight(): void {
  inflight.clear();
}
