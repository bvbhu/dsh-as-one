/**
 * System One 决策模型**不可进聚合模型**（2027-01-01 用户定案：决策模型不作为
 * 聚合模型，设置页单独指定「调用策略」）。
 *
 * 上一版（2026-12-31）曾为「决策聚合模型」放宽过 writeLogicalModel 的「已登记
 * real_model」校验；本轮撤销：
 * - 聚合模型成员必须是**已登记的聊天真实模型**（modelViewOf 命中）；
 * - System One 决策模型有 real_model 行，但 realModelMapOf 过滤非聊天协议 ⇒
 *   modelViewOf 仍为 undefined ⇒ 恢复校验即可挡住；
 * - 决策模型的模型 ID 在「其他供应商」页维护，决策运行时按 provider 的模型 ID
 *   + 调用策略选路（不经过聚合模型档链）。
 */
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
  // 决策 provider 也有 real_model 行（模型 ID 在兼容供应商页维护），但它**不进聊天视图**。
  db.realModel.set({
    provider: "sensenova-decision", model: "sensenova-decision", name: null, supports_vision: 0,
    max_input_tokens: null, max_output_tokens: null, hidden: 0, concurrency: 1,
    supported_reasoning_efforts: null, reasoning_allows_off: null,
  });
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

describe("System One 决策模型不可进聚合模型", () => {
  it("writeLogicalModel 拒绝 systemone 成员（2027-01-01 撤销聚合模型放宽）", async () => {
    const { domain, db } = makeHarness();
    const r = await domain.methods.writeLogicalModel({
      model_name: "decision",
      routing_strategy: "ordered-fallback",
      members: ["sensenova-decision/sensenova-decision"],
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("没有登记");
    expect(db.logicalModel.get("decision")).toBeUndefined();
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

  it("已登记的聊天成员照常可写聚合模型", async () => {
    const { domain, db } = makeHarness({ withChatModel: true });
    const r = await domain.methods.writeLogicalModel({
      model_name: "chat",
      routing_strategy: "random",
      members: ["openai-p/gpt-x"],
    });
    expect(r.ok).toBe(true);
    expect(db.logicalModel.get("chat")?.members).toBe(JSON.stringify([
      { provider: "openai-p", model: "gpt-x" },
    ]));
  });

  it("realModelMapOf 仍把 systemone 过滤掉（聊天选路 / /v1/models / 调度链不变）", () => {
    const { registry, db } = makeHarness({ withChatModel: true });
    const map = realModelMapOf(registry, db);
    const keys = [...map.keys()];
    expect(keys).not.toContain("sensenova-decision/sensenova-decision");
    expect(keys).toContain("openai-p/gpt-x");
    expect(isNonChatProtocol(registry.getProvider("sensenova-decision")?.protocol)).toBe(true);
  });
});
