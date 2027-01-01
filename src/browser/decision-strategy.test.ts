/**
 * 决策模型运行时（2027-01-01 用户定案）：System One provider 的模型 ID + 调用策略，
 * 不再依赖聊天逻辑模型。覆盖配置、来源排序与回落、端点冷却记账和客户端 failover。
 * 全部在 node 环境，vault / provider 列表 / health / fetch 全部替身，不发真实网络。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialSummary } from "@as-one/core/src/config/types.js";
import { endpointIdOf } from "@as-one/core/src/scheduler/engine.js";
import { BROWSER_SETTING_KEYS, DECISION_PRESETS, DECISION_STRATEGIES, readBrowserConfig } from "./config.js";
import {
  DECISION_DEFAULT_MODEL,
  DECISION_DEFAULT_PROVIDER,
  decisionCooldownSeconds,
  legacyDecisionModel,
  markDecisionSourceFailed,
  markDecisionSourceOk,
  orderDecisionModels,
  orderDecisionSources,
  resolveDecisionSource,
  resolveDecisionSources,
  type DecisionHealthPort,
  type DecisionProviderDeps,
  type DecisionSource,
} from "./credentials.js";
import { createDecisionClient, DecisionError } from "./decision-client.js";

const NOW = 1_800_000_000;
const ORIGIN = "http://127.0.0.1:9";
const SINGLE = { endpoint: `${ORIGIN}/legacy/systemone`, model: "legacy-model", keys: ["SINGLE-DUMMY"] };
const ASK_ARGS = { state: "页面已加载", questions: { done: { type: "noul", instructions: "x", criteria: {} } } };

const PROVIDERS: Record<string, { id: string; protocol: string; baseUrl: string }> = {
  "sensenova-decision": { id: "sensenova-decision", protocol: "systemone", baseUrl: `${ORIGIN}/sensenova/v1` },
  "typesafe-decision": { id: "typesafe-decision", protocol: "systemone", baseUrl: `${ORIGIN}/typesafe/v1` },
  "openai-p": { id: "openai-p", protocol: "openai", baseUrl: `${ORIGIN}/chat/v1` },
};

type ModelIds = string[];
type Secrets = Record<string, Array<{ username: string; secret: string }>>;

function makeConfig(table: Record<string, string> = {}): ReturnType<typeof readBrowserConfig> {
  return readBrowserConfig((k) => table[k] ?? null);
}

function makeHealth() {
  const records = new Map<string, { cooldownUntil: number; lastError: string }>();
  const health = {
    records,
    get: vi.fn((id: string) => records.get(id)),
    note: vi.fn((id: string, opts: { ok: boolean; error?: string; until?: number | null; now?: number; kind?: string; status?: number; provider?: string }) => {
      if (opts.ok) {
        records.delete(id);
        return { cooldownUntil: 0 };
      }
      const rec = { cooldownUntil: Number(opts.until ?? 0), lastError: opts.error ?? "" };
      records.set(id, rec);
      return rec;
    }),
  } satisfies DecisionHealthPort & { records: Map<string, { cooldownUntil: number; lastError: string }> };
  return health;
}

function makeVault(secrets: Secrets = { "sensenova-decision": [{ username: "u1", secret: "SEN-DUMMY-1\nSEN-DUMMY-2" }] }) {
  return {
    // 决策来源只消费列表的用户名；其余元数据保持真实 CredentialSummary 的结构，密钥不进列表。
    list: vi.fn(async (pid: string) => (secrets[pid] ?? []).map((s): CredentialSummary => ({
      provider: pid,
      username: s.username,
      key: `${pid}/${s.username}`,
      expiresAt: null,
      raw: {},
    }))),
    secret: vi.fn(async (pid: string, u: string) => secrets[pid]?.find((s) => s.username === u)?.secret ?? ""),
  };
}

function makeDeps(opts: { models?: ModelIds | null; secrets?: Secrets; health?: DecisionHealthPort } = {}) {
  // models: null = 不提供 listModels（旧宿主）；未传 = 默认三模型。
  const models = opts.models === null ? undefined : (opts.models ?? ["m1", "m2", "m3"]);
  const vault = makeVault(opts.secrets);
  const deps: DecisionProviderDeps = {
    getProvider: vi.fn((id: string) => PROVIDERS[id] ?? null),
    vault,
    listModels: models === undefined ? undefined : vi.fn((_pid: string) => models),
    health: opts.health,
  };
  return { deps, vault };
}

function source(model: string): DecisionSource {
  return {
    providerId: "sensenova-decision",
    endpoint: `${ORIGIN}/sensenova/v1/systemone`,
    model,
    keys: ["SOURCE-DUMMY"],
    endpointIds: [endpointIdOf("sensenova-decision", model, "u1")],
  };
}

function sourceKey(src: DecisionSource): string {
  return endpointIdOf(src.providerId, src.model, "u1");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser.decision.strategy 与兼容单模型配置", () => {
  it("策略读取默认 ordered，支持 round-robin / random，非法和空值归为 ordered", () => {
    expect(BROWSER_SETTING_KEYS.decisionStrategy).toBe("browser.decision.strategy");
    expect(BROWSER_SETTING_KEYS).not.toHaveProperty("decisionLogicalModel");
    expect(DECISION_STRATEGIES).toEqual(["ordered", "round-robin", "random"]);
    expect(makeConfig().decision.strategy).toBe("ordered");
    for (const strategy of DECISION_STRATEGIES) {
      expect(makeConfig({ [BROWSER_SETTING_KEYS.decisionStrategy]: ` ${strategy} ` }).decision.strategy).toBe(strategy);
    }
    for (const value of ["", "  ", "ROUND-ROBIN", "unknown", "ordered random"]) {
      expect(makeConfig({ [BROWSER_SETTING_KEYS.decisionStrategy]: value }).decision.strategy, value).toBe("ordered");
    }
  });

  it("legacyDecisionModel 优先设置值，空白回退当前 preset，最后回退常量", () => {
    expect(DECISION_DEFAULT_PROVIDER).toBe("sensenova-decision");
    expect(DECISION_DEFAULT_MODEL).toBe("sensenova-decision");
    const explicit = makeConfig({ [BROWSER_SETTING_KEYS.decisionModel]: " custom-model " });
    const cfg = { ...explicit, decision: { ...explicit.decision, preset: "custom" as const } };
    expect(legacyDecisionModel(cfg)).toBe("custom-model");
    expect(legacyDecisionModel(makeConfig({ [BROWSER_SETTING_KEYS.decisionPreset]: "custom" }))).toBe(DECISION_DEFAULT_MODEL);
    for (const preset of ["sensenova", "typesafe", "aliyun"] as const) {
      const fromPreset = makeConfig({ [BROWSER_SETTING_KEYS.decisionPreset]: preset });
      expect(legacyDecisionModel(fromPreset)).toBe(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.decisionPreset ? preset : null).decision.model);
      expect(legacyDecisionModel({ ...fromPreset, decision: { ...fromPreset.decision, model: "  " } })).toBe(fromPreset.decision.model);
    }
  });
});

describe("决策档链：跨全部 System One provider 列出所有决策模型（2027-01-01 用户定案）", () => {
  function chainDeps(): DecisionProviderDeps {
    const vault = makeVault({
      "sensenova-decision": [{ username: "u1", secret: "SEN-DUMMY" }],
      "typesafe-decision": [{ username: "u2", secret: "TYPE-DUMMY" }],
    });
    const modelsByProvider: Record<string, string[]> = {
      "sensenova-decision": ["m1", "m2"],
      "typesafe-decision": ["t1"],
    };
    return {
      getProvider: vi.fn((id: string) => PROVIDERS[id] ?? null),
      vault,
      listModels: vi.fn((pid: string) => modelsByProvider[pid] ?? []),
      listSystemOneProviders: () => [PROVIDERS["sensenova-decision"]!, PROVIDERS["typesafe-decision"]!, PROVIDERS["openai-p"]!],
    };
  }

  it("orderDecisionModels：空档链保留全部；非空按档链筛选定序并忽略失效条目", () => {
    const candidates = [
      { providerId: "a", model: "m1" },
      { providerId: "b", model: "m2" },
      { providerId: "a", model: "m3" },
    ];
    expect(orderDecisionModels(candidates, []).map((c) => `${c.providerId}/${c.model}`)).toEqual(["a/m1", "b/m2", "a/m3"]);
    expect(orderDecisionModels(candidates, ["a/m3", "gone/x", "b/m2"]).map((c) => `${c.providerId}/${c.model}`)).toEqual(["a/m3", "b/m2"]);
  });

  it("空档链 = 全部 System One provider 的模型按目录顺序，各带自己的端点与 key", async () => {
    const plan = await resolveDecisionSources(makeConfig(), chainDeps());
    expect(plan.sources.map((s) => `${s.providerId}/${s.model}`)).toEqual([
      "sensenova-decision/m1",
      "sensenova-decision/m2",
      "typesafe-decision/t1",
    ]);
    expect(plan.sources[2]?.endpoint).toBe(`${ORIGIN}/typesafe/v1/systemone`);
    expect(plan.sources[2]?.keys).toEqual(["TYPE-DUMMY"]);
  });

  it("档链筛选并定序；未入链模型不参与", async () => {
    const cfg = makeConfig({
      [BROWSER_SETTING_KEYS.decisionChain]: JSON.stringify(["typesafe-decision/t1", "sensenova-decision/m2"]),
    });
    const plan = await resolveDecisionSources(cfg, chainDeps());
    expect(plan.sources.map((s) => `${s.providerId}/${s.model}`)).toEqual([
      "typesafe-decision/t1",
      "sensenova-decision/m2",
    ]);
  });
});

describe("orderDecisionSources：有序 / 轮换 / 随机排列", () => {
  it("ordered 保序，不修改入参；库序变化也按输入顺序调用", () => {
    const ordered = [source("m1"), source("m2"), source("m3")];
    const snapshot = [...ordered];
    for (const list of [ordered, [ordered[2]!, ordered[0]!, ordered[1]!]]) {
      const out = orderDecisionSources(list, "ordered", { rotation: { counter: 7 } });
      expect(out).toEqual(list);
      expect(out).not.toBe(list);
      for (let i = 0; i < out.length; i += 1) expect(out[i]).toBe(list[i]);
    }
    expect(ordered).toEqual(snapshot);
  });

  it("round-robin 用共享计数器轮换起始项，逐次回绕且不改入参", () => {
    const sources = [source("m1"), source("m2"), source("m3")];
    const snapshot = [...sources];
    const rotation = { counter: 0 };
    const results: string[][] = [];
    for (let call = 0; call < 7; call += 1) {
      results.push(orderDecisionSources(sources, "round-robin", { rotation }).map((s) => s.model));
    }
    expect(results).toEqual([
      ["m1", "m2", "m3"],
      ["m2", "m3", "m1"],
      ["m3", "m1", "m2"],
      ["m1", "m2", "m3"],
      ["m2", "m3", "m1"],
      ["m3", "m1", "m2"],
      ["m1", "m2", "m3"],
    ]);
    expect(rotation.counter).toBe(7);
    expect(sources).toEqual(snapshot);
    for (const ids of results) {
      expect(ids).toHaveLength(sources.length);
      expect(new Set(ids)).toEqual(new Set(sources.map((s) => s.model)));
    }
    const negative = { counter: -4 };
    expect(orderDecisionSources(sources, "round-robin", { rotation: negative }).map((s) => s.model)).toEqual(["m3", "m1", "m2"]);
    expect(negative.counter).toBe(-3);
  });

  it("round-robin 独立调用默认从首位开始；不足两个来源时不消耗计数器", () => {
    const sources = [source("m1"), source("m2"), source("m3")];
    expect(orderDecisionSources(sources, "round-robin").map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
    expect(orderDecisionSources(sources, "round-robin").map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
    const rotation = { counter: 2 };
    expect(orderDecisionSources([], "round-robin", { rotation })).toEqual([]);
    expect(orderDecisionSources([sources[0]!], "round-robin", { rotation })).toEqual([sources[0]]);
    expect(rotation.counter).toBe(2);
  });

  it("random 通过注入随机数确定性重排，输出是同一组元素且不改入参", () => {
    const sources = [source("m1"), source("m2"), source("m3")];
    const snapshot = [...sources];
    const randoms = [0.49, 0.99];
    const random = vi.fn(() => randoms.shift()!);
    const out = orderDecisionSources(sources, "random", { random });
    // Fisher–Yates：i=2 用 j=1 → [m1,m3,m2]；i=1 用 j=1 → 不变。
    expect(out.map((s) => s.model)).toEqual(["m1", "m3", "m2"]);
    expect(new Set(out.map(sourceKey))).toEqual(new Set(sources.map(sourceKey)));
    expect(out.map(sourceKey).sort()).toEqual(snapshot.map(sourceKey).sort());
    expect(out).toHaveLength(snapshot.length);
    expect(out[0]).toBe(sources[0]);
    expect(out[1]).toBe(sources[2]);
    expect(out[2]).toBe(sources[1]);
    expect(random).toHaveBeenCalledTimes(sources.length - 1);
    expect(sources).toEqual(snapshot);
    expect(orderDecisionSources(sources, "random", { random: () => 0.9999999 }).map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
  });
});

describe("resolveDecisionSources：provider 模型与回落（mock 依赖，不发网络）", () => {
  it("按 provider 模型列表生成来源，保持顺序、base_url+/systemone 和 vault key 归属", async () => {
    const health = makeHealth();
    const { deps, vault } = makeDeps({
      health,
      secrets: {
        "sensenova-decision": [
          { username: "u1", secret: "SEN-DUMMY-1\nSEN-DUMMY-2" },
          { username: "u2", secret: "SEN-DUMMY-3,SEN-DUMMY-1" },
          { username: "empty", secret: "  " },
        ],
        "typesafe-decision": [{ username: "t1", secret: "TS-DUMMY" }],
      },
    });
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected real network request"); }));
    const plan = await resolveDecisionSources(makeConfig(), deps, { nowSec: NOW });
    expect(plan.strategy).toBe("ordered");
    expect(plan.providerId).toBe("sensenova-decision");
    expect(plan.legacyFallback).toBe(false);
    expect(plan.skipped).toEqual([]);
    expect(plan.warnings).toEqual([]);
    expect(plan.sources.map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
    const usernames = ["u1", "u2"];
    const ids = ["m1", "m2", "m3"].map((model) => usernames.map((u) => endpointIdOf("sensenova-decision", model, u)));
    for (const [index, src] of plan.sources.entries()) {
      expect(src).toEqual({
        providerId: "sensenova-decision",
        endpoint: `${PROVIDERS["sensenova-decision"]!.baseUrl}/systemone`,
        model: `m${index + 1}`,
        keys: ["SEN-DUMMY-1", "SEN-DUMMY-2", "SEN-DUMMY-3"],
        endpointIds: ids[index],
      });
    }
    expect(deps.listModels).toHaveBeenCalledTimes(1);
    expect(deps.listModels).toHaveBeenCalledWith("sensenova-decision");
    expect(deps.getProvider).toHaveBeenCalledWith("sensenova-decision");
    expect(vault.list).toHaveBeenCalledWith("sensenova-decision");
    expect(vault.list).not.toHaveBeenCalledWith("typesafe-decision");
    expect(vault.secret).toHaveBeenCalledTimes(3);
    expect(health.note).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("空 provider 用 sensenova-decision，不探测其它 provider；provider 的 URL 已带尾斜杠或 /systemone 不重复拼", async () => {
    for (const baseUrl of [`${ORIGIN}/sensenova/v1/systemone/`, `${ORIGIN}/sensenova/v1/`]) {
      const { deps } = makeDeps({ models: ["m1"] });
      deps.getProvider = vi.fn((id) => {
        const found = PROVIDERS[id] ?? null;
        return found ? { ...found, baseUrl } : null;
      });
      const plan = await resolveDecisionSources(makeConfig({ [BROWSER_SETTING_KEYS.decisionProvider]: "  " }), deps);
      expect(plan.providerId).toBe("sensenova-decision");
      expect(plan.sources).toHaveLength(1);
      expect(plan.sources[0]?.endpoint).toBe(`${ORIGIN}/sensenova/v1/systemone`);
      expect(plan.sources[0]?.model).toBe("m1");
      expect(plan.warnings).toEqual([]);
      expect(deps.getProvider).toHaveBeenCalledTimes(1);
      expect(deps.listModels).toHaveBeenCalledWith("sensenova-decision");
    }
  });

  it("没有模型行 / 未提供 listModels 时回落单模型，keys 仍按归一后的 provider 读取", async () => {
    const modelSets: Array<ModelIds | null> = [[], ["", "  "], null];
    for (const models of modelSets) {
      const { deps } = makeDeps({ models, secrets: {
        "sensenova-decision": [{ username: "u1", secret: "SEN-DUMMY" }],
        "typesafe-decision": [{ username: "t1", secret: "TS-DUMMY" }],
      } });
      const cfg = makeConfig({ [BROWSER_SETTING_KEYS.decisionModel]: " legacy-model " });
      const plan = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
      expect(plan.legacyFallback).toBe(true);
      expect(plan.providerId).toBe("sensenova-decision");
      expect(plan.sources).toEqual([{
        providerId: "sensenova-decision",
        endpoint: `${ORIGIN}/sensenova/v1/systemone`,
        model: "legacy-model",
        keys: ["SEN-DUMMY"],
        endpointIds: [endpointIdOf("sensenova-decision", "legacy-model", "u1")],
      }]);
      expect(plan.skipped).toEqual([]);
      expect(plan.warnings).toEqual([]);
    }
  });

  it("provider 不存在仍列模型，回落到当前 preset 端点并告警；显式 endpoint 不被覆盖", async () => {
  const cfg = makeConfig({
      [BROWSER_SETTING_KEYS.decisionProvider]: "missing-p",
      [BROWSER_SETTING_KEYS.decisionPreset]: "typesafe",
      [BROWSER_SETTING_KEYS.decisionEndpoint]: "",
    });
    // 显式空串保留旧行为：清空端点设置后可回落 preset endpoint，而非使用 DEFAULT_CONFIG.endpoint。
    expect(cfg.decision.presetEndpoint).toBe(DECISION_PRESETS.typesafe.endpoint);
    expect(cfg.decision.endpoint).toBe("");
    const { deps, vault } = makeDeps({ models: ["m1", "m2", "m3"], secrets: { "missing-p": [{ username: "u1", secret: "MISSING-DUMMY" }] } });
    const plan = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
    expect(plan.providerId).toBe("missing-p");
    expect(plan.legacyFallback).toBe(false);
    expect(plan.sources.map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
    expect(plan.sources.every((s) => s.endpoint === cfg.decision.presetEndpoint)).toBe(true);
    expect(plan.sources.every((s) => s.providerId === "missing-p" && s.keys.join() === "MISSING-DUMMY")).toBe(true);
    expect(plan.sources.every((s) => s.endpointIds?.length === 1)).toBe(true);
    expect(deps.listModels).toHaveBeenCalledWith("missing-p");
    expect(vault.list).toHaveBeenCalledWith("missing-p");
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("missing-p");
    expect(plan.warnings[0]).toContain("不存在");
    expect(plan.warnings[0]).toContain(cfg.decision.presetEndpoint);
    expect(JSON.stringify(plan.warnings)).not.toContain("MISSING-DUMMY");
    const explicit = `${ORIGIN}/override/systemone`;
    const withExplicit = await resolveDecisionSources(
      makeConfig({ [BROWSER_SETTING_KEYS.decisionProvider]: "missing-p", [BROWSER_SETTING_KEYS.decisionEndpoint]: ` ${explicit} ` }),
      deps,
      { nowSec: NOW },
    );
    expect(withExplicit.sources.every((s) => s.endpoint === explicit)).toBe(true);
    expect(withExplicit.warnings).toHaveLength(1);
    expect(withExplicit.warnings[0]).toContain("不存在");
    expect(withExplicit.warnings[0]).toContain(explicit);
  });

  it("provider 的 base_url 为空也回落 preset 端点，且与显式 endpoint 的优先级不同", async () => {
    const { deps } = makeDeps({ models: ["m1"], secrets: { "no-url": [{ username: "n1", secret: "NOURL-DUMMY" }] } });
    deps.getProvider = vi.fn((id) => ({ id, protocol: "systemone", baseUrl: "  " }));
    const cfg = makeConfig({
      [BROWSER_SETTING_KEYS.decisionProvider]: "no-url",
      [BROWSER_SETTING_KEYS.decisionPreset]: "typesafe",
      [BROWSER_SETTING_KEYS.decisionEndpoint]: "",
    });
    const fallback = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
    expect(fallback.sources[0]?.endpoint).toBe(cfg.decision.presetEndpoint);
    expect(fallback.sources[0]?.endpoint).toBe(DECISION_PRESETS.typesafe.endpoint);
    expect(fallback.warnings).toHaveLength(1);
    expect(fallback.warnings[0]).toContain("no-url");
    expect(fallback.warnings[0]).toContain("无 base_url");
    expect(fallback.warnings[0]).toContain(cfg.decision.presetEndpoint);
    const explicit = `${ORIGIN}/override/systemone`;
    const override = await resolveDecisionSources(makeConfig({
      [BROWSER_SETTING_KEYS.decisionProvider]: "no-url",
      [BROWSER_SETTING_KEYS.decisionEndpoint]: explicit,
    }), deps, { nowSec: NOW });
    expect(override.sources[0]?.endpoint).toBe(explicit);
    expect(override.warnings).toEqual([]);
  });

  it("vault 无 key 或列表不可用时不伪造来源，只按所选 provider 告警", async () => {
    const blank: Secrets[] = [{}, { "sensenova-decision": [{ username: "u1", secret: "  " }] }];
    for (const secrets of blank) {
      const { deps } = makeDeps({ secrets });
      const plan = await resolveDecisionSources(makeConfig(), deps, { nowSec: NOW });
      expect(plan.sources).toEqual([]);
      expect(plan.providerId).toBe("sensenova-decision");
      expect(plan.legacyFallback).toBe(false);
      expect(plan.warnings).toHaveLength(1);
      expect(plan.warnings[0]).toContain("sensenova-decision");
      expect(plan.warnings[0]).toContain("vault 为空");
      expect(plan.skipped).toEqual([]);
    }
    const { deps } = makeDeps();
    deps.vault.list = vi.fn(async () => { throw new Error("vault unavailable"); });
    const failed = await resolveDecisionSources(makeConfig(), deps, { nowSec: NOW });
    expect(failed.sources).toEqual([]);
    expect(failed.warnings[0]).toContain("vault 为空");
    expect(deps.vault.secret).not.toHaveBeenCalled();
  });

  it("模型全端点冷却才跳过；部分账号或部分模型可用时保留，冷却到期恢复", async () => {
    const secrets = {
      "sensenova-decision": [
        { username: "u1", secret: "SEN-DUMMY-1" },
        { username: "u2", secret: "SEN-DUMMY-2" },
        { username: "empty", secret: " " },
      ],
    };
    const health = makeHealth();
    const { deps } = makeDeps({ health, secrets });
    const cfg = makeConfig({ [BROWSER_SETTING_KEYS.decisionModel]: "legacy-model" });
    const cool = (model: string, until: number, usernames = ["u1", "u2"]) => {
      for (const u of usernames) {
        health.records.set(endpointIdOf("sensenova-decision", model, u), { cooldownUntil: until, lastError: "HTTP 429" });
      }
    };
    cool("m1", NOW + 600);
    cool("m3", NOW - 1);
    const partial = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
    expect(partial.legacyFallback).toBe(false);
    expect(partial.sources.map((s) => s.model)).toEqual(["m2", "m3"]);
    expect(partial.skipped).toEqual([{ provider: "sensenova-decision", model: "m1", reason: "全部端点冷却中" }]);
    expect(partial.warnings).toEqual([]);
    expect(partial.sources[0]?.endpointIds).toEqual([
      endpointIdOf("sensenova-decision", "m2", "u1"),
      endpointIdOf("sensenova-decision", "m2", "u2"),
    ]);
    expect(JSON.stringify({ skipped: partial.skipped, warnings: partial.warnings })).not.toContain("SEN-DUMMY");

    cool("m2", NOW + 60, ["u1"]);
    const partialAccount = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
    expect(partialAccount.sources.map((s) => s.model)).toEqual(["m2", "m3"]);
    expect(partialAccount.skipped.map((s) => s.model)).toEqual(["m1"]);

    cool("m2", NOW + 60);
    const onlyLast = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
    expect(onlyLast.sources.map((s) => s.model)).toEqual(["m3"]);
    expect(onlyLast.skipped.map((s) => s.model)).toEqual(["m1", "m2"]);
    expect(onlyLast.legacyFallback).toBe(false);

    cool("m3", NOW + 60);
    const allCool = await resolveDecisionSources(cfg, deps, { nowSec: NOW });
    expect(allCool.legacyFallback).toBe(true);
    expect(allCool.sources).toHaveLength(1);
    expect(allCool.sources[0]).toEqual({
      providerId: "sensenova-decision",
      endpoint: `${PROVIDERS["sensenova-decision"]!.baseUrl}/systemone`,
      model: cfg.decision.model,
      keys: ["SEN-DUMMY-1", "SEN-DUMMY-2"],
      endpointIds: [endpointIdOf("sensenova-decision", cfg.decision.model, "u1"), endpointIdOf("sensenova-decision", cfg.decision.model, "u2")],
    });
    expect(allCool.skipped.map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
    expect(allCool.warnings).toHaveLength(1);
    expect(allCool.warnings[0]).toContain("都在冷却中");
    expect(allCool.warnings[0]).toContain("m1、m2、m3");
    expect(allCool.warnings[0]).toContain(cfg.decision.model);
    expect(JSON.stringify(allCool.warnings)).not.toContain("SEN-DUMMY");
    expect(health.records.get(endpointIdOf("sensenova-decision", cfg.decision.model, "u1"))).toBeUndefined();

    // 冷却到期：60s 的 m2/m3 先恢复，600s 的 m1 仍被跳过。
    const later = await resolveDecisionSources(cfg, deps, { nowSec: NOW + 599 });
    expect(later.legacyFallback).toBe(false);
    expect(later.sources.map((s) => s.model)).toEqual(["m2", "m3"]);
    expect(later.skipped.map((s) => s.model)).toEqual(["m1"]);
    // until 严格大于 nowSec 才算冷却中；到点即恢复。
    const restarted = await resolveDecisionSources(cfg, deps, { nowSec: NOW + 600 });
    expect(restarted.sources.map((s) => s.model)).toEqual(["m1", "m2", "m3"]);
    expect(restarted.skipped).toEqual([]);
  });

  it("round-robin 在同一次 resolve 间共享计数器，冷却跳过后仍按剩余来源数回绕；random 用注入函数", async () => {
    const health = makeHealth();
    const { deps } = makeDeps({ health, models: ["m1", "m2", "m3"] });
    const cfg = makeConfig({ [BROWSER_SETTING_KEYS.decisionStrategy]: "round-robin" });
    const rotation = { counter: 0 };
    const calls: string[][] = [];
    for (let i = 0; i < 4; i += 1) {
      const plan = await resolveDecisionSources(cfg, deps, { nowSec: NOW, rotation });
      calls.push(plan.sources.map((s) => s.model));
      expect(plan.sources.map((s) => s.model)).toEqual(
        orderDecisionSources(["m1", "m2", "m3"].map(source), "round-robin", { rotation: { counter: i } }).map((s) => s.model),
      );
    }
    expect(calls).toEqual([["m1", "m2", "m3"], ["m2", "m3", "m1"], ["m3", "m1", "m2"], ["m1", "m2", "m3"]]);
    expect(rotation.counter).toBe(4);
    health.records.set(endpointIdOf("sensenova-decision", "m2", "u1"), { cooldownUntil: NOW + 60, lastError: "HTTP 401" });
    const partial = await resolveDecisionSources(cfg, deps, { nowSec: NOW, rotation });
    expect(partial.sources.map((s) => s.model)).toEqual(["m1", "m3"]);
    expect(partial.skipped.map((s) => s.model)).toEqual(["m2"]);
    expect(rotation.counter).toBe(5);

    const random = vi.fn(() => 0.49);
    const shuffled = await resolveDecisionSources(
      makeConfig({ [BROWSER_SETTING_KEYS.decisionStrategy]: "random" }),
      deps,
      { nowSec: NOW, random },
    );
    expect(shuffled.strategy).toBe("random");
    // m2 仍在冷却 → 只剩 [m1, m3] 参与洗牌；0.49 → 交换两位。
    expect(shuffled.sources.map((s) => s.model)).toEqual(["m3", "m1"]);
    expect(random).toHaveBeenCalledTimes(1);
  });

  it("兼容单 provider 解析不依赖模型列表；空 provider 仍能取到 vault", async () => {
    const { deps } = makeDeps({ models: undefined });
    const cfg = makeConfig({ [BROWSER_SETTING_KEYS.decisionModel]: "legacy-model" });
    expect(await resolveDecisionSource(cfg, deps)).toEqual({
      providerId: "sensenova-decision",
      endpoint: `${ORIGIN}/sensenova/v1/systemone`,
      model: "legacy-model",
      keys: ["SEN-DUMMY-1", "SEN-DUMMY-2"],
    });
    expect(deps.listModels).not.toHaveBeenCalled();
  });
});

describe("决策失败冷却记账", () => {
  it("401/403/429 → 600s，其它状态或未给状态 → 60s", () => {
    for (const status of [401, 403, 429]) expect(decisionCooldownSeconds({ status })).toBe(600);
    for (const status of [0, 400, 404, 408, 500, 502, 503, 504]) expect(decisionCooldownSeconds({ status })).toBe(60);
    expect(decisionCooldownSeconds({})).toBe(60);
  });

  it("失败写 health.note 的元数据从调用方给 nowSec 起算，只记每个模型端点且错误不含 key", () => {
    const health = makeHealth();
    const src = source("m1");
    src.endpointIds!.push(endpointIdOf(src.providerId, src.model, "u2"));
    const failure = new DecisionError("HTTP", "决策接口返回 HTTP 429", { status: 429 });
    markDecisionSourceFailed(health, src, failure, NOW);
    expect(health.note).toHaveBeenCalledTimes(2);
    for (const id of src.endpointIds!) {
      expect(health.note).toHaveBeenCalledWith(id, {
        ok: false,
        error: "HTTP: 决策接口返回 HTTP 429",
        kind: "decision",
        status: 429,
        until: NOW + 600,
        now: NOW,
        provider: src.providerId,
      });
    }
    expect(JSON.stringify(health.note.mock.calls)).not.toContain("SOURCE-DUMMY");
    const before = health.note.mock.calls.length;
    markDecisionSourceFailed(health, src, { code: "NETWORK", message: "socket closed" }, NOW + 10);
    expect(health.note).toHaveBeenCalledTimes(before + 2);
    expect(health.note).toHaveBeenLastCalledWith(src.endpointIds![1], {
      ok: false,
      error: "NETWORK: socket closed",
      kind: "decision",
      status: 0,
      until: NOW + 70,
      now: NOW + 10,
      provider: src.providerId,
    });
  });

  it("成功清冷却只调用 ok:true；无 health/端点或健康端口抛错均安全", () => {
    const health = makeHealth();
    const src = source("m1");
    markDecisionSourceFailed(health, src, { status: 401, message: "failed" }, NOW);
    expect(health.records.size).toBe(1);
    markDecisionSourceOk(health, src, NOW + 1);
    expect(health.records.size).toBe(0);
    expect(health.note).toHaveBeenLastCalledWith(src.endpointIds![0], { ok: true, now: NOW + 1 });
    health.note.mockClear();
    const broken = { ...src, endpointIds: undefined };
    expect(() => markDecisionSourceFailed(undefined, src, { status: 401 }, NOW)).not.toThrow();
    expect(() => markDecisionSourceFailed(health, broken, { status: 500 }, NOW)).not.toThrow();
    expect(() => markDecisionSourceOk(undefined, src, NOW)).not.toThrow();
    expect(() => markDecisionSourceOk(health, broken, NOW)).not.toThrow();
    expect(health.note).not.toHaveBeenCalled();
    const throwing: DecisionHealthPort = { get: health.get, note: () => { throw new Error("health unavailable"); } };
    expect(() => markDecisionSourceFailed(throwing, src, { status: 500 }, NOW)).not.toThrow();
    expect(() => markDecisionSourceOk(throwing, src, NOW)).not.toThrow();
  });
});

describe("decision-client：多来源 failover 与兼容单 provider", () => {
  const a = source("m1");
  const b = source("m2");
  const okBody = { answers: { done: { noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 0 } };
  const okResponse = () => new Response(JSON.stringify(okBody), { status: 200 });
  const setup = (sources: DecisionSource[], single = SINGLE) => {
    const onSourceFailure = vi.fn((_source: DecisionSource, _error: DecisionError) => undefined);
    const onSourceSuccess = vi.fn((_source: DecisionSource) => undefined);
    const client = createDecisionClient({
      getEndpoint: () => single.endpoint,
      getModel: () => single.model,
      getKeys: async () => single.keys,
      getTimeoutMs: () => 1000,
      getSources: async () => sources,
      onSourceFailure,
      onSourceSuccess,
    });
    return { client, onSourceFailure, onSourceSuccess };
  };
  const status = (code: number) => new Response(JSON.stringify({ error: `HTTP ${code}` }), { status: code });
  const requests = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    model: (JSON.parse(String(init.body)) as { model: string }).model,
    auth: (init.headers as Record<string, string>).authorization,
  }));

  it("首来源 500 / 401 均换下一模型成功，跳过重复兼容来源，仅在成功的来源回叫", async () => {
    for (const code of [500, 401]) {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(status(code))
        .mockResolvedValueOnce(okResponse());
      vi.stubGlobal("fetch", fetchMock);
      const single = { endpoint: a.endpoint, model: a.model, keys: [a.keys[0]!] };
      const { client, onSourceFailure, onSourceSuccess } = setup([a, b], single);
      const res = await client.ask(ASK_ARGS);
      expect(res.answers.done?.noul).toBe(0.9);
      expect(requests(fetchMock)).toEqual([
        { url: a.endpoint, model: a.model, auth: `Bearer ${a.keys[0]}` },
        { url: b.endpoint, model: b.model, auth: `Bearer ${b.keys[0]}` },
      ]);
      expect(onSourceFailure).toHaveBeenCalledTimes(1);
      expect(onSourceFailure).toHaveBeenCalledWith(a, expect.objectContaining({ code: "HTTP", status: code }));
      expect(onSourceSuccess).toHaveBeenCalledTimes(1);
      expect(onSourceSuccess).toHaveBeenCalledWith(b);
    }
  });

  it("首来源多 key 全部 401 才记一次模型冷却；随后下一模型成功", async () => {
    const multiKey = { ...a, keys: ["A-KEY-1", "A-KEY-2"] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { client, onSourceFailure, onSourceSuccess } = setup([multiKey, b]);
    expect((await client.ask(ASK_ARGS)).answers.done?.noul).toBe(0.9);
    expect(requests(fetchMock)).toEqual([
      { url: a.endpoint, model: a.model, auth: "Bearer A-KEY-1" },
      { url: a.endpoint, model: a.model, auth: "Bearer A-KEY-2" },
      { url: b.endpoint, model: b.model, auth: `Bearer ${b.keys[0]}` },
    ]);
    expect(onSourceFailure).toHaveBeenCalledTimes(1);
    expect(onSourceFailure).toHaveBeenCalledWith(multiKey, expect.objectContaining({ code: "HTTP", status: 401 }));
    expect(onSourceSuccess).toHaveBeenCalledTimes(1);
    expect(onSourceSuccess).toHaveBeenCalledWith(b);
  });

  it("全部失败抛最后错误；不同端点的兼容来源最后再试；重复端点不重复请求", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(502))
      .mockResolvedValueOnce(status(503));
    vi.stubGlobal("fetch", fetchMock);
    const { client, onSourceFailure, onSourceSuccess } = setup([a, b]);
    const expected = await client.ask(ASK_ARGS).catch((error: unknown) => error);
    expect(expected).toBeInstanceOf(DecisionError);
    expect(expected).toMatchObject({ code: "HTTP", status: 503, message: "决策接口返回 HTTP 503" });
    expect(requests(fetchMock)).toEqual([a, b, SINGLE].map((s) => ({ url: s.endpoint, model: s.model, auth: `Bearer ${s.keys[0]}` })));
    expect(onSourceFailure.mock.calls.map(([s, e]) => [s.model, e.status])).toEqual([[a.model, 401], [b.model, 502], [SINGLE.model, 503]]);
    expect(onSourceFailure.mock.calls[2]?.[0]?.endpointIds).toBeUndefined();
    expect(onSourceSuccess).not.toHaveBeenCalled();
  });

  it("无 key 的来源不发请求、也不重复试兼容来源，最终抛最后一次失败", async () => {
    const fetchMock = vi.fn().mockResolvedValue(status(500));
    vi.stubGlobal("fetch", fetchMock);
    const single = { endpoint: a.endpoint, model: a.model, keys: [] };
    const { client, onSourceFailure } = setup([{ ...a, keys: [] }, { ...b, keys: [] }], single);
    await expect(client.ask(ASK_ARGS)).rejects.toMatchObject({ code: "FAILED", message: "决策请求失败" });
    // 空 key 列表 → 一次网络都不发（旧行为：不拿空 Bearer 去试）。
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onSourceFailure).toHaveBeenCalledTimes(2);
    expect(onSourceFailure.mock.calls.every(([s]) => s.keys.length === 0)).toBe(true);
    expect(onSourceFailure.mock.calls.every(([, e]) => e.code === "FAILED")).toBe(true);
  });

  it("多来源全部失败时保留兼容兜底，并用下一轮新来源重试", async () => {
    let sources: DecisionSource[] = [a, b];
    const fetchMock = vi.fn((url: string) => {
      const src = [a, b, SINGLE].find((s) => s.endpoint === url);
      return new Response(JSON.stringify({ error: `${src?.model} failed` }), { status: src === SINGLE ? 502 : src === b ? 401 : 429 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createDecisionClient({
      getEndpoint: () => SINGLE.endpoint,
      getModel: () => SINGLE.model,
      getKeys: async () => SINGLE.keys,
      getTimeoutMs: () => 1000,
      getSources: async () => sources,
    });
    const last = await client.ask(ASK_ARGS).catch((error: unknown) => error);
    expect(last).toMatchObject({ code: "HTTP", status: 502 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockReset().mockResolvedValueOnce(okResponse());
    sources = [b];
    expect((await client.ask(ASK_ARGS)).answers.done?.noul).toBe(0.9);
    expect(requests(fetchMock)).toEqual([{ url: b.endpoint, model: b.model, auth: `Bearer ${b.keys[0]}` }]);
  });

  it("getSources 返回 [] 与未提供 getSources 相同的单 provider 行为，不调用多来源成功/失败回调", async () => {
    for (const getSources of [undefined, async () => []]) {
      const fetchMock = vi.fn().mockResolvedValueOnce(status(401)).mockResolvedValueOnce(okResponse());
      vi.stubGlobal("fetch", fetchMock);
      const onSourceFailure = vi.fn();
      const onSourceSuccess = vi.fn();
      const client = createDecisionClient({
        getEndpoint: () => SINGLE.endpoint,
        getModel: () => SINGLE.model,
        getKeys: async () => ["P1-DUMMY", "P2-DUMMY"],
        getTimeoutMs: () => 1000,
        ...(getSources ? { getSources } : {}),
        onSourceFailure,
        onSourceSuccess,
      });
      const res = await client.ask(ASK_ARGS);
      expect(res).toEqual(okBody);
      expect(res.model).toBeUndefined();
      expect(requests(fetchMock)).toEqual([
        { url: SINGLE.endpoint, model: SINGLE.model, auth: "Bearer P1-DUMMY" },
        { url: SINGLE.endpoint, model: SINGLE.model, auth: "Bearer P2-DUMMY" },
      ]);
      expect(onSourceFailure).not.toHaveBeenCalled();
      expect(onSourceSuccess).not.toHaveBeenCalled();
    }
  });

  it("单 provider 路径保持原错误语义：无 key / 无端点 / 无模型优先校验，成功返回模型", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const make = (override: Partial<{ endpoint: string; model: string; keys: string[] }> = {}) => createDecisionClient({
      getEndpoint: () => override.endpoint ?? SINGLE.endpoint,
      getModel: () => override.model ?? SINGLE.model,
      getKeys: async () => override.keys ?? SINGLE.keys,
      getTimeoutMs: () => 1000,
      getSources: async () => [],
    });
    await expect(make({ keys: [] }).ask(ASK_ARGS)).rejects.toMatchObject({ code: "NO_API_KEY" });
    await expect(make({ endpoint: "", keys: [] }).ask(ASK_ARGS)).rejects.toMatchObject({ code: "NO_ENDPOINT" });
    await expect(make({ model: "", keys: [] }).ask(ASK_ARGS)).rejects.toMatchObject({ code: "NO_MODEL" });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ...okBody, model: "reported-model" }), { status: 200 }));
    expect(await make().ask(ASK_ARGS)).toMatchObject({ model: "reported-model", answers: { done: { noul: 0.9 } } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(status(401));
    await expect(make({ keys: ["only-bad"] }).ask(ASK_ARGS)).rejects.toMatchObject({ code: "HTTP", status: 401 });
  });
});
