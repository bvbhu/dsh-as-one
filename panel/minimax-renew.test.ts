/**
 * minimax 凭据自动续期的单测(2026-11-07)。
 *
 * 覆盖三件容易出错的事:
 *   1. **并发单飞** —— 同一账号被签到总览 / 渠道卡头 / 额度探针同时读时,
 *      只能打一次 refresh(上游会轮换 refresh_token,用两次可能被判重放);
 *   2. **无 refresh_token 时不重试** —— 返回 null,让调用方按原 401 报错,
 *      不能假装续期成功;
 *   3. **写回库的形状** —— secret 换新、refreshSecret 换新(上游轮换)、
 *      expiresAt 是**秒**而不是毫秒。
 */

import { describe, expect, it, vi } from "vitest";
import type { CredentialVault } from "@as-one/core/src/config/credentials.js";
import { isExpiredCredentialRaw } from "@as-one/core/src/config/credentials.js";
import type { MinimaxAccount } from "@as-one/core/src/connectors/minimax-signin.js";

const refreshMock = vi.hoisted(() => vi.fn());

vi.mock("@as-one/core/src/connectors/minimax-signin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@as-one/core/src/connectors/minimax-signin.js")>();
  return {
    ...actual,
    minimaxRefreshToken: refreshMock,
  };
});

const {
  renewMinimaxAccount,
  refreshMinimaxShared,
  minimaxAccountFor,
  resetMinimaxRenewInflight,
} = await import("./minimax-renew.js");

/**
 * 轮换时可能带上的载荷字段。
 * 显式声明是为了让 `rotate.mock.calls[0][2]` 有下标可推断 —— 若写成
 * `vi.fn(async () => undefined)`，参数被推断成空元组 `[]`，
 * 取 `[2]` 会报 TS2493「Tuple type '[]' of length '0' has no element at index '2'」。
 */
interface RotatePayload {
  secret?: string;
  refreshSecret?: string;
  expiresAt?: number;
  rawPatch?: Record<string, unknown>;
}

/** 最小可用的 vault 替身:只实现被测代码用到的方法。 */
function makeVault(init: {
  secret?: string | null;
  refreshSecret?: string | null;
  raw?: Record<string, unknown>;
}) {
  const store = {
    username: "u1",
    secret: init.secret ?? "old-token",
    refreshSecret: init.refreshSecret === undefined ? "old-refresh" : init.refreshSecret,
    expiresAt: null as number | null,
    raw: init.raw ?? { region: "cn", kind: "oauth" },
  };
  const rotate = vi.fn(
    async (_provider: string, _username: string, payload: RotatePayload): Promise<void> => {
      // task-118:让 rotate **真的落到内存 store**,测试才能断言「刷新成功后
      // raw.signIn 被清掉」这类跨调用状态(纯 vi.fn 记录调用参数做不到)。
      if (payload.secret !== undefined) store.secret = payload.secret;
      if (payload.refreshSecret !== undefined) store.refreshSecret = payload.refreshSecret;
      if (payload.expiresAt !== undefined) store.expiresAt = payload.expiresAt;
      if (payload.rawPatch !== undefined) Object.assign(store.raw, payload.rawPatch);
    },
  );
  const vault = {
    get: vi.fn(async () => ({
      username: store.username,
      secret: store.secret,
      refreshSecret: store.refreshSecret,
      expiresAt: store.expiresAt,
      raw: store.raw,
    })),
    secret: vi.fn(async () => store.secret),
    rotate,
    list: vi.fn(async () => []),
    remove: vi.fn(async () => undefined),
    put: vi.fn(async () => undefined),
  } as unknown as CredentialVault & { rotate: typeof rotate };
  return { vault, rotate, rawOf: () => store.raw };
}

const ACCOUNT: MinimaxAccount = {
  token: "old-token",
  bearer: "old-token",
  region: "cn",
  uuid: "uu",
  deviceId: "dd",
  userId: "uid",
  baseUrl: "https://example.invalid",
} as unknown as MinimaxAccount;

