/**
 * 删除渠道账号 removeChannelAccount（2027-01-01 用户需求「建议在面板上添加删除按钮」）。
 *
 * 钉住：
 * - 凭据行真删了（vault 里读不到），返回剩余账号数；
 * - 该账号**所有模型**的端点冷却被清（id 后缀匹配 `@provider/username`），
 *   别的账号的冷却不动；
 * - 密钥在场表 / 额度缓存 / 签到缓存 / `account.enabled` 覆盖都跟着清；
 * - sensenova 会重灌连接器账号池（池是进程级投影，不重灌留 ghost 号）；
 * - `scheduler.invalidate()` + `syncRegistry()` 被调（否则调度还选这个号）；
 * - 账号不存在 / 参数为空 → ok:false，且**不动**任何派生状态；
 * - 删的是账号不是模型：`real_model` 行不动（模型是渠道级的，还能给别的账号用）。
 *
 * 纪律：MemoryCredentialBackend（core 指定测试后端）+ dummy secret，零网络。
 */
import { describe, expect, it, vi } from "vitest";
import {
  CredentialVault,
  MemoryCredentialBackend,
} from "@as-one/core/src/config/credentials.js";
import { createChannelsMethods } from "./channels-methods.js";
import type { ChannelsMethodsDeps } from "./channels-methods.js";
import type { PanelContext } from "./context.js";

/** 造齐 deps（其余 vi.fn 占位）。 */
function makeDeps(overrides: Record<string, unknown> = {}): ChannelsMethodsDeps {
  const deps: Record<string, unknown> = {
    chQuotaCache: new Map(),
    realModelMap: vi.fn(() => new Map()),
    modelViewOf: vi.fn(() => undefined),
    stripMemberFromLogicalModels: vi.fn(() => 0),
    accountsWithKey: vi.fn(async () => []),
    autoAdoptTrae: vi.fn(async () => ""),
    catalogCooldownStateOf: vi.fn(() => ({})),
    catalogFetchedAt: new Map(),
    catalogRows: new Map(),
    chAwaitCatalog: vi.fn(async () => ({})),
    chAwaitQuota: vi.fn(async () => null),
    chCreditsOf: vi.fn(() => ({})),
    chMaybeFetchQuota: vi.fn(() => undefined),
    channelAccountsOf: vi.fn(async () => []),
    checkinAccountsOf: vi.fn(async () => []),
    checkinBaseOf: vi.fn(() => null),
    checkinClaimOne: vi.fn(async () => ({})),
    doRefreshRun: vi.fn(async () => ({})),
    getClientPathsImpl: vi.fn(async () => ({})),
    mergeCatalog: vi.fn(() => 0),
    mergedChannelModels: vi.fn(() => []),
    modelsSourceOf: vi.fn(() => ""),
    probeClientPath: vi.fn(async () => ({})),
    probeProviderModels: vi.fn(async () => ({})),
    rawStrOf: vi.fn(() => null),
    refreshAccountsOf: vi.fn(async () => []),
    refreshInFlight: new Map(),
    refreshLedger: new Map(),
    refreshRowBase: vi.fn(() => ({})),
    safeExists: vi.fn(() => false),
    serializeReasoningEfforts: vi.fn(() => null),
    invalidateQuotaCacheOf: vi.fn(),
  };
  return Object.assign(deps, overrides) as unknown as ChannelsMethodsDeps;
}

/** ctx 替身：只给删除这条路径要用的那几件（vault 必需）。 */
function makeCtx(vault: CredentialVault): {
  ctx: PanelContext;
  health: { clearWhere: ReturnType<typeof vi.fn> };
  secretPresence: Map<string, boolean>;
  accountOverlay: Map<string, boolean>;
  scheduler: { invalidate: ReturnType<typeof vi.fn> };
  syncRegistry: ReturnType<typeof vi.fn>;
  settingDeleted: string[];
} {
  const health = { clearWhere: vi.fn(() => 0) };
  const secretPresence = new Map<string, boolean>();
  const accountOverlay = new Map<string, boolean>();
  const scheduler = { invalidate: vi.fn() };
  const syncRegistry = vi.fn();
  const settingDeleted: string[] = [];
  const ctx = {
    vault,
    health,
    secretPresence,
    accountOverlay,
    scheduler,
    syncRegistry,
    db: {
      setting: {
        delete: (key: string) => {
          settingDeleted.push(key);
        },
      },
    },
  } as unknown as PanelContext;
  return { ctx, health, secretPresence, accountOverlay, scheduler, syncRegistry, settingDeleted };
}

async function seed(vault: CredentialVault, provider: string, username: string): Promise<void> {
  await vault.put({
    provider,
    username,
    secret: "dummy-secret",
    refreshSecret: "dummy-refresh",
    expiresAt: 1_900_000_000,
    raw: { region: "cn" },
  });
}

