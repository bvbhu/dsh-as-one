/**
 * 决策模型聚合（2026-12-31 用户定案）：as-one 逻辑模型聚合 System One 决策模型，
 * browser_task 按成员顺序 + 冷却选路；成员失败记冷却并在一次调用内 failover；
 * 空 / 不存在 / 成员全不可用回落单 provider。零网络（fetch 全 mock）、零明文入库。
 */
import { describe, expect, it, vi } from "vitest";
import { endpointIdOf } from "@as-one/core/src/scheduler/engine.js";
import { readBrowserConfig, BROWSER_SETTING_KEYS } from "./config.js";
import {
  decisionCooldownSeconds,
  markDecisionSourceFailed,
  markDecisionSourceOk,
  parseLogicalMembers,
  resolveDecisionPlan,
  type DecisionHealthPort,
  type DecisionProviderDeps,
} from "./credentials.js";
import { createDecisionClient, DecisionError } from "./decision-client.js";

const NOW = 1_800_000_000;

const PROVIDERS: Record<string, { id: string; protocol: string; baseUrl: string }> = {
  "sensenova-decision": { id: "sensenova-decision", protocol: "systemone", baseUrl: "https://token.sensenova.cn/sensenova-decision/v1" },
  "typesafe-decision": { id: "typesafe-decision", protocol: "systemone", baseUrl: "https://api.typesafe.ai/v1" },
  "openai-p": { id: "openai-p", protocol: "openai", baseUrl: "https://chat.invalid/v1" },
};

type Member = { provider: string; model: string };

function makeHealth(): DecisionHealthPort & { records: Map<string, { cooldownUntil: number; fails: number; lastError: string }> } {
  const records = new Map<string, { cooldownUntil: number; fails: number; lastError: string }>();
  return {
    records,
    get: (id: string) => records.get(id),
    note: (id: string, opts: { ok: boolean; error?: string; kind?: string; status?: number; until?: number | null; now?: number }) => {
      if (opts.ok) {
        records.delete(id);
        return { cooldownUntil: 0 };
      }
      const rec = { cooldownUntil: Number(opts.until ?? 0), fails: 1, lastError: opts.error ?? "" };
      records.set(id, rec);
      return rec;
    },
  };
}

function makeCfg(logicalModel: string): ReturnType<typeof readBrowserConfig> {
  const table: Record<string, string> = {
    [BROWSER_SETTING_KEYS.decisionProvider]: "sensenova-decision",
    [BROWSER_SETTING_KEYS.decisionModel]: "sensenova-decision",
    [BROWSER_SETTING_KEYS.decisionLogicalModel]: logicalModel,
  };
  return readBrowserConfig((k) => table[k] ?? null);
}

function makeVault(secrets: Record<string, Array<{ username: string; secret: string }>>) {
  return {
    list: vi.fn(async (pid?: string) => (secrets[pid ?? ""] ?? []).map((s) => ({ username: s.username }))),
    secret: vi.fn(async (pid: string, u: string) => secrets[pid]?.find((s) => s.username === u)?.secret ?? ""),
  } as unknown as DecisionProviderDeps["vault"];
}

function makeDeps(opts: {
  logicalName?: string;
  members?: Member[] | null;
  secrets?: Record<string, Array<{ username: string; secret: string }>>;
  health?: DecisionHealthPort;
}): DecisionProviderDeps {
  const logicalName = opts.logicalName ?? "decision";
  const secrets = opts.secrets ?? {
    "sensenova-decision": [
      { username: "u1", secret: "SEN-KEY-1\nSEN-KEY-2" },
      { username: "u2", secret: "SEN-KEY-3" },
    ],
    "typesafe-decision": [{ username: "t1", secret: "TS-KEY" }],
  };
  return {
    getProvider: (id: string) => PROVIDERS[id] ?? null,
    vault: makeVault(secrets),
    getLogicalModel: (name: string) =>
      name === logicalName && opts.members !== null
        ? { name, members: JSON.stringify(opts.members ?? []) }
        : null,
    health: opts.health,
  };
}

