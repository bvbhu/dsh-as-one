/**
 * vault 实现的 magpie client 工厂（2026-12-26，trae 社区插件续期落库）。
 *
 * 为什么单独成文件：setup.ts 是装配层（几十项依赖），把「client.auth.set →
 * vault.rotate」这段接线埋在里面就没法单测。抽成只依赖 vault 的小工厂，
 * setup.ts 一行调用，测试用内存库直接验。
 *
 * 契约（magpie，host.js:2107-2144 + trae 社区包 vendor/index.mjs:5559-5585）：
 *   client.auth.get({ path: { id } }) → 该 provider 的 auth body（首行）；
 *   client.auth.set({ path: { id }, body }) → 按 body 的 uid/accountId 匹配行，
 *     把续期结果（access/refresh/expires/设备身份）写回 credential 行。
 *
 * ⚠️ 多账号匹配不能按 rows[0]：续期 A 写到 B 的行会串号，把 B 的
 * refresh token 覆盖成 A 的（上游作废）。uid 是账号级稳定键。
 */

import type { CredentialVault } from "@as-one/core/src/config/credentials.js";
import {
  authRowUsernameOf,
  magpieAuthBodyOf,
  magpieAuthUpdateOf,
  type CredentialRowLike,
  type MagpieClient,
} from "@as-one/core/src/plugin-protocol/magpie-client.js";

/**
 * 造一份 magpie 契约的 client：get/set 都落到 vault。
 *
 * provider 取调用的 `path.id`（magpie 语义：path.id 即 provider id）；
 * set 的账号匹配见 {@link authRowUsernameOf}，匹配不到按 magpie「set 即建」
 * 语义建行（仅当 body 带了 access；空行会堵调度，宁可不建）。
 */
export function createMagpieClientOf(
  vault: CredentialVault,
  options: {
    /**
     * 插件 `client.app.log` 的诊断出口（2027-01-01）。
     *
     * 为什么必须接：WorkBuddy 等社区插件把「续期成功/保存失败/refresh token 被
     * 上游作废」写在 `client.app.log` 里（`renewalSaid` 等），以前 client 不带
     * `app`，这些日志被静默丢弃 —— 账号失效后只剩结果，查不到是续期被拒、保存
     * 失败还是上游风控（用户 2027-01-01 报 WorkBuddy 重登 9 分钟后再次失效）。
     * 缺省写 console.error，装配层用文件追加（<dataDir>/logs/magpie.log）。
     */
    log?: (line: string) => void;
  } = {},
): () => MagpieClient {
  const log =
    options.log ??
    ((line: string) => {
      try {
        console.error(line);
      } catch {
        /* 日志出口失败不影响续期 */
      }
    });
  return () => ({
    // magpie 契约的可选 `app.log`：插件留痕的唯一出口（错误、续期、拒绝原因）。
    app: {
      log(call: unknown) {
        try {
          const body = (call as { body?: Record<string, unknown> } | null)?.body ?? {};
          const service = typeof body["service"] === "string" ? body["service"] : "";
          const level = typeof body["level"] === "string" ? body["level"] : "info";
          const message = typeof body["message"] === "string" ? body["message"] : "";
          if (message === "") return;
          // 压平换行 + 限长：插件日志不得带凭据（社区契约），这里再做一层防脏写。
          const flat = message.replace(/[\r\n]+/g, " ").slice(0, 800);
          log(`[magpie]${service ? `[${service}]` : ""}[${level}] ${flat}`);
        } catch {
          /* 日志失败不影响插件主流程 */
        }
      },
    },
    auth: {
      async get(call) {
        const provider = String(call?.path?.id ?? "").trim();
        if (provider === "") return null;
        const rows = await vault.list(provider).catch(() => []);
        const first = rows[0];
        if (first === undefined) return null;
        const row = await vault.get(provider, first.username).catch(() => null);
        return row ? magpieAuthBodyOf(row) : null;
      },
      async set(call) {
        const provider = String(call?.path?.id ?? "").trim();
        if (provider === "") return;
        const rows = (await vault.list(provider).catch(() => [])) as CredentialRowLike[];
        const update = magpieAuthUpdateOf(call?.body);
        let username = authRowUsernameOf(rows, call?.body);
        if (username === undefined) {
          const b = (call?.body ?? {}) as Record<string, unknown>;
          const guess =
            typeof b["accountId"] === "string" && b["accountId"] !== ""
              ? b["accountId"]
              : typeof b["uid"] === "string" && b["uid"] !== ""
                ? b["uid"]
                : undefined;
          username = guess ?? rows[0]?.username ?? provider;
          if (update.secret === undefined && rows.length === 0) return;
        }
        // ⚠️ 旧令牌晚到不得覆盖更新的登录/续期（2027-01-01）：
        // 一次续期若在途中遇上下一次登录，它手里还是旧的 access/refresh，回来
        // auth.set 会把更新的令牌覆盖成旧令牌（旧 refresh 已被上游花掉 ⇒ 下次
        // 续期即「refresh token revoked」）。按 JWT iat 只做**有据可查**的拒绝：
        // 两边都有可解析的 iat 且写入方更旧才跳过；非 JWT / 同 iat 一律照写。
        if (rows.length > 0 && update.secret !== undefined) {
          const existingRow = await vault.get(provider, username).catch(() => null);
          const existingIat = latestJwtIatMs(existingRow?.secret, existingRow?.refreshSecret);
          const incomingIat = latestJwtIatMs(update.secret, update.refreshSecret);
          if (existingIat !== null && incomingIat !== null && incomingIat < existingIat) {
            return;
          }
        }
        if (rows.length === 0) {
          await vault.put({
            provider,
            username,
            secret: update.secret ?? null,
            refreshSecret: update.refreshSecret ?? null,
            expiresAt: update.expiresAt ?? null,
            raw: update.rawPatch,
          });
          return;
        }
        // rotate 抛错（行在 list 与 rotate 之间被删）冒到插件的 saveRenewal
        // catch —— 社区包据此进 unsaved 重试，不应在此吞掉。
        await vault.rotate(provider, username, update);
      },
    },
  });
}

/** JWT 的 iat（毫秒）；非 JWT / 无 iat → null。只解 payload 读时间，不校验签名。 */
function jwtIatMs(token: unknown): number | null {
  if (typeof token !== "string") return null;
  const seg = token.split(".")[1];
  if (!seg) return null;
  try {
    const payload = JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as {
      iat?: unknown;
    };
    const iat = Number(payload?.iat);
    return Number.isFinite(iat) && iat > 0 ? iat * 1000 : null;
  } catch {
    return null;
  }
}

function latestJwtIatMs(a: unknown, b: unknown): number | null {
  const x = jwtIatMs(a);
  const y = jwtIatMs(b);
  if (x === null) return y;
  if (y === null) return x;
  return Math.max(x, y);
}