describe("renewMinimaxAccount", () => {
  it("无 refresh_token 时返回 null,不调上游", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockClear();
    const { vault } = makeVault({ refreshSecret: null });
    const got = await renewMinimaxAccount(ACCOUNT, { vault, provider: "minimax", username: "u1" });
    expect(got).toBeNull();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("续期成功:返回新 token 并写回库(expiresAt 是秒)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    refreshMock.mockResolvedValue({
      accessToken: "new-token",
      refreshToken: "new-refresh",
      expiresInSec: 43200,
    });
    const { vault, rotate } = makeVault({});
    const before = Math.floor(Date.now() / 1000);
    const got = await renewMinimaxAccount(ACCOUNT, { vault, provider: "minimax", username: "u1" });
    expect(got).not.toBeNull();
    expect(got!.token).toBe("new-token");
    // 桌面凭据(kind=oauth)的 bearer 必须跟着换 —— 否则 /matrix/ 计费面仍 401。
    expect(got!.bearer).toBe("new-token");
    expect(rotate).toHaveBeenCalledTimes(1);
    const [pid, username, payload] = rotate.mock.calls[0];
    expect(pid).toBe("minimax");
    expect(username).toBe("u1");
    expect(payload.secret).toBe("new-token");
    expect(payload.refreshSecret).toBe("new-refresh");
    // 秒级:应在 [before+43200, now+43200] 区间内,绝不可能是毫秒。
    expect(payload.expiresAt).toBeGreaterThanOrEqual(before + 43200);
    expect(payload.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 43200 + 2);
  });

  it("并发续期只打一次上游(单飞)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    let resolveIt: ((v: unknown) => void) | null = null;
    refreshMock.mockImplementation(
      () => new Promise((r) => { resolveIt = r; }),
    );
    const { vault, rotate } = makeVault({});
    const deps = { vault, provider: "minimax", username: "u1" };
    const a = renewMinimaxAccount(ACCOUNT, deps);
    const b = renewMinimaxAccount(ACCOUNT, deps);
    // 第二个调用必须复用第一个的 Promise,而不是再走一遍 vault.get + refresh。
    // 注意 renewMinimaxAccount 的第一步是 `await vault.get(...)`,所以此刻上游
    // 还没被调用 —— 先让微任务队列跑干净再断言。"flush"
    await new Promise((r) => setTimeout(r, 0));
    expect(refreshMock).toHaveBeenCalledTimes(1);
    resolveIt!({ accessToken: "t2", refreshToken: "r2", expiresInSec: 100 });
    const [ra, rb] = await Promise.all([a, b]);
    // task-118:两条入口共用同一把锁、同一份结果 —— 委托结构下各自重建
    // MinimaxAccount 对象,故比 token 而不是比对象引用(意图仍是「同一结果」)。
    expect(ra?.token).toBe(rb?.token);
    expect(ra?.token).toBe("t2");
    expect(rotate).toHaveBeenCalledTimes(1);
  });

  it("task-118:401 续期与面板刷新并发/顺序触发同一账号 ⇒ 上游只打一次,两边都拿到新令牌", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    let resolveIt: ((v: unknown) => void) | null = null;
    refreshMock.mockImplementation(() => new Promise((r) => { resolveIt = r; }));
    const { vault, rotate } = makeVault({});
    const deps = { vault, provider: "minimax", username: "u1" };
    // A(401 自动续期)与 B(面板刷新)同时进来。
    const a = renewMinimaxAccount(ACCOUNT, deps);
    const b = refreshMinimaxShared(
      { secret: "old-token", refreshSecret: "old-refresh", raw: { region: "cn" } },
      deps,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(refreshMock).toHaveBeenCalledTimes(1); // 共享单飞:只打一次上游
    resolveIt!({ accessToken: "panel-token", refreshToken: "panel-refresh", expiresInSec: 43200 });
    const [ra, rb] = await Promise.all([a, b]);
    expect((ra as { token: string }).token).toBe("panel-token"); // A 也拿到新令牌
    expect(rb.accessToken).toBe("panel-token"); // B 同样
    expect(rotate).toHaveBeenCalledTimes(1); // 写库只在锁内发生一次
  });

  it("task-118:刷新成功后 raw.signIn 被清掉(死号复活;调度 isExpiredCredentialRaw 不再判死)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    refreshMock.mockResolvedValue({ accessToken: "new-token", refreshToken: "new-refresh", expiresInSec: 43200 });
    const { vault, rotate, rawOf } = makeVault({ raw: { region: "cn", signIn: "expired" } });
    // 手动口径(allowExpired=true):显式刷新允许再试,成功即清标记。
    await refreshMinimaxShared(
      { secret: "old-token", refreshSecret: "old-refresh", raw: { region: "cn", signIn: "expired" } },
      { vault, provider: "minimax", username: "u1" },
      { allowExpired: true },
    );
    const raw = rawOf();
    expect(raw.signIn).toBe("kept"); // expired → kept(非死号值)
    expect(isExpiredCredentialRaw(JSON.stringify(raw))).toBe(false);
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(rotate.mock.calls[0][2]?.rawPatch).toEqual({ signIn: "kept" });
  });

  it("task-118:401 路径(allowExpired=false)遇死号时抛「已标记失效」文案,且与真实拒绝文案可区分", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    const { vault } = makeVault({ raw: { region: "cn", signIn: "expired" } });
    let guardMsg = "";
    try {
      await refreshMinimaxShared(
        { secret: "old-token", refreshSecret: "old-refresh", raw: { region: "cn", signIn: "expired" } },
        { vault, provider: "minimax", username: "u1" },
      );
    } catch (err) {
      guardMsg = err instanceof Error ? err.message : String(err);
    }
    // 口径:「已标记失效、不再尝试续期」—— 明确说**没打上游**。
    expect(guardMsg).toContain("已标记失效");
    expect(guardMsg).toContain("不再尝试续期");
    expect(guardMsg).toContain("重新授权");
    expect(refreshMock).not.toHaveBeenCalled();
    // 与真实拒绝分支(带上游 detail + 「自动续期失败」)可区分。
    expect(guardMsg).not.toContain("自动续期失败");
  });

  it("task-118:真实拒绝分支文案带上游原因(与 guard 分支可区分)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    refreshMock.mockRejectedValue(
      new Error("minimax 续期被拒(HTTP 400): this refresh token can no longer be used, start a new authorization"),
    );
    const { vault } = makeVault({});
    let realMsg = "";
    try {
      await refreshMinimaxShared(
        { secret: "old-token", refreshSecret: "old-refresh", raw: { region: "cn" } },
        { vault, provider: "minimax", username: "u1" },
      );
    } catch (err) {
      realMsg = err instanceof Error ? err.message : String(err);
    }
    expect(realMsg).toContain("自动续期失败");
    expect(realMsg).toContain("this refresh token can no longer be used"); // 上游原文
    expect(realMsg).not.toContain("已标记失效");
  });

  it("上游拒绝续期:抛出带原因和重新授权指引的错误;revoked 判据命中时写死号标记(不换 token)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    refreshMock.mockRejectedValue(
      new Error("minimax 续期被拒(HTTP 400): this refresh token can no longer be used, start a new authorization"),
    );
    const { vault, rotate } = makeVault({});
    await expect(
      renewMinimaxAccount(ACCOUNT, { vault, provider: "minimax", username: "u1" }),
    ).rejects.toThrow(/no longer be used.*重新授权|重新授权/s);
    // task-9(2026-12-18):确定作废 ⇒ 唯一一次写库是**死号标记**(
    // `rawPatch.signIn="expired"`),让调度/额度探测读到后跳过该行 ——
    // 不是「不写库」,但也没有任何 token 覆盖(secret/refreshSecret 不动)。
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(rotate.mock.calls[0][0]).toBe("minimax");
    expect(rotate.mock.calls[0][1]).toBe("u1");
    expect(rotate.mock.calls[0][2]).toEqual({ rawPatch: { signIn: "expired" } });
  });

  it("上游拒绝但非 revoked(网络类错误):抛错,不写死号标记", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    // 500/超时一类:没有证据说 refresh_token 作废,不能把活号标死。
    refreshMock.mockRejectedValue(new Error("fetch failed: ECONNRESET"));
    const { vault, rotate } = makeVault({});
    await expect(
      renewMinimaxAccount(ACCOUNT, { vault, provider: "minimax", username: "u1" }),
    ).rejects.toThrow(/ECONNRESET/);
    expect(rotate).not.toHaveBeenCalled();
  });

  it("expiresInSec 缺失时不写 expiresAt(不瞎编到期)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    refreshMock.mockResolvedValue({ accessToken: "t3", refreshToken: null, expiresInSec: null });
    const { vault, rotate } = makeVault({});
    await renewMinimaxAccount(ACCOUNT, { vault, provider: "minimax", username: "u1" });
    const payload = rotate.mock.calls[0][2];
    expect(payload.expiresAt).toBeUndefined();
  });
});

