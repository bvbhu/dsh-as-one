/**
 * System One 决策模型协议（2026-12-31）的「绝不进聊天选路」回归。
 *
 * 即使有人把 `protocol = systemone` 的 provider 连同 real_model / 凭据都写进库，
 * 调度、模型选择器、/v1/models 清单与 fetchModels 都必须忽略它 ——
 * System One 只供 browser_task 的决策模型（browser.decision.provider）使用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_PROTOCOLS, isNonChatProtocol } from "@as-one/core/src/config/types.js";
import { openDatabase, type AsOneDatabase } from "@as-one/core/src/db/database.js";
import { snapshotFromDb } from "@as-one/core/src/db/registry-projection.js";
import { ProviderRegistry } from "@as-one/core/src/config/providers.js";
import { AppSchedulerRepo, type RepoEnv } from "../src/repo.js";
import { listModelEntries } from "../panel/modelcatalog.js";
import { realModelMapOf } from "../panel/modelview.js";
import { createChannelsMethods, type ChannelsMethodsDeps } from "../panel/channels-methods.js";

let db: AsOneDatabase;
let registry: ProviderRegistry;

beforeEach(() => {
  db = openDatabase(":memory:");
  // 一个正常聊天 provider + 一个 System One 决策 provider（都带 real_model 和凭据）。
  db.provider.insert({ id: "chat-p", protocol: "openai", base_url: "https://chat.example.invalid/v1" });
  db.provider.insert({ id: "sensenova-decision", protocol: "systemone", base_url: "https://token.sensenova.cn/sensenova-decision/v1" });
  for (const provider of ["chat-p", "sensenova-decision"]) {
    db.realModel.set({
      provider,
      model: "m1",
      name: null,
      supports_vision: 0,
      max_input_tokens: null,
      max_output_tokens: null,
      hidden: 0,
      concurrency: 1,
      supported_reasoning_efforts: null,
      reasoning_allows_off: null,
    });
    db.credential.insert({
      provider,
      username: "u1",
      secret: "dummy-secret",
      refresh_secret: null,
      expires_at: null,
      raw_json: null,
    });
  }
  // 聚合模型同时含正常成员和 systemone 成员：调度链只能展开正常成员。
  db.logicalModel.insert({
    name: "auto",
    strategy: "random",
    members: JSON.stringify([
      { provider: "chat-p", model: "m1" },
      { provider: "sensenova-decision", model: "m1" },
    ]),
  });
  const { snapshot } = snapshotFromDb(db);
  registry = ProviderRegistry.fromSnapshot(snapshot, { filePath: "<test>" });
});

afterEach(() => {
  db.close();
});

describe("System One 协议不进聊天选路", () => {
  it("协议白名单含 systemone，且标记为非聊天协议", () => {
    expect(PROVIDER_PROTOCOLS).toContain("systemone");
    expect(isNonChatProtocol("systemone")).toBe(true);
    expect(registry.getProvider("sensenova-decision")?.protocol).toBe("systemone");
  });

  it("调度链：即使有 real_model 与凭据，systemone provider 也不产生任何 endpoint", () => {
    const env: RepoEnv = {
      hasSecret: () => true,
      isAccountEnabled: () => true,
      isChannelEnabled: () => true,
    };
    const repo = new AppSchedulerRepo(db, registry, env);
    // 普通 provider 可展开；systemone 恒空（直连与聚合两条路径都挡住）。
    expect(repo.directChain("chat-p/m1")).toHaveLength(1);
    expect(repo.directChain("sensenova-decision/m1")).toEqual([]);
    expect(repo.endpointChain("auto").map((row) => (row as unknown as { endpoint: { provider: string } }).endpoint.provider)).toEqual(["chat-p"]);
  });

  it("模型选择器（listModelEntries）与 realModelMapOf 忽略 systemone", () => {
    const ids = listModelEntries(registry, db, new Set(["chat-p", "sensenova-decision"])).map((e) => e.id);
    expect(ids).not.toContain("sensenova-decision/m1");
    expect(ids).toContain("chat-p/m1");
    const map = realModelMapOf(registry, db);
    expect([...map.keys()]).toEqual(["chat-p/m1"]);
  });

  it("fetchModels 对 systemone 禁用目录拉取，不探测 /models", async () => {
    const probe = vi.fn(async () => ({ ok: true, entries: [], message: "" }));
    const deps = {
      chQuotaCache: new Map(),
      realModelMap: vi.fn(() => new Map()),
      modelViewOf: vi.fn(() => undefined),
      stripMemberFromLogicalModels: vi.fn(() => 0),
      accountsWithKey: vi.fn(async () => []),
      autoAdoptTrae: vi.fn(async () => ""),
      catalogCooldownStateOf: vi.fn(() => ({})),
      catalogFetchedAt: new Map(),
      catalogRows: new Map(),
      chAwaitCatalog: vi.fn(async () => null),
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
      probeProviderModels: probe,
      rawStrOf: vi.fn(() => null),
      refreshAccountsOf: vi.fn(async () => []),
      refreshInFlight: new Map(),
      refreshLedger: new Map(),
      refreshRowBase: vi.fn(() => ({})),
      safeExists: vi.fn(() => false),
      serializeReasoningEfforts: vi.fn(() => null),
    } as unknown as ChannelsMethodsDeps;
    const ctx = { db, registry } as unknown as Parameters<typeof createChannelsMethods>[0];
    const methods = createChannelsMethods(ctx, deps);
    const res = await methods.fetchModels("sensenova-decision");
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain("决策模型专用协议");
    expect(probe).not.toHaveBeenCalled();
  });
});