const SEN = { provider: "sensenova-decision", model: "sensenova-decision" };
const TSF = { provider: "typesafe-decision", model: "jev-latest" };

describe("browser.decision.logicalModel 设置", () => {
  it("readBrowserConfig 读取 browser.decision.logicalModel（默认空串、去首尾空白）", () => {
    expect(BROWSER_SETTING_KEYS.decisionLogicalModel).toBe("browser.decision.logicalModel");
    expect(makeCfg("").decision.logicalModel).toBe("");
    expect(makeCfg("  decision  ").decision.logicalModel).toBe("decision");
    expect(readBrowserConfig(() => null).decision.logicalModel).toBe("");
  });
});

describe("resolveDecisionPlan：聚合选路顺序 / 跳过 / 回落", () => {
  it("logicalModel 为空 → 单 provider 计划（旧行为，无告警）", async () => {
    const plan = await resolveDecisionPlan(makeCfg(""), makeDeps({}), NOW);
    expect(plan.mode).toBe("single");
    expect(plan.warnings).toEqual([]);
    expect(plan.sources).toHaveLength(1);
    expect(plan.sources[0]?.providerId).toBe("sensenova-decision");
    expect(plan.sources[0]?.model).toBe("sensenova-decision");
    expect(plan.sources[0]?.endpoint).toBe("https://token.sensenova.cn/sensenova-decision/v1/systemone");
    // 单 provider 来源不参与冷却判定/记账。
    expect(plan.sources[0]?.endpointIds).toBeUndefined();
  });

  it("按成员顺序输出：endpoint=provider.base_url+systemone、model=成员 model、keys=该 provider vault", async () => {
    const plan = await resolveDecisionPlan(makeCfg("decision"), makeDeps({ members: [SEN, TSF] }), NOW);
    expect(plan.mode).toBe("aggregate");
    expect(plan.logicalModel).toBe("decision");
    expect(plan.sources.map((s) => `${s.providerId}/${s.model}`)).toEqual([
      "sensenova-decision/sensenova-decision",
      "typesafe-decision/jev-latest",
    ]);
    expect(plan.sources[0]).toMatchObject({
      endpoint: "https://token.sensenova.cn/sensenova-decision/v1/systemone",
      model: "sensenova-decision",
      keys: ["SEN-KEY-1", "SEN-KEY-2", "SEN-KEY-3"],
      endpointIds: [
        endpointIdOf("sensenova-decision", "sensenova-decision", "u1"),
        endpointIdOf("sensenova-decision", "sensenova-decision", "u2"),
      ],
    });
    expect(plan.sources[1]).toMatchObject({
      endpoint: "https://api.typesafe.ai/v1/systemone",
      model: "jev-latest",
      keys: ["TS-KEY"],
      endpointIds: [endpointIdOf("typesafe-decision", "jev-latest", "t1")],
    });
    expect(plan.skipped).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it("跳过无凭据成员（vault 空 / 只有空 secret），继续选后面的可用成员并告警", async () => {
    const deps = makeDeps({
      members: [SEN, TSF],
      secrets: {
        "sensenova-decision": [{ username: "u1", secret: "  " }],
        "typesafe-decision": [{ username: "t1", secret: "TS-KEY" }],
      },
    });
    const plan = await resolveDecisionPlan(makeCfg("decision"), deps, NOW);
    expect(plan.mode).toBe("aggregate");
    expect(plan.sources.map((s) => s.providerId)).toEqual(["typesafe-decision"]);
    expect(plan.skipped).toEqual([{ ...SEN, reason: "无可用凭据（vault 无 key）" }]);
    expect(plan.warnings[0]).toContain("跳过 1 个成员");
    expect(plan.warnings[0]).toContain("sensenova-decision/sensenova-decision");
    // 告警 / 跳过原因里绝不能出现明文 key（plan.sources 里的 keys 是给决策客户端用的，不在此列）。
    expect(JSON.stringify(plan.warnings)).not.toContain("TS-KEY");
    expect(JSON.stringify(plan.skipped)).not.toContain("TS-KEY");
  });

  it("跳过冷却中的成员；仅部分账号冷却时该成员仍可用；冷却到期后恢复首位", async () => {
    const health = makeHealth();
    const deps = makeDeps({ members: [SEN, TSF], health });
    const senIds = [
      endpointIdOf("sensenova-decision", "sensenova-decision", "u1"),
      endpointIdOf("sensenova-decision", "sensenova-decision", "u2"),
    ];
    // 全部有 key 的账号都在冷却 → 跳过该成员。
    for (const id of senIds) health.records.set(id, { cooldownUntil: NOW + 600, fails: 1, lastError: "x" });
    let plan = await resolveDecisionPlan(makeCfg("decision"), deps, NOW);
    expect(plan.sources.map((s) => s.providerId)).toEqual(["typesafe-decision"]);
    expect(plan.skipped).toEqual([{ ...SEN, reason: "全部端点冷却中" }]);
    // 只有一个账号冷却、另一个仍可用 → 成员可用（仍排首位）。
    health.records.delete(senIds[1]!);
    plan = await resolveDecisionPlan(makeCfg("decision"), deps, NOW);
    expect(plan.sources.map((s) => s.providerId)).toEqual(["sensenova-decision", "typesafe-decision"]);
    // 冷却到期 → 恢复。
    for (const id of senIds) health.records.set(id, { cooldownUntil: NOW - 1, fails: 1, lastError: "x" });
    plan = await resolveDecisionPlan(makeCfg("decision"), deps, NOW);
    expect(plan.sources.map((s) => s.providerId)).toEqual(["sensenova-decision", "typesafe-decision"]);
  });

  it("聊天模型成员被跳过并告警（决策选路只接受 systemone）", async () => {
    const plan = await resolveDecisionPlan(
      makeCfg("decision"),
      makeDeps({ members: [{ provider: "openai-p", model: "gpt-x" }, TSF] }),
      NOW,
    );
    expect(plan.mode).toBe("aggregate");
    expect(plan.sources.map((s) => s.providerId)).toEqual(["typesafe-decision"]);
    expect(plan.skipped[0]).toMatchObject({ provider: "openai-p", model: "gpt-x" });
    expect(plan.skipped[0]?.reason).toContain("非 System One 决策模型成员");
    expect(plan.warnings[0]).toContain("openai-p/gpt-x");
  });

  it("逻辑模型不存在 / 没有成员 / 成员全不可用 → 回落单 provider 并告警", async () => {
    const missing = await resolveDecisionPlan(makeCfg("nope"), makeDeps({}), NOW);
    expect(missing.mode).toBe("single");
    expect(missing.sources[0]?.providerId).toBe("sensenova-decision");
    expect(missing.sources[0]?.model).toBe("sensenova-decision");
    expect(missing.warnings[0]).toContain("不存在");
    expect(missing.warnings[0]).toContain("回落单 provider");

    const empty = await resolveDecisionPlan(makeCfg("decision"), makeDeps({ members: [] }), NOW);
    expect(empty.mode).toBe("single");
    expect(empty.warnings[0]).toContain("没有成员");

    const health = makeHealth();
    const allCooling = await resolveDecisionPlan(
      makeCfg("decision"),
      makeDeps({
        members: [SEN, TSF],
        health,
        secrets: {
          "sensenova-decision": [{ username: "u1", secret: "SEN-KEY-1" }],
          "typesafe-decision": [{ username: "t1", secret: "TS-KEY" }],
        },
      }),
      NOW,
    );
    expect(allCooling.mode).toBe("aggregate");
    health.records.set(endpointIdOf("sensenova-decision", "sensenova-decision", "u1"), { cooldownUntil: NOW + 60, fails: 1, lastError: "x" });
    health.records.set(endpointIdOf("typesafe-decision", "jev-latest", "t1"), { cooldownUntil: NOW + 60, fails: 1, lastError: "x" });
    const fallback = await resolveDecisionPlan(
      makeCfg("decision"),
      makeDeps({
        members: [SEN, TSF],
        health,
        secrets: {
          "sensenova-decision": [{ username: "u1", secret: "SEN-KEY-1" }],
          "typesafe-decision": [{ username: "t1", secret: "TS-KEY" }],
        },
      }),
      NOW,
    );
    expect(fallback.mode).toBe("single");
    expect(fallback.warnings[0]).toContain("成员全不可用");
    expect(fallback.warnings[0]).toContain("sensenova-decision/sensenova-decision");
    expect(fallback.warnings[0]).toContain("typesafe-decision/jev-latest");
    expect(JSON.stringify(fallback.warnings)).not.toContain("SEN-KEY-1");
    expect(JSON.stringify(fallback.warnings)).not.toContain("TS-KEY");

    // 全是聊天成员 → 同样算全不可用并回落。
    const chatOnly = await resolveDecisionPlan(
      makeCfg("decision"),
      makeDeps({ members: [{ provider: "openai-p", model: "gpt-x" }] }),
      NOW,
    );
    expect(chatOnly.mode).toBe("single");
    expect(chatOnly.warnings[0]).toContain("成员全不可用");
  });

  it("parseLogicalMembers 兼容对象数组 / 字符串数组 / @ 后缀 / 非法 JSON", () => {
    expect(parseLogicalMembers(JSON.stringify([SEN, "typesafe-decision/jev-latest"]))).toEqual([
      SEN,
      { provider: "typesafe-decision", model: "jev-latest" },
    ]);
    expect(parseLogicalMembers(JSON.stringify(["sensenova-decision/sensenova-decision@acct"]))).toEqual([SEN]);
    expect(parseLogicalMembers("not json")).toEqual([]);
    expect(parseLogicalMembers(null)).toEqual([]);
  });
});

describe("决策 failover：同一次调用内换成员 + 冷却跳过", () => {
  const okResponse = () =>
    new Response(JSON.stringify({
      answers: { done: { noul: 0.9 } },
      usage: { input_tokens: 10, output_tokens: 0 },
    }), { status: 200 });

  const askArgs = { state: "页面已加载", questions: { done: { type: "noul", instructions: "x", criteria: {} } } };

  it("成员1 HTTP 500 → 记 60s 冷却并同调用切成员2成功；下次选路跳过冷却成员，到期恢复", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("upstream boom", { status: 500 }))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const health = makeHealth();
    // 每个成员只放 1 把 key，便于精确断言「成员1失败 → 同调用切成员2」。
    const deps = makeDeps({
      members: [SEN, TSF],
      health,
      secrets: {
        "sensenova-decision": [{ username: "u1", secret: "SEN-KEY-1" }],
        "typesafe-decision": [{ username: "t1", secret: "TS-KEY" }],
      },
    });
    const cfg = makeCfg("decision");
    const failed: string[] = [];
    const succeeded: string[] = [];
    const client = createDecisionClient({
      getEndpoint: () => "https://single.invalid/systemone",
      getModel: () => "single-model",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["SINGLE-KEY"],
      getSources: async () => (await resolveDecisionPlan(cfg, deps, NOW)).sources,
      onSourceFailure: (source, error) => {
        failed.push(`${source.providerId}/${source.model}`);
        markDecisionSourceFailed(health, source, error, NOW);
      },
      onSourceSuccess: (source) => {
        succeeded.push(`${source.providerId}/${source.model}`);
        markDecisionSourceOk(health, source, NOW);
      },
    });
    const res = await client.ask(askArgs);
    expect(res.answers.done?.noul).toBe(0.9);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://token.sensenova.cn/sensenova-decision/v1/systemone");
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://api.typesafe.ai/v1/systemone");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).model).toBe("jev-latest");
    expect(failed).toEqual(["sensenova-decision/sensenova-decision"]);
    expect(succeeded).toEqual(["typesafe-decision/jev-latest"]);
    // 失败成员的端点全部冷却 60s（500 非凭据类），错误摘要不含 key。
    const rec = health.records.get(endpointIdOf("sensenova-decision", "sensenova-decision", "u1"));
    expect(rec?.cooldownUntil).toBe(NOW + 60);
    expect(rec?.lastError).toContain("HTTP 500");
    expect(rec?.lastError).not.toContain("SEN-KEY");
    // 成功成员不留在冷却表里。
    expect(health.records.has(endpointIdOf("typesafe-decision", "jev-latest", "t1"))).toBe(false);
    // 下一次选路：冷却中的成员1被跳过，只剩成员2。
    const next = await resolveDecisionPlan(cfg, deps, NOW + 1);
    expect(next.sources.map((s) => s.providerId)).toEqual(["typesafe-decision"]);
    expect(next.skipped).toEqual([{ ...SEN, reason: "全部端点冷却中" }]);
    // 冷却到期后成员1回到首位。
    const later = await resolveDecisionPlan(cfg, deps, NOW + 61);
    expect(later.sources.map((s) => s.providerId)).toEqual(["sensenova-decision", "typesafe-decision"]);
  });

  it("成员1 的 401 会让同成员多 key 依次尝试，全失败后记 600s 冷却并换成员2", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("bad key", { status: 401 }))
      .mockResolvedValueOnce(new Response("bad key", { status: 401 }))
      .mockResolvedValueOnce(new Response("bad key", { status: 401 }))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const health = makeHealth();
    const deps = makeDeps({ members: [SEN, TSF], health });
    const cfg = makeCfg("decision");
    const client = createDecisionClient({
      getEndpoint: () => "https://single.invalid/systemone",
      getModel: () => "single-model",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["SINGLE-KEY"],
      getSources: async () => (await resolveDecisionPlan(cfg, deps, NOW)).sources,
      onSourceFailure: (source, error) => markDecisionSourceFailed(health, source, error, NOW),
      onSourceSuccess: (source) => markDecisionSourceOk(health, source, NOW),
    });
    const res = await client.ask(askArgs);
    expect(res.answers.done?.noul).toBe(0.9);
    // sensenova 有 3 把 key → 3 次 401；typesafe 1 次 200。
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const rec = health.records.get(endpointIdOf("sensenova-decision", "sensenova-decision", "u1"));
    expect(rec?.cooldownUntil).toBe(NOW + 600);
    const next = await resolveDecisionPlan(cfg, deps, NOW + 599);
    expect(next.sources.map((s) => s.providerId)).toEqual(["typesafe-decision"]);
  });

  it("全部成员失败 → 追加单 provider 作为最后兜底；兜底端点与成员相同则不重复请求", async () => {
    // A：单 provider 兜底与成员1（sensenova-decision/sensenova-decision）端点+模型相同 → 不重复请求。
    const fetchA = vi.fn(async () => new Response("boom", { status: 502 }));
    vi.stubGlobal("fetch", fetchA);
    const healthA = makeHealth();
    const depsA = makeDeps({ members: [SEN, TSF], health: healthA });
    const cfgA = makeCfg("decision");
    const onFailA = vi.fn((source: { providerId: string; model: string }, error: DecisionError) => {
      markDecisionSourceFailed(healthA, source as never, error, NOW);
    });
    const clientA = createDecisionClient({
      getEndpoint: () => "https://token.sensenova.cn/sensenova-decision/v1/systemone",
      getModel: () => "sensenova-decision",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["SEN-KEY-1", "SEN-KEY-2", "SEN-KEY-3"],
      getSources: async () => (await resolveDecisionPlan(cfgA, depsA, NOW)).sources,
      onSourceFailure: onFailA,
    });
    await expect(clientA.ask(askArgs)).rejects.toThrow(/HTTP 502/);
    // sensenova 成员有 3 把 key，502 属可重试状态 → 每个 key 各试一次；typesafe 1 把 key → 1 次。
    // 合计 4 次：**没有**额外再打一次与成员端点+模型相同的单 provider 兜底。
    expect(fetchA).toHaveBeenCalledTimes(4);

    // B：单 provider 是独立端点 → 成员全失败后确实再试一次兜底。
    const fetchB = vi.fn(async () => new Response("boom", { status: 502 }));
    vi.stubGlobal("fetch", fetchB);
    const healthB = makeHealth();
    const depsB = makeDeps({ members: [SEN, TSF], health: healthB });
    const cfgB = makeCfg("decision");
    const clientB = createDecisionClient({
      getEndpoint: () => "https://single.invalid/systemone",
      getModel: () => "single-model",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["SINGLE-KEY"],
      getSources: async () => (await resolveDecisionPlan(cfgB, depsB, NOW)).sources,
      onSourceFailure: (source, error) => markDecisionSourceFailed(healthB, source, error, NOW),
    });
    await expect(clientB.ask(askArgs)).rejects.toThrow(/HTTP 502/);
    const calledUrls = fetchB.mock.calls.map((c) => String((c as unknown[])[0]));
    // 3 把 key 的 sensenova + 1 把 key 的 typesafe + 1 次单 provider 兜底 = 5 次。
    expect(calledUrls).toHaveLength(5);
    expect(calledUrls.filter((u) => u === "https://single.invalid/systemone")).toHaveLength(1);
    expect(calledUrls.filter((u) => u === "https://token.sensenova.cn/sensenova-decision/v1/systemone")).toHaveLength(3);
    expect(calledUrls.filter((u) => u === "https://api.typesafe.ai/v1/systemone")).toHaveLength(1);
  });

  it("单 provider 路径（无 getSources）行为不变：401 换 key、成功返回", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("bad", { status: 401 }))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const client = createDecisionClient({
      getEndpoint: () => "https://x.invalid/systemone",
      getModel: () => "m",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["bad-key", "good-key"],
    });
    const res = await client.ask(askArgs);
    expect(res.answers.done?.noul).toBe(0.9);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).model).toBe("m");
  });

  it("getSources 返回空数组 → 回落单 provider 回调（不用 getSources 时也不影响）", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const client = createDecisionClient({
      getEndpoint: () => "https://x.invalid/systemone",
      getModel: () => "m",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["k"],
      getSources: async () => [],
    });
    const res = await client.ask(askArgs);
    expect(res.model).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://x.invalid/systemone");
  });
});

