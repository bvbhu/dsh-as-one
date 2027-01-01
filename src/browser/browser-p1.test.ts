/**
 * browser_task 原生 TS 行 P1 单测（2026-12-31）。
 *
 * 全部 node 环境、mock fetch / bsk / daemon，不发真实网络、不调真实决策端点、
 * 不提交明文密钥。覆盖：
 *  - setting 表读取与归一（含默认值、clamp、observationMode）
 *  - System One 决策 provider 凭据读取（as-one vault，base_url 拼 /systemone）
 *  - 决策客户端（assets + <asset:id> + SenseNova-Danger-Zone-Images 头）
 *  - bsk PATH 自动探测 ~/.local/bin、--agent-name、daemon RPC 适配
 *  - prompt / loop / tool / screenshots / 行注册（无接管）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BROWSER_SETTING_KEYS, readBrowserConfig } from "./config.js";
import { decisionEndpointOf, resolveDecisionSource, type DecisionProviderDeps } from "./credentials.js";
import { createDecisionClient } from "./decision-client.js";
import { bskSessionStartArgs, createBskAdapter } from "./bsk-adapter.js";
import { resolveBskExecutable } from "./daemon-client.js";
import { buildStepQuestions, extractRefs, trimObservation } from "./prompt.js";
import { createScreenshotSink } from "./screenshots.js";
import { browserTaskTool } from "./tool.js";
import { apply, inject as rowInject, name as rowName } from "../decision-model-row.js";
import { SETTING_FIELDS } from "../../panel/constants.js";

const runImageSearchMock = vi.hoisted(() => vi.fn());
vi.mock("./image/runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./image/runner.js")>();
  return { ...actual, runImageSearch: runImageSearchMock };
});

const tempDirs: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "as-one-browser-p1-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("setting 表读取与归一", () => {
  it("缺省值全部来自面板 SETTING_FIELDS，且所有 P1 键已登记", () => {
    const keys = Object.values(BROWSER_SETTING_KEYS);
    const specs = new Map(SETTING_FIELDS.map((f) => [f.key, f]));
    for (const key of keys) expect(specs.has(key), `missing setting field ${key}`).toBe(true);
    const cfg = readBrowserConfig(() => null);
    expect(cfg.decision.provider).toBe("sensenova-decision");
    expect(cfg.decision.model).toBe("sensenova-decision");
    expect(cfg.decision.preset).toBe("sensenova");
    expect(cfg.decision.observationMode).toBe("text");
    expect(cfg.decision.chain).toBeNull();
    expect(cfg.maxSteps).toBe(12);
    expect(cfg.screenshots).toBe("final");
    expect(cfg.bsk.path).toBe("bsk");
  });

  it("越界值被 clamp，布尔/枚举按 setting 文本归一", () => {
    const table: Record<string, string> = {
      [BROWSER_SETTING_KEYS.maxSteps]: "999",
      [BROWSER_SETTING_KEYS.observationMode]: "text+image",
      [BROWSER_SETTING_KEYS.allowRiskyActions]: "1",
      [BROWSER_SETTING_KEYS.screenshots]: "every",
      [BROWSER_SETTING_KEYS.decisionChain]: JSON.stringify(["sensenova-decision/m1", "sensenova-decision/m2", "sensenova-decision/m1"]),
      [BROWSER_SETTING_KEYS.doneThreshold]: "5",
      [BROWSER_SETTING_KEYS.bskManageDaemon]: "0",
    };
    const cfg = readBrowserConfig((k) => table[k] ?? null);
    expect(cfg.maxSteps).toBe(30);
    expect(cfg.decision.observationMode).toBe("text+image");
    expect(cfg.allowRiskyActions).toBe(true);
    expect(cfg.screenshots).toBe("every");
    // 档链按 JSON 数组解析、去重保序；决策超时已改为跟随请求总超时，不再有独立字段。
    expect(cfg.decision.chain).toEqual(["sensenova-decision/m1", "sensenova-decision/m2"]);
    expect("timeoutMs" in cfg.decision).toBe(false);
    // 显式空数组 = 用户把全部模型移出档链（不启用任何决策模型）；空串 = 未配置。
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.decisionChain ? "[]" : null).decision.chain).toEqual([]);
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.decisionChain ? "" : null).decision.chain).toBeNull();
    expect(cfg.doneThreshold).toBe(1);
    expect(cfg.bsk.manageDaemon).toBe(false);
  });
});

describe("System One 决策 provider 凭据读取", () => {
  it("base_url 自动拼 /systemone；已带 /systemone 不重复拼", () => {
    expect(decisionEndpointOf("https://token.sensenova.cn/sensenova-decision/v1", ""))
      .toBe("https://token.sensenova.cn/sensenova-decision/v1/systemone");
    expect(decisionEndpointOf("https://api.typesafe.ai/v1/systemone/", ""))
      .toBe("https://api.typesafe.ai/v1/systemone");
    expect(decisionEndpointOf("", "https://preset.invalid/systemone"))
      .toBe("https://preset.invalid/systemone");
  });

  it("从 as-one provider vault 取 base_url + 凭据（不读 DSH 凭据中心）", async () => {
    const cfg = readBrowserConfig((k) =>
      k === BROWSER_SETTING_KEYS.decisionProvider ? "sensenova-decision" : null);
    const deps = {
      getProvider: (id: string) => id === "sensenova-decision"
        ? { id, protocol: "systemone", baseUrl: "https://token.sensenova.cn/sensenova-decision/v1" }
        : null,
      vault: {
        list: vi.fn(async () => [{ username: "u1" }, { username: "u2" }]),
        secret: vi.fn(async (_p: string, u: string) => u === "u1" ? "KEY-ONE\nKEY-TWO" : ""),
      } as unknown as DecisionProviderDeps["vault"],
    };
    const src = await resolveDecisionSource(cfg, deps);
    expect(src.endpoint).toBe("https://token.sensenova.cn/sensenova-decision/v1/systemone");
    expect(src.model).toBe("sensenova-decision");
    expect(src.keys).toEqual(["KEY-ONE", "KEY-TWO"]);
  });
});

describe("System One 决策客户端（mock fetch）", () => {
  it("图片走 assets + <asset:id> 引用 + SenseNova-Danger-Zone-Images 头；401 换下一把 key", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "bad key" }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        answers: { done: { noul: 0.9 }, action: { choice: "done" } },
        usage: { input_tokens: 42, output_tokens: 0 },
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createDecisionClient({
      getEndpoint: () => "https://token.sensenova.cn/sensenova-decision/v1/systemone",
      getModel: () => "sensenova-decision",
      getTimeoutMs: () => 20000,
      getKeys: async () => ["bad-key", "good-key"],
    });
    const res = await client.ask({
      state: "页面已加载",
      questions: { done: { type: "noul", instructions: "x", criteria: {} } },
      images: [{ id: "screenshot", format: "png", dataBase64: "iVBORw0KGgo=" }],
    });
    expect(res.answers.done?.noul).toBe(0.9);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1].body)) as Record<string, any>;
    expect(body.assets.screenshot).toEqual({ type: "image", format: "png", data_base64: "iVBORw0KGgo=" });
    expect(body.state).toContain("<asset:screenshot>");
    const headers = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(headers["SenseNova-Danger-Zone-Images"]).toBe("true");
    expect(headers.authorization).toBe("Bearer good-key");
  });

  it("无 key 时抛 NO_API_KEY，且错误文案不含 key", async () => {
    const client = createDecisionClient({
      getEndpoint: () => "https://x.invalid/systemone",
      getModel: () => "m",
      getTimeoutMs: () => 1000,
      getKeys: async () => [],
    });
    await expect(client.ask({ state: "s", questions: { q: { type: "noul", instructions: "i", criteria: {} } } }))
      .rejects.toThrow(/NO_API_KEY|没有可用的决策模型 API Key/);
  });
});

describe("bsk 适配与 daemon 探测", () => {
  it("PATH 里没有 bsk 时自动探测 ~/.local/bin/bsk(.exe)", () => {
    const home = makeTemp();
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, process.platform === "win32" ? "bsk.exe" : "bsk");
    writeFileSync(exe, "#!/bin/sh\n");
    if (process.platform !== "win32") chmodSync(exe, 0o755);
    const found = resolveBskExecutable("bsk", { HOME: home, USERPROFILE: home, PATH: "" });
    expect(found).toBe(exe);
  });

  it("CLI session start 带 --agent-name；daemon RPC 适配 session.start / observe", async () => {
    expect(bskSessionStartArgs({ agentName: "DSH Browser Task", name: "t", project: "browser_task" }))
      .toEqual(["session", "start", "--agent-name", "DSH Browser Task", "--name", "t", "--project", "browser_task"]);
    const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "session.start") return { session_id: "sess-1" };
      if (method === "tool.observe") return { text: "@e1 button", observation_id: "o1" };
      return {};
    });
    const bsk = createBskAdapter({
      daemon: { call } as any,
      getConfig: () => readBrowserConfig(() => null),
    });
    const started = await bsk.startSession({ taskName: "登录测试", controller: { name: "DSH Browser Task", project: "browser_task" } });
    expect(started.sessionId).toBe("sess-1");
    expect(call.mock.calls[0][1]).toMatchObject({ task_name: "登录测试", controller: { name: "DSH Browser Task" } });
    const obs = await bsk.observe("sess-1");
    expect(obs.text).toBe("@e1 button");
    // max_tokens=0 必须省略（扩展会拒绝 0 预算）
    expect(call.mock.calls[1][1]).not.toHaveProperty("max_tokens");
  });
});

describe("prompt / screenshots / tool / 行注册", () => {
  it("extractRefs 优先可交互元素，trimObservation 保留结构行", () => {
    const refs = extractRefs("@e1 StaticText\n@e2 button 提交", 1);
    expect(refs[0].ref).toBe("@e2");
    const trimmed = trimObservation("x".repeat(10000), 500, { refs });
    expect(trimmed.length).toBeLessThan(600);
    expect(trimmed).toMatch(/裁剪/);
    const { questions } = buildStepQuestions({ refs, values: ["abc"], urls: ["https://a.test"] });
    expect(questions.action.criteria).toHaveProperty("open");
    expect(questions.target.criteria).toHaveProperty("@e2");
  });

  it("截图 sink 写入 temp 目录（base64 PNG），失败附件不阻断", async () => {
    const dir = makeTemp();
    const sink = createScreenshotSink({ dataDir: dir, saveImage: async () => { throw new Error("attach down"); } });
    const rec = await sink({ png: Buffer.from("fake-png").toString("base64"), step: 1, phase: "final" });
    expect(rec.path.startsWith(dir)).toBe(true);
    expect(existsSync(rec.path)).toBe(true);
    expect(readFileSync(rec.path, "utf8")).toBe("fake-png");
    expect(rec.attached).toBe(false);
  });

  it("browser_task 工具：决策模型判 done → 返回 done；高风险动作被拦截", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "session.start") return { session_id: "sess-1" };
      if (method === "tool.cooperate") return { observation: { text: "@e1 button 立即支付\n@e2 button 取消" } };
      return {};
    });
    const bsk = createBskAdapter({ daemon: { call } as any, getConfig: () => readBrowserConfig(() => null) });
    const decisionDone = createDecisionClient({
      getEndpoint: () => "https://x.invalid/systemone",
      getModel: () => "m",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["k"],
    });
    const cfg = readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.screenshots ? "none" : null);
    const tool = browserTaskTool({ getConfig: () => cfg, decision: decisionDone, bsk });
    const answerMock = vi.spyOn(decisionDone, "ask").mockResolvedValue({
      answers: { done: { noul: 0.95 }, action: { choice: "done", confidence: 0.9 } },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const done = await tool.execute({ goal: "读取页面", result: "boolean" });
    expect(done.status).toBe("done");
    expect(done.result).toEqual({ type: "boolean", value: true });
    expect(answerMock).toHaveBeenCalledTimes(1);

    // 高风险动作（立即支付）默认拦截 → needs_human
    const decisionRisky = createDecisionClient({
      getEndpoint: () => "https://x.invalid/systemone",
      getModel: () => "m",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["k"],
    });
    vi.spyOn(decisionRisky, "ask").mockResolvedValue({
      answers: {
        done: { noul: 0 },
        action: { choice: "click", confidence: 0.9 },
        target: { choice: "@e1", confidence: 0.9 },
      },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const risky = await browserTaskTool({ getConfig: () => cfg, decision: decisionRisky, bsk }).execute({ goal: "点支付" });
    expect(risky.status).toBe("needs_human");
    expect(String(risky.summary)).toContain("拒绝自动点击高风险元素");
  });

  it("P3 传入图片：决策模型判为图搜任务 → 走图搜 runner 并返回候选", async () => {
    runImageSearchMock.mockReset();
    runImageSearchMock.mockResolvedValue({
      rounds: [{
        at: null,
        candidates: [{ engine: "saucenao", score: 95, scoreKind: "similarity", title: "作品A", work: "作品A", characters: "", author: "", source: "https://pixiv.example/1", links: [], thumbnail: "https://img.example/1.png", evidence: "" }],
        engines: [], reliable: true, confidence: 95, note: "", failed: [], handoffs: [],
      }],
      reliable: true, confidence: 95, note: "", image: { kind: "url" },
    });
    const decision = createDecisionClient({
      getEndpoint: () => "https://x.invalid/systemone",
      getModel: () => "m",
      getTimeoutMs: () => 1000,
      getKeys: async () => ["k"],
    });
    vi.spyOn(decision, "ask").mockResolvedValue({
      answers: { image_task: { noul: 0.9 } },
      usage: { input_tokens: 5, output_tokens: 0 },
    });
    const tool = browserTaskTool({
      getConfig: () => readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.imageEngines ? '["saucenao"]' : null),
      decision,
      bsk: createBskAdapter({ daemon: { call: vi.fn() } as any, getConfig: () => readBrowserConfig(() => null) }),
      ctx: {},
    });
    const r = await tool.execute({ goal: "找图片来源", data: { images: ["https://a.test/a.png"] } });
    expect(runImageSearchMock).toHaveBeenCalledTimes(1);
    expect(r.status).toBe("done");
    expect((r.images as unknown[]).length).toBe(1);
    expect(String(r.summary)).toContain("图搜返回 1 条候选");
  });

  it("apply 注册 browser_task 与两个 web provider，并按默认开关接管未设置的 web 选择", async () => {
    expect(rowName).toBe("@bvbhu/as-one/decision-model");
    expect(rowInject).toEqual(expect.arrayContaining(["asOneCore", "tools", "web"]));
    const tools: unknown[] = [];
    const searchProviders: unknown[] = [];
    const fetchProviders: unknown[] = [];
    const mutate = vi.fn();
    const getSetting = vi.fn((k: string) => {
      const table: Record<string, string> = {
        [BROWSER_SETTING_KEYS.decisionProvider]: "sensenova-decision",
      };
      return table[k] ?? null;
    });
    const services: Record<string, unknown> = {
      asOneCore: {
        runtime: {
          getSetting,
          dataDir: makeTemp(),
          registry: { getProvider: () => ({ id: "sensenova-decision", protocol: "systemone", baseUrl: "https://token.sensenova.cn/sensenova-decision/v1" }) },
          vault: { list: async () => [], secret: async () => null },
        },
      },
      tools: { register: (d: unknown) => { tools.push(d); return () => {}; } },
      web: {
        registerSearchProvider: (p: unknown) => { searchProviders.push(p); return () => {}; },
        registerFetchProvider: (p: unknown) => { fetchProviders.push(p); return () => {}; },
      },
      settings: { describe: () => [{ ns: "web", value: {} }], mutate },
    };
    const ctx = {
      get: (n: string) => services[n],
      tools: services.tools,
      web: services.web,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      inject(names: string[], cb: (sctx: unknown) => void) {
        if (names.every((n) => services[n])) cb(ctx);
      },
      effect(fn: () => void) { fn(); },
    } as any;
    apply(ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(tools).toHaveLength(1);
    expect((tools[0] as { name: string }).name).toBe("browser_task");
    expect((searchProviders[0] as { id: string }).id).toBe("browser-task");
    expect((fetchProviders[0] as { id: string }).id).toBe("browser-task-fetch");
    // P2/P3：默认 takeoverSearch/takeoverFetch=1，未设置的 web 选择会被接管。
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toBe("web");
    const ops = mutate.mock.calls[0][1] as Array<{ path: string[]; value: string }>;
    expect(ops).toEqual(expect.arrayContaining([
      { op: "set", path: ["searchProvider"], value: "browser-task" },
      { op: "set", path: ["fetchProvider"], value: "browser-task-fetch" },
    ]));
  });

  it("apply：takeoverSearch/takeoverFetch 关闭时不调用 settings.mutate", async () => {
    const mutate = vi.fn();
    const tools: unknown[] = [];
    const services: Record<string, unknown> = {
      asOneCore: {
        runtime: {
          getSetting: (k: string) => k === BROWSER_SETTING_KEYS.takeoverSearch || k === BROWSER_SETTING_KEYS.takeoverFetch ? "0" : null,
          dataDir: makeTemp(),
          registry: { getProvider: () => null },
          vault: { list: async () => [], secret: async () => null },
        },
      },
      tools: { register: (d: unknown) => { tools.push(d); return () => {}; } },
      web: {
        registerSearchProvider: () => () => {},
        registerFetchProvider: () => () => {},
      },
      settings: { describe: () => [{ ns: "web", value: {} }], mutate },
    };
    const ctx = {
      get: (n: string) => services[n],
      tools: services.tools,
      web: services.web,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      inject(names: string[], cb: (sctx: unknown) => void) { if (names.every((n) => services[n])) cb(ctx); },
      effect(fn: () => void) { fn(); },
    } as any;
    apply(ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(tools).toHaveLength(1);
    expect(mutate).not.toHaveBeenCalled();
  });

  /**
   * 2027-01-02 真实故障回归：DSH 0.4 cordis 的 Context 代理对未声明 inject 的
   * `attachments` 属性直接抛 `cannot get property "attachments" without inject`。
   * 旧实现 `host.attachments?.saveImage` 的可选链挡不住 getter 抛错，导致
   * tools.register 整个被 catch 吞掉，browser_task 从未出现在工具目录。
   */
  it("apply：宿主未 inject attachments（代理属性抛错）时仍注册 browser_task", () => {
    const tools: unknown[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const services: Record<string, unknown> = {
      asOneCore: {
        runtime: {
          getSetting: (k: string) => k === BROWSER_SETTING_KEYS.takeoverSearch || k === BROWSER_SETTING_KEYS.takeoverFetch ? "0" : null,
          dataDir: makeTemp(),
          registry: { getProvider: () => null },
          vault: { list: async () => [], secret: async () => null },
        },
      },
      tools: { register: (d: unknown) => { tools.push(d); return () => {}; } },
      web: {
        registerSearchProvider: () => () => {},
        registerFetchProvider: () => () => {},
      },
    };
    const get = vi.fn((n: string) => {
      if (n === "attachments") throw new Error('cannot get property "attachments" without inject');
      return services[n];
    });
    const ctx = {
      get,
      get attachments(): unknown {
        throw new Error('cannot get property "attachments" without inject');
      },
      tools: services.tools,
      web: services.web,
      logger,
      inject(names: string[], cb: (sctx: unknown) => void) { if (names.every((n) => services[n])) cb(ctx); },
      effect(fn: () => void) { fn(); },
    } as any;

    apply(ctx);
    expect(get).toHaveBeenCalledWith("attachments");
    expect(tools).toHaveLength(1);
    expect((tools[0] as { name: string }).name).toBe("browser_task");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("apply：宿主挂了 attachments 服务时取到 saveImage 并正常注册", () => {
    const tools: unknown[] = [];
    const saveImage = vi.fn(async () => ({}));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const services: Record<string, unknown> = {
      asOneCore: {
        runtime: {
          getSetting: (k: string) => k === BROWSER_SETTING_KEYS.takeoverSearch || k === BROWSER_SETTING_KEYS.takeoverFetch ? "0" : null,
          dataDir: makeTemp(),
          registry: { getProvider: () => null },
          vault: { list: async () => [], secret: async () => null },
        },
      },
      tools: { register: (d: unknown) => { tools.push(d); return () => {}; } },
      web: {
        registerSearchProvider: () => () => {},
        registerFetchProvider: () => () => {},
      },
      attachments: { saveImage },
    };
    const get = vi.fn((n: string) => services[n]);
    const ctx = {
      get,
      tools: services.tools,
      web: services.web,
      logger,
      inject(names: string[], cb: (sctx: unknown) => void) { if (names.every((n) => services[n])) cb(ctx); },
      effect(fn: () => void) { fn(); },
    } as any;

    apply(ctx);
    expect(get).toHaveBeenCalledWith("attachments");
    expect(tools).toHaveLength(1);
    expect((tools[0] as { name: string }).name).toBe("browser_task");
    expect(logger.error).not.toHaveBeenCalled();
  });
});
