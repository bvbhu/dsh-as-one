/**
 * 渠道账号重命名 renameChannelAccount（2026-12-29 用户需求「渠道账号可重命名便于区分」）。
 *
 * 钉住：
 * - 显示名写 `raw_json.display_name`（**不改 schema、不改 username 主键**）；
 * - 空串 = 清除手动名（删除 raw.display_name，显示回落登录名/username）；
 * - ≤40 字符；换行/控制字符一律拒；
 * - secret / refresh / expires / 其它 raw 键全部保留（vault.put 给了才覆盖）；
 * - getChannelAccounts 口径同步反映 display_name / renamed。
 *
 * 纪律：MemoryCredentialBackend（core 指定测试后端）+ dummy secret，零网络。
 */
import { describe, expect, it, vi } from "vitest";
import {
  CredentialVault,
  MemoryCredentialBackend,
  displayNameOf,
  manualDisplayNameOf,
} from "@as-one/core/src/config/credentials.js";
import { createChannelsMethods } from "./channels-methods.js";
import type { ChannelsMethodsDeps } from "./channels-methods.js";
import type { ChannelAccount } from "./types.js";
import type { PanelContext } from "./context.js";

/** 与生产 channelAccountsOf 同口径的测试替身（读 vault 现算 display_name/renamed）。 */
function accountsOfVault(vault: CredentialVault) {
  return async (pid: string): Promise<ChannelAccount[]> => {
    const creds = await vault.list(pid);
    return creds.map((s, i) => ({
      index: i,
      label: s.username,
      display_name: displayNameOf(s.raw, s.username),
      renamed: manualDisplayNameOf(s.raw) !== null,
      credential_key: s.key,
      key_fp: null,
      region: typeof s.raw?.region === "string" ? (s.raw.region as string) : null,
      source: "credential 表",
      token_expires_at_ms: s.expiresAt !== null ? Math.round(s.expiresAt * 1000) : null,
      refresh_expires_at_ms: null,
      last_refresh: null,
    }));
  };
}

/** 造齐 deps（只 channelAccountsOf 给真读 vault 的实现，其余 vi.fn 占位）。 */
function makeDeps(vault: CredentialVault): ChannelsMethodsDeps {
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
    chAwaitCatalog: vi.fn(async () => ({ entries: [], source: "api", fetched_at: 0, warnings: [], provider: "" })),
    chAwaitQuota: vi.fn(async () => null),
    chCreditsOf: vi.fn(() => ({})),
    chMaybeFetchQuota: vi.fn(() => undefined),
    channelAccountsOf: accountsOfVault(vault),
    checkinAccountsOf: vi.fn(async () => []),
    checkinBaseOf: vi.fn(() => null),
    checkinClaimOne: vi.fn(async () => ({})),
    doRefreshRun: vi.fn(async () => ({})),
    getClientPathsImpl: vi.fn(async () => ({ channels: [] })),
    mergeCatalog: vi.fn(() => 0),
    mergedChannelModels: vi.fn(() => []),
    modelsSourceOf: vi.fn(() => ""),
    probeClientPath: vi.fn(async () => ({})),
    probeProviderModels: vi.fn(async () => ({ ok: false, message: "" })),
    rawStrOf: vi.fn(() => null),
    refreshAccountsOf: vi.fn(async () => []),
    refreshInFlight: new Map(),
    refreshLedger: new Map(),
    refreshRowBase: vi.fn(() => ({})),
    safeExists: vi.fn(() => false),
    serializeReasoningEfforts: vi.fn(() => null),
  };
  return deps as unknown as ChannelsMethodsDeps;
}

/** 每用例独立 vault（账号间互不串味）。 */
function makeCtx(vault: CredentialVault): PanelContext {
  return { vault } as unknown as PanelContext;
}

async function seed(vault: CredentialVault, raw: Record<string, unknown>): Promise<void> {
  await vault.put({
    provider: "trae",
    username: "1118",
    secret: "dummy-secret",
    refreshSecret: "dummy-refresh",
    expiresAt: 1_900_000_000,
    raw,
  });
}