describe("冷却记账 helper", () => {
  it("401/403/429 → 600s，其它（网络/5xx/坏响应）→ 60s", () => {
    expect(decisionCooldownSeconds({ status: 401 })).toBe(600);
    expect(decisionCooldownSeconds({ status: 403 })).toBe(600);
    expect(decisionCooldownSeconds({ status: 429 })).toBe(600);
    expect(decisionCooldownSeconds({ status: 500 })).toBe(60);
    expect(decisionCooldownSeconds({})).toBe(60);
  });

  it("markDecisionSourceFailed 给每个端点写冷却（错误摘要不含 key）；markDecisionSourceOk 清掉", () => {
    const health = makeHealth();
    const source = {
      providerId: "sensenova-decision",
      endpoint: "https://token.sensenova.cn/sensenova-decision/v1/systemone",
      model: "sensenova-decision",
      keys: ["VERY-SECRET-KEY"],
      endpointIds: [endpointIdOf("sensenova-decision", "sensenova-decision", "u1"), endpointIdOf("sensenova-decision", "sensenova-decision", "u2")],
    };
    markDecisionSourceFailed(health, source, { code: "HTTP", message: "决策接口返回 HTTP 401", status: 401 }, NOW);
    for (const id of source.endpointIds) {
      const rec = health.records.get(id);
      expect(rec?.cooldownUntil).toBe(NOW + 600);
      expect(rec?.lastError).toContain("401");
      expect(rec?.lastError).not.toContain("VERY-SECRET-KEY");
    }
    markDecisionSourceOk(health, source, NOW + 10);
    expect(health.records.size).toBe(0);
    // 没有 endpointIds / 没有 health 时安全 no-op。
    expect(() => markDecisionSourceFailed(undefined, source, { code: "X", message: "m" }, NOW)).not.toThrow();
    expect(() => markDecisionSourceFailed(health, { ...source, endpointIds: undefined }, { status: 500 }, NOW)).not.toThrow();
    expect(() => markDecisionSourceOk(undefined, source, NOW)).not.toThrow();
  });
});