describe("minimaxAccountFor", () => {
  it("凭据不存在时返回 null", async () => {
    resetMinimaxRenewInflight();
    const { vault } = makeVault({});
    (vault.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    expect(await minimaxAccountFor(vault, "minimax", "u1")).toBeNull();
  });

  it("已标记 signIn=expired 的死号：不再打上游 refresh(直接抛需重新授权)", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    const { vault, rotate } = makeVault({ raw: { region: "cn", signIn: "expired" } });
    // task-118(D):guard 文案是「已标记失效、不再尝试续期」口径 —— 明确说
    // 没打上游,不再是「refresh_token 已作废」这种像上游刚拒绝的说法。
    await expect(
      renewMinimaxAccount(ACCOUNT, { vault, provider: "minimax", username: "u1" }),
    ).rejects.toThrow(/已标记失效.*不再尝试续期|不再尝试续期/);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(rotate).not.toHaveBeenCalled();
  });

  it("绑定 onAuthExpired:回调能真正续期", async () => {
    resetMinimaxRenewInflight();
    refreshMock.mockReset();
    refreshMock.mockResolvedValue({ accessToken: "t4", refreshToken: "r4", expiresInSec: 60 });
    const { vault } = makeVault({});
    const bound = await minimaxAccountFor(vault, "minimax", "u1");
    expect(bound).not.toBeNull();
    expect(bound!.account.token).toBe("old-token");
    const renewed = await bound!.httpOptions.onAuthExpired(bound!.account);
    expect(renewed!.token).toBe("t4");
  });
});
