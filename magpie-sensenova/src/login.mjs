/**
 * SenseNova 登录/续期 + 面板额度探针。
 *
 * ⚠️ 迁移变更（2026-12-20）：原插件读 `SENSENOVA_LOGIN_STATE.frozen`（C 类宿主状态），
 * 独立插件拿不到那个模块，改由宿主经 `options.sensenovaLoginFrozen` 注入。缺省 = true（冻结，只有宿主显式注入 false 才解冻）
 * （不冻结）——与原常量的「临时运营开关」语义一致；宿主真源说了算。
 *
 * 职责：
 * - JWT 过期 → 冻结时不发任何登录/续期请求；解冻时先 refresh_token 续期，再回落密码重登；
 * - 密码登录失败 5 分钟退避（风控看频率，不加重）；
 * - pool-usage 用控制台 JWT 读，5h/7d 取较小窗口 + 它自己的重置时刻；
 * - 本轮换到新 JWT/refresh_token 时回 signIn:"renewed" + renewed 载荷，供宿主落库。
 */

import { SensenovaAuthFlow } from "./auth.mjs";
import {
  parse_pool_usage,
  display_window_of,
  jwt_expiry_epoch_s,
  resetsAtOf,
} from "./quota.mjs";

/**
 * 密码登录失败的退避闸门（账号 → 上次失败时刻，毫秒）—— 插件路径专用。
 * 进程内存，重启即清（重启后至多再打一次，风控窗口按分钟计，影响可忽略）。
 */
const SN_LOGIN_FAIL_BACKOFF_MS = 5 * 60_000;
const snLoginFailAt = new Map();

/**
 * 造一个 usage 钩子。
 *
 * @param {object} deps
 * @param {boolean} deps.frozen 冻结开关（宿主 `options.sensenovaLoginFrozen`）。
 * @param {typeof fetch} deps.hostFetch 宿主代理 fetch（所有出站请求走它）。
 */
export function makeUsageOf({ frozen, hostFetch }) {
  return async function usageOf(getAuth) {
    const snapshot = await getAuth();
    const raw = snapshot && typeof snapshot === "object" ? snapshot : {};
    const username = typeof snapshot?.username === "string" ? snapshot.username : "";
    const account = `sensenova/${username}`;

    const consoleJwt = typeof raw.console_jwt === "string" ? raw.console_jwt : "";
    const refreshToken =
      typeof raw.console_refresh_token === "string" ? raw.console_refresh_token : "";
    const password = typeof snapshot?.refresh === "string" ? snapshot.refresh : "";

    const flow = new SensenovaAuthFlow(hostFetch);
    // JWT 过期（约 3h）→ 解冻时才走 refresh_token 换新 / 密码重登；冻结期间
    // 这两条一条都不发（2026-12-20 lead 收窄：续期同样是「拿新 JWT」的登录尝试）。
    const exp = consoleJwt ? jwt_expiry_epoch_s(consoleJwt) : null;
    const expired = exp !== null && exp <= Math.floor(Date.now() / 1000) + 30;
    let lastLoginRejected = "";
    let backoffActive = false;
    let jwt = consoleJwt;
    /** 本轮真的换到的新控制台 JWT（回给宿主落库）。 */
    let renewedConsoleJwt = "";
    if (!jwt || expired) {
      if (frozen) {
        lastLoginRejected = "登录已冻结：上游风控中，暂不自动登录";
        backoffActive = true;
        // 换新没发生就空着：绝不用过期 JWT 冒充有效去打 pool-usage。
        jwt = "";
      } else {
        let renewed = "";
        if (refreshToken) {
          try {
            renewed = await flow.refreshConsoleJwt(account, refreshToken);
          } catch {
            renewed = "";
          }
        }
        if (!renewed && password) {
          const lastFailMs = snLoginFailAt.get(account);
          if (lastFailMs !== undefined && Date.now() - lastFailMs < SN_LOGIN_FAIL_BACKOFF_MS) {
            lastLoginRejected = "上次登录刚被拒（5 分钟退避内，不再自动重试）";
            backoffActive = true;
          } else {
            try {
              const fresh = await flow.login(account, username, password);
              renewed = typeof fresh === "string" ? fresh : "";
              if (renewed) snLoginFailAt.delete(account);
            } catch (err) {
              lastLoginRejected = err instanceof Error ? err.message : String(err);
              snLoginFailAt.set(account, Date.now());
            }
          }
        }
        jwt = renewed;
        if (jwt !== "") renewedConsoleJwt = jwt;
      }
    }
    if (!jwt) {
      // 如实报「读不到」：不伪造额度数字，也不给假到期时间。
      // 文案分层：冻结态优先于「没配密码」；解冻后区分「没存密码」与「被拒」。
      let error;
      if (frozen) {
        error = "登录已冻结：上游风控中，暂不自动登录（解冻后自动恢复）";
      } else if (!password) {
        error =
          "该账号未保存密码，无法自动重登：请在面板为该账号补存密码" +
          "（「登录并抓 key」或「只保存密码」入口）后重试";
      } else if (backoffActive) {
        error = `上游拒绝登录（疑似风控）：${lastLoginRejected}`;
      } else {
        error = `上游拒绝登录（疑似风控）：${lastLoginRejected} —— 请稍后重试或换网络`;
      }
      return { windows: [], error, signIn: "expired" };
    }

    const parsed = parse_pool_usage(await flow.fetch_pool_usage(account, jwt));
    // 渠道页只取通用池(default)的 5h/7d 较小窗口 + 它自己的重置时刻。
    // 只回一个窗口：桥的 quotaSnapshotOf 会把同单位 amount/limit 累加，两个都回
    // 会显示成两窗口之和（既不是较小值也不是任何真实窗口余额）。
    const general = parsed.pools.find((p) => p.pool_type === "default");
    const window = display_window_of({
      w5: general?.w5
        ? { remaining: general.w5.remaining, reset_at: general.w5.reset_at, limit: general.w5.limit }
        : null,
      w7: general?.w7
        ? { remaining: general.w7.remaining, reset_at: general.w7.reset_at, limit: general.w7.limit }
        : null,
    });
    const remaining = window?.remaining ?? null;
    const limit = window?.limit ?? null;
    const used =
      limit !== null && limit > 0 && remaining !== null
        ? Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)))
        : null;
    const resetsAt = resetsAtOf({ expires_at: window?.reset_at ?? null });
    // 本轮续期/重登若拿到新 refresh_token（上游轮换时会下发）一并回给宿主落库。
    const renewedRefreshToken = renewedConsoleJwt !== "" ? flow.refreshTokenFor(account) : "";
    return {
      windows: [
        {
          name: "额度",
          used,
          amount: remaining ?? undefined,
          limit: limit ?? undefined,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        },
      ],
      signIn: renewedConsoleJwt !== "" ? "renewed" : "kept",
      ...(renewedConsoleJwt !== ""
        ? {
            renewed: {
              consoleJwt: renewedConsoleJwt,
              ...(renewedRefreshToken !== "" ? { consoleRefreshToken: renewedRefreshToken } : {}),
            },
          }
        : {}),
    };
  };
}
