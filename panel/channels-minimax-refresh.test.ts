/**
 * minimax 刷新路径(task-118,2026-12-30)—— 渠道域级回归。
 *
 * 背景:minimax 曾有两条互不加锁的刷新路径(A=401 自动续期、B=面板手动/自动
 * 刷新),并发时同一一次性 refresh_token 被用两次,输的一方拿到 invalid_grant,
 * 若输的是 A 还会把账号永久标 raw.signIn="expired";且刷新成功不清标记、
 * 自动 tick 每 10 分钟继续把死 refresh_token 送上游。
 *
 * 这里走**真实装配**(createChannelsDomain → autoRefreshTick / refreshRun),
 * 只 mock 上游 `minimaxRefreshToken`(零网络):
 *   1. auto tick(含签到前 refreshBeforeCheckin 的同一 tick)遇
 *      raw.signIn="expired" 直接跳过 —— 上游零调用;
 *   2. 手动 refresh_run 仍允许显式刷新死号,成功即清标记复活;
 *   3. 正常账号的自动刷新不受影响(跳过逻辑不误杀)。
 */
import { describe, expect, it, vi } from "vitest";
import type { Credential } from "@as-one/core/src/config/types.js";
import type { PanelContext } from "./context.js";
import { createChannelsDomain } from "./channels.js";

const refreshMock = vi.hoisted(() => vi.fn());

vi.mock("@as-one/core/src/connectors/minimax-signin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@as-one/core/src/connectors/minimax-signin.js")>();
  return {
    ...actual,
    minimaxRefreshToken: refreshMock,
  };
});

/** 一条「已过期、待刷新」的 minimax 凭据(可叠加 raw 字段)。 */
function credOf(extra: Record<string, unknown> = {}): Credential {
  return {
    provider: "minimax",
    username: "u1",
    secret: "old-access",
    refreshSecret: "old-refresh",
    // 已过期 ⇒ needs_refresh=true(自动 tick 才会考虑刷它)。
    expiresAt: Math.floor(Date.now() / 1000) - 3600,
    raw: { region: "cn", kind: "oauth", ...extra },
  } as unknown as Credential;
}

function makeDomain(cred: Credential) {
  // 参数显式声明:vi.fn(async () => undefined) 会把参数推断成空元组,
  // 取 calls[0][2] 报 TS2493(与 minimax-renew.test.ts 同款处理)。
  const rotate = vi.fn(
    async (_provider: string, _username: string, _payload: Record<string, unknown>): Promise<void> => undefined,
  );
  const ctx = {
    db: {
      setting: { get: () => null, set: () => undefined },
      provider: { get: () => undefined, update: () => undefined },
      credential: { list: () => [] },
      realModel: { list: () => [], listByProvider: () => [], get: () => undefined, update: () => undefined },
    },
    registry: {
      getProvider: () => ({ provider: "minimax", protocol: "minimax", baseUrl: null }),
      listProviders: () => [{ id: "minimax" }],
      getAccount: () => null,
      listAccounts: () => [],
    },
    isChannelEnabled: () => true,
    secretPresence: new Map<string, boolean>(),
    vault: {
      list: async () => [{ provider: "minimax", username: "u1", raw: cred.raw }],
      get: async () => cred,
      secret: async () => cred.secret,
      rotate,
      put: vi.fn(async () => undefined),
    },
    scheduler: { invalidate: () => undefined },
    syncRegistry: () => undefined,
  } as unknown as PanelContext;
  return {
    domain: createChannelsDomain(ctx, {
      realModelMap: () => new Map(),
      modelViewOf: () => undefined,
      stripMemberFromLogicalModels: () => 0,
    }),
    rotate,
  };
}

const NEW_TOKEN = { accessToken: "new-access", refreshToken: "new-refresh", expiresInSec: 43200 };

describe("minimax 刷新路径(task-118)", () => {
  it("auto tick 遇已标记死号(raw.signIn=expired)直接跳过:上游零调用", async () => {
    refreshMock.mockReset();
    const { domain } = makeDomain(credOf({ signIn: "expired" }));
    // refreshBeforeCheckin 与周期 tick 走同一个 autoRefreshTick(本测试的
    // registry 只有 minimax 一个 provider,不传参即只扫它)。
    await domain.autoRefreshTick();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("auto tick 对正常账号照常刷新(跳过逻辑不误杀)", async () => {
    refreshMock.mockReset();
    refreshMock.mockResolvedValue(NEW_TOKEN);
    const { domain, rotate } = makeDomain(credOf());
    await domain.autoRefreshTick();
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(rotate).toHaveBeenCalledTimes(1);
    // 锁内写回:secret/refreshSecret/expiresAt + 清标记(原本无标记,写 kept 无害)。
    const payload = rotate.mock.calls[0][2];
    expect(payload.secret).toBe("new-access");
    expect(payload.rawPatch).toEqual({ signIn: "kept" });
  });

  it("手动 refresh_run 对死号显式刷新:成功清标记复活(上游只打一次)", async () => {
    refreshMock.mockReset();
    refreshMock.mockResolvedValue(NEW_TOKEN);
    const { domain, rotate } = makeDomain(credOf({ signIn: "expired" }));
    const res = await domain.methods.refreshRun("minimax", true);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(rotate.mock.calls[0][2]?.rawPatch).toEqual({ signIn: "kept" });
    const row = (res.accounts as unknown as Array<Record<string, unknown>>)[0];
    expect(row?.status).toBe("refreshed");
    expect(row?.message).toContain("已写入数据库");
  });

  it("手动 refresh_run 对死号刷新失败(上游 invalid_grant):如实 failed,不误清标记", async () => {
    refreshMock.mockReset();
    refreshMock.mockRejectedValue(
      new Error("minimax 续期被拒(HTTP 400): this refresh token can no longer be used"),
    );
    const { domain, rotate } = makeDomain(credOf({ signIn: "expired" }));
    const res = await domain.methods.refreshRun("minimax", true);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    // revoked 判据 ⇒ 写「expired」标记(维持死号结论),不写 kept。
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(rotate.mock.calls[0][2]?.rawPatch).toEqual({ signIn: "expired" });
    const row = (res.accounts as unknown as Array<Record<string, unknown>>)[0];
    expect(row?.status).toBe("failed");
  });
});