describe("renameChannelAccount：显示名写 raw_json.display_name，身份不动", () => {
  it("改名 → raw.display_name 写入；secret/refresh/expires/其它 raw 键全部保留", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn", nickname: "登录昵称", device_id: "dev-1" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    const r = await methods.renameChannelAccount("trae", "1118", "  我的 Trae 号  ");

    expect(r.ok).toBe(true);
    expect(r.display_name).toBe("我的 Trae 号"); // trim
    const row = await vault.get("trae", "1118");
    expect(row?.raw?.display_name).toBe("我的 Trae 号");
    // 身份与凭据列一个都不许动。
    expect(row?.username).toBe("1118");
    expect(row?.secret).toBe("dummy-secret");
    expect(row?.refreshSecret).toBe("dummy-refresh");
    expect(row?.expiresAt).toBe(1_900_000_000);
    // 其它 raw 键保留。
    expect(row?.raw?.region).toBe("cn");
    expect(row?.raw?.nickname).toBe("登录昵称");
    expect(row?.raw?.device_id).toBe("dev-1");
  });

  it("getChannelAccounts 口径反映 display_name / renamed（label 仍是 username）", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    await methods.renameChannelAccount("trae", "1118", "trae-主力");
    const accounts = await methods.getChannelAccounts("trae");

    expect(accounts[0]?.label).toBe("1118"); // label 语义不变（有代码用它匹配 vault 行）
    expect(accounts[0]?.display_name).toBe("trae-主力");
    expect(accounts[0]?.renamed).toBe(true);
  });

  it("空串 = 清除手动名：raw.display_name 删除，renamed=false，显示回落登录名/昵称", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn", nickname: "登录昵称" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    await methods.renameChannelAccount("trae", "1118", "临时名");
    const r = await methods.renameChannelAccount("trae", "1118", "   "); // 纯空白 = 清
    expect(r.ok).toBe(true);
    expect(r.display_name).toBe("");

    const row = await vault.get("trae", "1118");
    expect(row?.raw?.display_name).toBeUndefined(); // 键被删，不是空串
    const accounts = await methods.getChannelAccounts("trae");
    expect(accounts[0]?.renamed).toBe(false);
    expect(accounts[0]?.display_name).toBe("登录昵称"); // 回落 raw.nickname（不伪造）
  });

  it(">40 字符拒绝；不写库", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    const r = await methods.renameChannelAccount("trae", "1118", "x".repeat(41));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("40");
    expect((await vault.get("trae", "1118"))?.raw?.display_name).toBeUndefined();
  });

  it("换行 / 控制字符拒绝", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    for (const bad of ["a\nb", "a\rb", "a\tb", "a\u0000b", "a\u007fb"]) {
      const r = await methods.renameChannelAccount("trae", "1118", bad);
      expect(r.ok, `应拒绝:${JSON.stringify(bad)}`).toBe(false);
    }
    expect((await vault.get("trae", "1118"))?.raw?.display_name).toBeUndefined();
  });

  it("provider/username 为空或账号不存在 → ok:false", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    expect((await methods.renameChannelAccount("", "1118", "x")).ok).toBe(false);
    expect((await methods.renameChannelAccount("trae", "", "x")).ok).toBe(false);
    const r = await methods.renameChannelAccount("trae", "no-such", "x");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("不存在");
  });

  it("40 字符边界放行", async () => {
    const vault = new CredentialVault(new MemoryCredentialBackend());
    await seed(vault, { region: "cn" });
    const methods = createChannelsMethods(makeCtx(vault), makeDeps(vault));

    const r = await methods.renameChannelAccount("trae", "1118", "y".repeat(40));
    expect(r.ok).toBe(true);
    expect((await vault.get("trae", "1118"))?.raw?.display_name).toBe("y".repeat(40));
  });
});