describe("removeChannelAccount：删凭据 + 清派生状态", () => {
  it("删掉凭据行；返回剩余账号数；scheduler.invalidate 与 syncRegistry 被调", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "workbuddy", "1118");
    await seed(vault, "workbuddy", "2222");
    const fx = makeCtx(vault);
    const methods = createChannelsMethods(fx.ctx, makeDeps());

    const r = await methods.removeChannelAccount("workbuddy", "1118");

    expect(r.ok).toBe(true);
    expect(r.removed).toBe(true);
    expect(r.count).toBe(1); // 还剩 2222
    expect(await vault.get("workbuddy", "1118")).toBeNull(); // 真删了
    expect((await vault.list("workbuddy")).map((c) => c.username)).toEqual(["2222"]);
    expect(fx.scheduler.invalidate).toHaveBeenCalled();
    expect(fx.syncRegistry).toHaveBeenCalled();
    expect(String(r.message)).toContain("1118");
  });

  it("端点冷却按 `@provider/username` 后缀清干净；别的账号的冷却不动", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "workbuddy", "1118");
    const fx = makeCtx(vault);
    const seen: string[] = [];
    fx.health.clearWhere.mockImplementation((pred: (id: string) => boolean) => {
      const ids = [
        "workbuddy/hy4.1-flash@workbuddy/1118",
        "workbuddy/hy4.1-pro@workbuddy/1118",
        "workbuddy/hy4.1-flash@workbuddy/2222",
        "trae/glm-5.3@trae/1118",
      ];
      const hit = ids.filter((id) => pred(id));
      seen.push(...hit);
      return hit.length;
    });
    const methods = createChannelsMethods(fx.ctx, makeDeps());

    const r = await methods.removeChannelAccount("workbuddy", "1118");

    expect(r.ok).toBe(true);
    // 本渠道该账号的两条端点都清；别的账号/别的渠道的端点不清。
    expect(seen).toEqual([
      "workbuddy/hy4.1-flash@workbuddy/1118",
      "workbuddy/hy4.1-pro@workbuddy/1118",
    ]);
    expect(r.cleared_cooldowns).toBe(2);
  });

  it("密钥在场 / 额度缓存 / account.enabled 覆盖一起清", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "trae", "1118");
    const fx = makeCtx(vault);
    fx.secretPresence.set("trae/1118", true);
    fx.accountOverlay.set("trae/1118", false);
    const invalidateQuotaCacheOf = vi.fn();
    const methods = createChannelsMethods(fx.ctx, makeDeps({ invalidateQuotaCacheOf }));

    const r = await methods.removeChannelAccount("trae", "1118");

    expect(r.ok).toBe(true);
    expect(fx.secretPresence.get("trae/1118")).toBeUndefined();
    expect(fx.accountOverlay.get("trae/1118")).toBeUndefined();
    expect(invalidateQuotaCacheOf).toHaveBeenCalledWith("trae", "1118");
    // setting 行的 account.enabled 覆盖也被删（不留指向已删账号的历史键）。
    expect(fx.settingDeleted).toContain("account.enabled.trae/1118");
  });

  it("sensenova 删除会重灌连接器账号池（不重灌就留 ghost 号）", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "sensenova", "buhhuv");
    const fx = makeCtx(vault);
    const syncSensenovaPool = vi.fn(async (_vault: CredentialVault) => undefined);
    const methods = createChannelsMethods(fx.ctx, makeDeps({ syncSensenovaPool }));

    const r = await methods.removeChannelAccount("sensenova", "buhhuv");

    expect(r.ok).toBe(true);
    expect(syncSensenovaPool).toHaveBeenCalledTimes(1);
    expect(syncSensenovaPool.mock.calls[0]?.[0]).toBe(vault);
  });

  it("非 sensenova 渠道不重灌 sensenova 池", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "workbuddy", "1118");
    const fx = makeCtx(vault);
    const syncSensenovaPool = vi.fn(async (_vault: CredentialVault) => undefined);
    const methods = createChannelsMethods(fx.ctx, makeDeps({ syncSensenovaPool }));

    await methods.removeChannelAccount("workbuddy", "1118");

    expect(syncSensenovaPool).not.toHaveBeenCalled();
  });

  it("账号不存在 → ok:false，且不动任何派生状态", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "workbuddy", "1118");
    const fx = makeCtx(vault);
    const methods = createChannelsMethods(fx.ctx, makeDeps());

    const r = await methods.removeChannelAccount("workbuddy", "no-such");

    expect(r.ok).toBe(false);
    expect(r.removed).toBe(false);
    expect(String(r.message)).toContain("不存在");
    expect(fx.health.clearWhere).not.toHaveBeenCalled();
    expect(fx.scheduler.invalidate).not.toHaveBeenCalled();
    expect(fx.syncRegistry).not.toHaveBeenCalled();
    // 别的账号还在。
    expect((await vault.list("workbuddy")).map((c) => c.username)).toEqual(["1118"]);
  });

  it("provider / username 为空 → ok:false", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    const fx = makeCtx(vault);
    const methods = createChannelsMethods(fx.ctx, makeDeps());

    expect((await methods.removeChannelAccount("", "1118")).ok).toBe(false);
    expect((await methods.removeChannelAccount("workbuddy", "")).ok).toBe(false);
  });

  it("删的是账号不是模型：real_model 行不动", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, "workbuddy", "1118");
    const fx = makeCtx(vault);
    const realModelSet = vi.fn();
    const realModelDelete = vi.fn();
    (fx.ctx as unknown as { db: Record<string, unknown> }).db.realModel = {
      set: realModelSet,
      delete: realModelDelete,
      listByProvider: vi.fn(() => []),
    };
    const methods = createChannelsMethods(fx.ctx, makeDeps());

    const r = await methods.removeChannelAccount("workbuddy", "1118");

    expect(r.ok).toBe(true);
    expect(realModelSet).not.toHaveBeenCalled();
    expect(realModelDelete).not.toHaveBeenCalled();
  });
});
