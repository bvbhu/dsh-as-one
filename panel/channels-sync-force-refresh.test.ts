/**
 * 渠道页「全部刷新」强制重探插件额度（task-133，2027-01-01 用户定案：
 * 「渠道页『全部刷新』必须强制重读上游、无视缓存」）。
 *
 * ## 事故形态
 *
 * CodeArts 上游 package/overview 实时 remain=0（all_credit_package amount=100
 * used=100），但面板 `getProviderPage` credits 显示 left=50、fetched_at_ms 是
 * 10:53（缓存写入时刻）—— pluginUsage RPC 返回的 windows 是 10:38 那次探测的
 * 旧值。
 *
 * 断点在 `panel/channels-sync.ts`：`chQuotaFetch(pid, username)` 没有 force 形参，
 * `pluginQuotaSnapshotOf` 调 `auth.pluginUsage(binding.pluginProvider, username)`
 * 也不传 force ⇒ 命中 `src/plugin-login-host.ts` 的 usageCache（TTL =
 * refreshIntervalHours，默认 5h）。force 只到了 `chAwaitQuota`。
 *
 * ## 修法
 *
 * force 全链路透传：chAwaitQuota → chQuotaFetch → pluginQuotaSnapshotOf →
 * pluginUsage(provider, account, force)；宿主 `pluginUsage` 的第三参早已支持。
 *
 * 纪律：零网络（pluginAuth 是本地替身，断言它收到的第三参）。
 */
import { describe, expect, it, vi } from "vitest";

import { QuotaHub } from "@as-one/core/src/datahub/quota.js";
import type { QuotaSnapshot } from "@as-one/core/src/collector/quota.js";
import type { PanelContext } from "./context.js";
import { createChannelsSyncDomain } from "./channels-sync.js";

function makeCtx(pluginUsage: NonNullable<PanelContext["pluginAuth"]>["pluginUsage"]): PanelContext {
  return {
    db: {
      setting: { get: () => null, set: () => undefined },
      provider: { get: () => undefined },
      credential: { get: async () => null },
    },
    registry: {
      getProvider: () => ({ protocol: "plugin", baseUrl: null }),
      listProviders: () => [],
      getAccount: () => null,
      listAccounts: () => [],
    },
    vault: { get: async () => null, list: async () => [] },
    scheduler: { invalidate: () => {} },
    pluginChannelOf: () => ({ pluginProvider: "codearts", vendor: "codearts", channel: "codearts", via: "direct" }),
    pluginAuth: {
      pluginMethods: async () => ({ ok: false }),
      pluginLogin: async () => ({ ok: false }),
      pluginLoginCallback: async () => ({ ok: false }),
      pluginLoginCancel: async () => ({ ok: false }),
      pluginLoginStatus: async () => ({ ok: false }),
      pluginModels: async () => ({ ok: false }),
      pluginUsage,
      pluginAction: async () => ({ ok: false }),
      pluginAccounts: async () => ({ ok: false }),
      pluginReload: async () => ({ ok: false }),
      pluginCheckin: async () => ({ ok: true, supported: false }),
    },
  } as unknown as PanelContext;
}

function makeSync(ctx: PanelContext, chQuotaCache = new QuotaHub()) {
  return createChannelsSyncDomain(ctx, {
    stripMemberFromLogicalModels: () => 0,
    chQuotaCache,
    chQuotaGate: new Map<string, number>(),
    chQuotaInflight: new Map(),
  });
}

/** codearts 形状的额度窗口（amount=剩余，限 50）。 */
const codeartsWindows = () => [{ name: "额度", used: null, amount: 50, limit: 50 }];

