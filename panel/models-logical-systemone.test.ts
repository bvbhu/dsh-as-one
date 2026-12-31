import { describe, expect, it } from "vitest";
import { openDatabase, type AsOneDatabase } from "@as-one/core/src/db/database.js";
import { ProviderRegistry } from "@as-one/core/src/config/providers.js";
import { isNonChatProtocol } from "@as-one/core/src/config/types.js";
import { snapshotFromDb } from "@as-one/core/src/db/registry-projection.js";
import { realModelMapOf } from "./modelview.js";
import { createModelsDomain } from "./models.js";

interface ProviderRow { id: string; protocol: string; base_url: string | null }

function makeHarness(extra?: { withChatModel?: boolean }) {
  const db: AsOneDatabase = openDatabase(":memory:");
  const regRows: ProviderRow[] = [
    { id: "sensenova-decision", protocol: "systemone", base_url: "https://token.sensenova.cn/sensenova-decision/v1" },
    { id: "typesafe-decision", protocol: "systemone", base_url: "https://api.typesafe.ai/v1" },
  ];
  if (extra?.withChatModel) regRows.push({ id: "openai-p", protocol: "openai", base_url: "http://127.0.0.1:9/v1" });
  const regMap = new Map(regRows.map((p) => [p.id, p]));
  const dbRows = new Map(regRows.map((p) => [p.id, p]));

  db.provider.insert({ id: "sensenova-decision", protocol: "systemone", base_url: "https://token.sensenova.cn/sensenova-decision/v1", env_prefix: null });
  db.provider.insert({ id: "typesafe-decision", protocol: "systemone", base_url: "https://api.typesafe.ai/v1", env_prefix: null });
  if (extra?.withChatModel) {
    db.provider.insert({ id: "openai-p", protocol: "openai", base_url: "http://127.0.0.1:9/v1", env_prefix: null });
    db.realModel.set({
      provider: "openai-p", model: "gpt-x", name: "GPT X", supports_vision: 0,
      max_input_tokens: null, max_output_tokens: null, hidden: 0, concurrency: 1,
      supported_reasoning_efforts: null, reasoning_allows_off: null,
    });
  }
  for (const p of ["sensenova-decision", "typesafe-decision"]) {
    db.credential.insert({ provider: p, username: "u1", secret: "dummy-key", refresh_secret: null, expires_at: null, raw_json: null });
  }

  const { snapshot } = snapshotFromDb(db);
  const registry = ProviderRegistry.fromSnapshot(snapshot, { filePath: "<test>" });

  const ctx = {
    db,
    registry,
    isChannelEnabled: () => true,
    secretPresence: new Map<string, boolean>(),
    vault: { list: async () => [], put: async () => true, remove: async () => false, describe: async () => null, secret: async () => null, secretsFor: async () => new Map() },
    scheduler: { invalidate: () => undefined },
    syncRegistry: () => undefined,
    awaitQuota: async () => undefined,
    health: { get: () => ({ cooldownUntil: 0 }), note: () => undefined },
  } as unknown as Parameters<typeof createModelsDomain>[0];

  const domain = createModelsDomain(ctx, {
    realModelMap: (pid?: string) => realModelMapOf(registry, db, pid),
    modelViewOf: (provider: string, model: string) => realModelMapOf(registry, db, provider).get(`${provider}/${model}`),
    stripMemberFromLogicalModels: () => 0,
    lastStatsDay: () => null,
    accountsWithKeySync: (pid: string) => {
      if (pid.includes("decision")) {
        return [{ credentialRef: `${pid}/u1`, username: "u1", hasKey: true, keyFp: null }];
      }
      return [];
    },
    accountsWithKey: async () => [],
    chAwaitCatalog: async () => ({ provider: "", entries: [], source: "empty", fetched_at: 0 }) as never,
  } as never);

  return { db, registry, domain };
}

describe("聚合模型成员支持 System One 决策模型", () => {
  it("writeLogicalModel 接受 systemone 成员（不依赖 real_model 行），并落库有序成员", async () => {
    const { domain, db } = makeHarness();
    const r = await domain.methods.writeLogicalModel({
      model_name: "decision",
      routing_strategy: "ordered-fallback",
      members: ["sensenova-decision/sensenova-decision", "typesafe-decision/jev-latest"],
    });
    expect(r.ok).toBe(true);
    const row = db.logicalModel.get("decision");
    expect(row?.members).toBe(JSON.stringify([
      { provider: "sensenova-decision", model: "sensenova-decision" },
      { provider: "typesafe-decision", model: "jev-latest" },
    ]));
  });

  it("聊天协议成员仍必须先登记 real_model 行（未登记 → 拒绝）", async () => {
    const { domain } = makeHarness({ withChatModel: false });
    const r = await domain.methods.writeLogicalModel({
      model_name: "bad",
      routing_strategy: "random",
      members: ["openai-p/gpt-x"],
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("没有登记");
  });

  it("混合成员：systemone（无 real_model）+ 已登记 openai 成员都接受", async () => {
    const { domain } = makeHarness({ withChatModel: true });
    const r = await domain.methods.writeLogicalModel({
      model_name: "mixed",
      routing_strategy: "random",
      members: ["sensenova-decision/sensenova-decision", "openai-p/gpt-x"],
    });
    expect(r.ok).toBe(true);
  });

  it("getLogicalModels 展示 systemone 成员（accounts/冷却/视图安全兜底，不崩）", async () => {
    const { domain } = makeHarness();
    await domain.methods.writeLogicalModel({
      model_name: "decision",
      routing_strategy: "ordered-fallback",
      members: ["sensenova-decision/sensenova-decision"],
    });
    const groups = await domain.methods.getLogicalModels();
    const g = groups.find((x) => x.model === "decision");
    expect(g).toBeDefined();
    expect(g?.members).toEqual(["sensenova-decision/sensenova-decision"]);
    expect(g?.deployments).toHaveLength(1);
    const d = g!.deployments[0]!;
    expect(d.provider).toBe("sensenova-decision");
    expect(d.model).toBe("sensenova-decision");
    expect(d.real_model_id).toBe("sensenova-decision/sensenova-decision");
    expect(d.endpoint_count).toBe(1);
    expect(d.accounts).toHaveLength(1);
    expect(d.accounts[0]?.username).toBe("u1");
    expect(d.supports_vision).toBeNull();
    expect(d.supported_reasoning_efforts).toBeNull();
  });

  it("realModelMapOf 仍把 systemone 过滤掉（聊天选路 / /v1/models / 调度链不变）", () => {
    const { registry, db } = makeHarness({ withChatModel: true });
    const map = realModelMapOf(registry, db);
    const keys = [...map.keys()];
    expect(keys).not.toContain("sensenova-decision/sensenova-decision");
    expect(keys).not.toContain("typesafe-decision/jev-latest");
    expect(keys).toContain("openai-p/gpt-x");
    expect(isNonChatProtocol(registry.getProvider("sensenova-decision")?.protocol)).toBe(true);
  });
});