describe("chQuotaFetch 的 force 透传到插件宿主 pluginUsage（task-133）", () => {
  it("force=true → pluginUsage 收到第三参 true（离线绕缓存真探），结果写进缓存", async () => {
    const seen: Array<{ provider: string; account: string | undefined; force: boolean | undefined }> = [];
    const pluginUsage = vi.fn(async (provider: string, account?: string, force?: boolean) => {
      seen.push({ provider, account, force });
      return { ok: true, windows: codeartsWindows() };
    });
    const cache = new QuotaHub();
    const sync = makeSync(makeCtx(pluginUsage as never), cache);

    const snap = await sync.chQuotaFetch("codearts", "u", true);

    expect(snap).not.toBeNull();
    // ⚠️ 关键断言：force=true 原封不动到插件层（旧实现第三参是 undefined → 命中 5h 缓存）
    expect(seen).toEqual([{ provider: "codearts", account: "u", force: true }]);
    // 结果仍是正常映射的快照（codearts 的 amount 当剩余值）
    expect(snap?.remaining).toBe(50);
  });

  it("force=false / 不传 → pluginUsage 收到的第三参不是 true（仍走缓存）", async () => {
    const forces: Array<boolean | undefined> = [];
    const pluginUsage = async (_provider: string, _account?: string, force?: boolean) => {
      forces.push(force);
      return { ok: true, windows: codeartsWindows() };
    };
    const sync = makeSync(makeCtx(pluginUsage as never));

    await sync.chQuotaFetch("codearts", "u", false);
    await sync.chQuotaFetch("codearts", "u");

    // ⚠️ 不传 → chQuotaFetch 的默认参数 `force = false` 把它归一成 false（等价不 force）。
    // 只断言「不是 true」：宿主 pluginUsage 的判据是 `if (!force)`，false/undefined 同义。
    expect(forces).toEqual([false, false]);
  });

  it("chAwaitQuota(force=true) 把 true 一路传到 pluginUsage，并绕过 chQuotaCache 的 24h 冷却", async () => {
    const forces: Array<boolean | undefined> = [];
    const pluginUsage = vi.fn(async (_provider: string, _account?: string, force?: boolean) => {
      forces.push(force);
      return { ok: true, windows: codeartsWindows() };
    });
    const cache = new QuotaHub();
    const sync = makeSync(makeCtx(pluginUsage as never), cache);

    // 先自动路径探一次（force 不传）：守缓存。
    await sync.chAwaitQuota("codearts", "u");
    expect(forces).toEqual([false]);

    // 用户手点「全部刷新」= force=true：即使 chQuotaCache 刚写过（<24h 冷却），
    // 也必须再探一次，且 force=true 透传到插件层。
    await sync.chAwaitQuota("codearts", "u", true);
    expect(forces).toEqual([false, true]);
  });

  it("自动路径在缓存新鲜时不再打插件（回归：force=false 仍守冷却）", async () => {
    const pluginUsage = vi.fn(async () => ({ ok: true, windows: codeartsWindows() }));
    const sync = makeSync(makeCtx(pluginUsage as never));

    const first = await sync.chAwaitQuota("codearts", "u", true);
    expect(first).not.toBeNull();
    const callsAfterForced = pluginUsage.mock.calls.length;

    // 自动路径（force 不传）：缓存新鲜（< 冷却），直接返回缓存快照，不打插件。
    const again = await sync.chAwaitQuota("codearts", "u");
    expect(again).not.toBeNull();
    expect(pluginUsage.mock.calls.length).toBe(callsAfterForced);
  });
});

describe("chCreditsOf 的 fetched_at_ms 用真实探测时刻（task-133 第 3 条）", () => {
  const base: QuotaSnapshot = {
    credentialKey: "codearts/u",
    remaining: 50,
    limit: 100,
    expires_at: 1_800_000_000,
    fetched_at: 1_700_000_000,
    packs: [],
    error: null,
  };

  it("snapshot.fetched_at > 0 → fetched_at_ms = fetched_at × 1000（不是缓存写入时刻）", () => {
    const sync = makeSync(makeCtx(async () => ({ ok: false })));
    const credits = sync.chCreditsOf(base, 1_999_999_999_999);
    expect(credits.fetched_at_ms).toBe(1_700_000_000 * 1000);
    expect(credits.fetched_at_ms).not.toBe(1_999_999_999_999);
  });

  it("snapshot.fetched_at 缺失 / 0 → 回落缓存写入时刻 fetchedAtMs", () => {
    const sync = makeSync(makeCtx(async () => ({ ok: false })));
    const noFetchedAt: QuotaSnapshot = { ...base, fetched_at: 0 };
    expect(sync.chCreditsOf(noFetchedAt, 123_456).fetched_at_ms).toBe(123_456);
  });

  it("其它字段不受影响（left/total/expires_at_ms/packages 原样）", () => {
    const sync = makeSync(makeCtx(async () => ({ ok: false })));
    const credits = sync.chCreditsOf(
      {
        ...base,
        packs: [
          {
            name: "p1",
            limit: 10,
            used: 0,
            remain: 10,
            expires_at: 1_800_000_000,
            counts_for_expiry: true,
            extra: { monthly: true },
          },
        ],
      },
      42,
    );
    expect(credits.left).toBe(50);
    expect(credits.total).toBe(100);
    expect(credits.expires_at_ms).toBe(1_800_000_000 * 1000);
    expect(credits.fetched_at_ms).toBe(1_700_000_000 * 1000);
    expect(credits.packages).toHaveLength(1);
    expect(credits.packages[0]?.monthly).toBe(true);
  });
});
