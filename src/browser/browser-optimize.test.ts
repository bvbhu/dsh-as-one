/**
 * browser_task P1 优化单测（2027-01-01「尝试优化浏览器任务部分」）：
 *  - 每步本地后置条件 expect/check + trace verified（通过/超时未通过/sent, not verified/动作报错跳过）
 *  - 状态哈希停滞（URL+文本+可选帧）、周期循环检测、连续决策失败、决策调用预算
 *  - 风险动作 label 扩充 + 结构信号（凭据输入、消息框按 Enter、submit/发送/发布）
 *  - text+image 相同帧不重复发图
 *  - prompt：expect 说明、上一步验证、预算剩余、用户占用
 *  - 任务参数：allowedHosts / approve / maxTurns / maxSeconds（向后兼容）
 *
 * 全部 node 环境；bsk / decision / 时钟 / sleep 全 mock，不发真实网络、不慢测。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BROWSER_SETTING_KEYS, readBrowserConfig } from "./config.js";
import { buildStepQuestions, buildStepState, EXPECT_INSTRUCTIONS } from "./prompt.js";
import {
  actionSignature,
  assessActionRisk,
  buildExpectCriteria,
  detectSignatureCycle,
  evaluateExpect,
  hashBase64,
  hostAllowed,
  isRiskyActionLabel,
  isTransientDecisionFailure,
  normalizeAllowedHosts,
  parseExpectChoice,
  stateHashOf,
  urlSatisfies,
} from "./check.js";
import {
  CYCLE_REPEATS,
  CYCLE_WINDOW,
  DECISION_FAILURE_LIMIT,
  DECISION_TRANSIENT_ATTEMPTS,
  runBrowserTask,
  STAGNANT_LIMIT,
} from "./loop.js";
import { DecisionError, type DecisionAskArgs, type DecisionAskResult } from "./decision-client.js";
import type { BskAdapter } from "./bsk-adapter.js";
import { browserTaskTool } from "./tool.js";

afterEach(() => {
  vi.useRealTimers();
});

function makeConfig(table: Record<string, string> = {}): ReturnType<typeof readBrowserConfig> {
  return readBrowserConfig((k) => table[k] ?? null);
}

function makeClock(start = 1_000_000) {
  const clock = {
    t: start,
    sleep: vi.fn(async (ms: number) => {
      clock.t += ms;
    }),
  };
  return clock;
}

interface SyncOut { text: string; url?: string }

function mockBsk(opts: { sync: (call: number) => SyncOut; screenshot?: (call: number) => { image_base64?: string } }) {
  const calls: Record<string, unknown[]> = { click: [], fill: [], press: [], navigate: [], wait: [], screenshot: [] };
  let syncCount = 0;
  let shotCount = 0;
  let clickError: unknown = null;
  const bsk = {
    startSession: vi.fn(async () => ({ sessionId: "sess-1" })),
    sync: vi.fn(async () => {
      syncCount += 1;
      const o = opts.sync(syncCount);
      return {
        text: o.text,
        tabId: 1,
        truncated: false,
        dialogs: [],
        state: { url: o.url ?? "https://site.test/page", title: "Test" },
      };
    }),
    navigate: vi.fn(async (_sid: string, a: unknown) => {
      calls.navigate.push(a);
      return { reached: true, final_url: (a as { url?: string }).url };
    }),
    click: vi.fn(async (_sid: string, a: unknown) => {
      calls.click.push(a);
      if (clickError) throw clickError;
      return { tab_id: 1, used_ref: (a as { ref?: string }).ref };
    }),
    fill: vi.fn(async (_sid: string, a: unknown) => {
      calls.fill.push(a);
      return { tab_id: 1, value_length: 3 };
    }),
    press: vi.fn(async (_sid: string, a: unknown) => {
      calls.press.push(a);
      return { tab_id: 1 };
    }),
    wheel: vi.fn(async () => ({ tab_id: 1 })),
    back: vi.fn(async () => ({ tab_id: 1 })),
    wait: vi.fn(async (ms: number) => {
      calls.wait.push(ms);
      return { waited_ms: ms };
    }),
    screenshot: vi.fn(async () => {
      shotCount += 1;
      calls.screenshot.push(shotCount);
      return opts.screenshot ? opts.screenshot(shotCount) : {};
    }),
    stopSession: vi.fn(async () => ({})),
  };
  return {
    bsk: bsk as unknown as BskAdapter,
    raw: bsk,
    calls,
    counts: () => ({ sync: syncCount, screenshot: shotCount }),
    setClickError: (error: unknown) => {
      clickError = error === null ? null : error;
    },
  };
}

type Answers = Record<string, unknown>;
interface AskArgs { state: string; questions: Record<string, unknown>; images?: unknown }

function mockDecision(handler: (args: AskArgs, call: number) => Answers) {
  const calls: AskArgs[] = [];
  const ask = vi.fn(async (args: AskArgs): Promise<DecisionAskResult> => {
    calls.push(args);
    const answers = handler(args, calls.length);
    return { answers: answers as Record<string, Record<string, unknown>>, usage: { input_tokens: 10, output_tokens: 0 } };
  });
  return { ask, calls };
}

function doneAnswer(prob = 0.95): Answers {
  return { done: { noul: prob }, action: { choice: "done", confidence: 0.9 }, expect: { choice: "none" } };
}

function clickAnswer(ref: string, expect?: string, done = 0): Answers {
  return {
    done: { noul: done },
    action: { choice: "click", confidence: 0.9 },
    target: { choice: ref, confidence: 0.9 },
    ...(expect !== undefined ? { expect: { choice: expect } } : {}),
  };
}

function fillAnswer(ref: string, value: string, expect?: string): Answers {
  return {
    done: { noul: 0 },
    action: { choice: "fill", confidence: 0.9 },
    target: { choice: ref, confidence: 0.9 },
    value: { choice: value },
    ...(expect !== undefined ? { expect: { choice: expect } } : {}),
  };
}

function pressAnswer(ref: string, key: string, expect?: string): Answers {
  return {
    done: { noul: 0 },
    action: { choice: "press", confidence: 0.9 },
    target: { choice: ref, confidence: 0.9 },
    key: { choice: key },
    ...(expect !== undefined ? { expect: { choice: expect } } : {}),
  };
}

function runTask(opts: {
  config?: ReturnType<typeof readBrowserConfig>;
  decision: { ask: (args: DecisionAskArgs) => Promise<DecisionAskResult> };
  bsk: BskAdapter;
  goal?: string;
  data?: Record<string, unknown>;
  startUrl?: string;
  maxSteps?: number;
  allowedHosts?: string[];
  approve?: "acts" | "none";
  clock?: ReturnType<typeof makeClock>;
}) {
  const clock = opts.clock;
  return runBrowserTask({
    goal: opts.goal ?? "完成任务",
    data: opts.data,
    startUrl: opts.startUrl,
    maxSteps: opts.maxSteps,
    config: opts.config ?? makeConfig(),
    bsk: opts.bsk,
    decision: opts.decision,
    logger: { warn: () => undefined },
    allowedHosts: opts.allowedHosts,
    approve: opts.approve,
    now: clock ? () => clock.t : undefined,
    sleep: clock ? clock.sleep : undefined,
  });
}

// ===========================================================================
// 纯函数：expect / 状态哈希 / 循环 / 风险 / 白名单
// ===========================================================================

describe("expect 后置条件问题与解析（纯函数）", () => {
  it("buildStepQuestions 生成 expect：只有有候选值/URL 时才出现对应选项", () => {
    const { questions } = buildStepQuestions({
      refs: [{ ref: "@e1", desc: "button 提交", interactive: true }],
      values: ["hello"],
      urls: ["https://a.test/search?q=1"],
    });
    const expectQ = questions.expect!;
    expect(expectQ.type).toBe("choice");
    expect(expectQ.instructions).toBe(EXPECT_INSTRUCTIONS);
    const keys = Object.keys(expectQ.criteria);
    expect(keys).toEqual(expect.arrayContaining(["none", "state_changed", "text_contains:v0", "text_absent:v0", "url_contains:u0"]));
    expect(expectQ.criteria["url_contains:u0"]).toContain("/search?q=1");
    // 无候选值/URL：只保留 none / state_changed。
    const bare = buildStepQuestions({ refs: [], values: [], urls: [] });
    expect(Object.keys(bare.questions.expect!.criteria)).toEqual(["none", "state_changed"]);
    // 有 URL 没值：不生成 text_*；有值没 URL：不生成 url_*。
    expect(Object.keys(buildStepQuestions({ refs: [], values: [], urls: ["https://a.test/x"] }).questions.expect!.criteria))
      .toEqual(["none", "state_changed", "url_contains:u0"]);
    expect(Object.keys(buildStepQuestions({ refs: [], values: ["v"], urls: [] }).questions.expect!.criteria))
      .toEqual(["none", "state_changed", "text_contains:v0", "text_absent:v0"]);
    // 显式关闭（向后兼容保留开关）。
    expect(buildStepQuestions({ refs: [], values: [], urls: [], includeExpect: false }).questions.expect).toBeUndefined();
  });

  it("parseExpectChoice：none / state_changed / text_contains:vN / text_absent:vN / url_contains:uN / 非法", () => {
    const values = ["成功", "失败"];
    const urls = ["https://a.test/done"];
    expect(parseExpectChoice("none", values, urls)).toMatchObject({ kind: "none", valid: false });
    expect(parseExpectChoice(undefined, values, urls)).toMatchObject({ kind: "none", valid: false });
    expect(parseExpectChoice("bogus", values, urls)).toMatchObject({ kind: "none", valid: false });
    expect(parseExpectChoice("state_changed", values, urls)).toMatchObject({ kind: "state_changed", valid: true });
    const contains = parseExpectChoice("text_contains:v0", values, urls);
    expect(contains).toMatchObject({ kind: "text_contains", index: 0, operand: "成功", valid: true });
    expect(contains.label).toContain("成功");
    const absent = parseExpectChoice("text_absent:v1", values, urls);
    expect(absent).toMatchObject({ kind: "text_absent", index: 1, operand: "失败", valid: true });
    const url = parseExpectChoice("url_contains:u0", values, urls);
    expect(url).toMatchObject({ kind: "url_contains", index: 0, operand: "https://a.test/done", valid: true });
    expect(url.label).toContain("/done");
    // 下标越界 → 不可判定。
    expect(parseExpectChoice("text_contains:v9", values, urls)).toMatchObject({ kind: "none", valid: false });
    expect(parseExpectChoice("url_contains:u9", values, urls)).toMatchObject({ kind: "none", valid: false });
  });

  it("evaluateExpect：text_contains / text_absent / url_contains / state_changed（URL 或文本任一变化）", () => {
    const before = { url: "https://a.test/start", text: "页面 内容" };
    const spec = (choice: string) => parseExpectChoice(choice, ["成功", "失败"], ["https://a.test/done"]);
    expect(evaluateExpect(spec("text_contains:v0"), before, { url: before.url, text: "操作 成功 了" })).toBe(true);
    expect(evaluateExpect(spec("text_contains:v0"), before, { url: before.url, text: "操作中" })).toBe(false);
    expect(evaluateExpect(spec("text_absent:v1"), before, { url: before.url, text: "已清空" })).toBe(true);
    expect(evaluateExpect(spec("text_absent:v1"), before, { url: before.url, text: "还有 失败" })).toBe(false);
    expect(evaluateExpect(spec("url_contains:u0"), before, { url: "https://a.test/done?x=1", text: "x" })).toBe(true);
    expect(evaluateExpect(spec("url_contains:u0"), before, { url: "https://a.test/other", text: "x" })).toBe(false);
    expect(evaluateExpect(spec("state_changed"), before, { url: "https://a.test/next", text: before.text })).toBe(true);
    expect(evaluateExpect(spec("state_changed"), before, { url: before.url, text: "页面 新内容" })).toBe(true);
    // 仅空白差异不算状态变化。
    expect(evaluateExpect(spec("state_changed"), before, { url: before.url, text: "页面   内容 " })).toBe(false);
    expect(evaluateExpect(spec("state_changed"), before, { url: before.url, text: before.text })).toBe(false);
    expect(urlSatisfies("https://a.test/done?x=1", "https://a.test/done")).toBe(true);
    expect(urlSatisfies("https://other.test/", "https://a.test/done")).toBe(false);
  });

  it("stateHashOf：URL + 规范化 VOM 文本 + 可选帧哈希；空白差异不算变化，URL/帧变化算", () => {
    const base = stateHashOf({ url: "https://a.test/1", text: "  hello   world  " });
    expect(stateHashOf({ url: "https://a.test/1", text: "hello world" })).toBe(base);
    expect(stateHashOf({ url: "https://a.test/2", text: "hello world" })).not.toBe(base);
    expect(stateHashOf({ url: "https://a.test/1", text: "hello world!" })).not.toBe(base);
    const frameA = Buffer.from("frame-a").toString("base64");
    const frameB = Buffer.from("frame-b").toString("base64");
    expect(stateHashOf({ url: "https://a.test/1", text: "hello world", frameBase64: frameA })).not.toBe(base);
    expect(stateHashOf({ url: "https://a.test/1", text: "hello world", frameBase64: frameA })).toBe(
      stateHashOf({ url: "https://a.test/1", text: "hello world", frameBase64: frameA }),
    );
    expect(stateHashOf({ url: "https://a.test/1", text: "hello world", frameBase64: frameA })).not.toBe(
      stateHashOf({ url: "https://a.test/1", text: "hello world", frameBase64: frameB }),
    );
    expect(hashBase64(frameA)).toHaveLength(64);
  });

  it("detectSignatureCycle：最近 ≤12 步动作序列重复 3 次且相位对齐状态哈希相同才判循环", () => {
    const sig = (action: string, target: string) => actionSignature({ action, target });
    const A = sig("click", "@e1");
    const B = sig("click", "@e2");
    // 周期 2 × 3 次，相位对齐哈希一致 → 周期 2。
    expect(detectSignatureCycle([A, B, A, B, A, B], ["h1", "h2", "h1", "h2", "h1", "h2"])).toMatchObject({ period: 2, repeats: 3, length: 6 });
    // 哈希不同（每轮状态都变）→ 不是循环。
    expect(detectSignatureCycle([A, B, A, B, A, B], ["h1", "h2", "h3", "h4", "h5", "h6"])).toBeNull();
    // 只有 2 次重复 → 不报。
    expect(detectSignatureCycle([A, B, A, B], ["h1", "h2", "h1", "h2"])).toBeNull();
    // 周期 1（同一动作 3 次、状态相同）。
    expect(detectSignatureCycle([A, A, A], ["h", "h", "h"])).toMatchObject({ period: 1, repeats: 3, length: 3 });
    // 周期 4 × 3 = 12（窗口上限内）可检出；周期 5 × 3 = 15 超出 ≤12 窗口不可检出。
    const p4 = [A, B, A, B, A, B, A, B, A, B, A, B];
    const h4 = ["1", "2", "3", "4", "1", "2", "3", "4", "1", "2", "3", "4"];
    expect(detectSignatureCycle(p4, h4)).toMatchObject({ period: 4, repeats: 3, length: 12 });
    const p5sig = ["a", "b", "c", "d", "e", "a", "b", "c", "d", "e", "a", "b", "c", "d", "e"];
    const p5hash = ["1", "2", "3", "4", "5", "1", "2", "3", "4", "5", "1", "2", "3", "4", "5"];
    expect(detectSignatureCycle(p5sig, p5hash)).toBeNull();
    expect(CYCLE_WINDOW).toBe(12);
    expect(CYCLE_REPEATS).toBe(3);
  });

  it("detectSignatureCycle：动作含目标/操作数才算同一签名（target 不同即不同动作）", () => {
    const A = actionSignature({ action: "click", target: "@e1" });
    const C = actionSignature({ action: "click", target: "@e3" });
    expect(A).not.toBe(C);
    expect(actionSignature({ action: "fill", target: "@e1", valueIndex: 0 })).not.toBe(actionSignature({ action: "fill", target: "@e1", valueIndex: 1 }));
    expect(actionSignature({ action: "press", target: "@e1", key: "Enter" })).not.toBe(actionSignature({ action: "press", target: "@e1", key: "Escape" }));
  });
});

describe("风险动作：label 扩充 + 结构信号", () => {
  it("label 规则扩充：发送/发布/回复/提交审核/标记已读/同意/授权/转发/关注 等命中；保留既有词", () => {
    for (const text of ["发送消息", "发布文章", "回复评论", "提交审核", "标记已读", "同意协议", "授权登录", "转发微博", "关注用户", "立即支付", "submit", "publish", "reply", "mark as read", "approve", "authorize", "forward", "follow"]) {
      expect(isRiskyActionLabel(text), text).toBe(true);
    }
    for (const text of ["取消", "返回", "搜索", "上一页", "关闭", "button 确定"]) {
      expect(isRiskyActionLabel(text), text).toBe(false);
    }
  });

  it("结构信号：凭据/支付输入框恒拦（即使 allowRiskyActions=true）；消息框 Enter 与 label 在允许时放行", () => {
    // 凭据输入：默认拦、allowRiskyActions 也拦（hard）。
    for (const desc of ["textbox 密码", "textbox 验证码", "textbox 支付密码", "textbox 卡号", "textbox password", "textbox CVV"]) {
      const r = assessActionRisk({ action: "fill", targetRef: "@e1", targetDesc: desc, allowRiskyActions: true });
      expect(r?.kind, desc).toBe("credential_fill");
      expect(r?.hard).toBe(true);
      expect(r?.summary).toContain("凭据/支付类输入框");
      expect(r?.needsHuman).toContain("凭据");
    }
    // 普通输入框不拦。
    expect(assessActionRisk({ action: "fill", targetRef: "@e1", targetDesc: "textbox 搜索词", allowRiskyActions: false })).toBeNull();
    // 消息框按 Enter：默认拦（结构信号，desc 不含风险词也命中），放行开关打开则不拦。
    const enter = assessActionRisk({ action: "press", targetRef: "@e1", targetDesc: "textarea 评论内容", pressKey: "Enter", allowRiskyActions: false });
    expect(enter?.kind).toBe("message_enter");
    expect(enter?.summary).toContain("按 Enter");
    expect(enter?.needsHuman).toContain("消息");
    expect(assessActionRisk({ action: "press", targetRef: "@e1", targetDesc: "textarea 评论内容", pressKey: "Enter", allowRiskyActions: true })).toBeNull();
    // 非 Enter 键 / 普通按钮不因消息框规则拦。
    expect(assessActionRisk({ action: "press", targetRef: "@e1", targetDesc: "textarea 评论内容", pressKey: "Escape", allowRiskyActions: false })).toBeNull();
    expect(assessActionRisk({ action: "press", targetRef: "@e1", targetDesc: "button 搜索", pressKey: "Enter", allowRiskyActions: false })).toBeNull();
    // label 规则：默认拦（保留原文案），allowRiskyActions=true 放行。
    const pay = assessActionRisk({ action: "click", targetRef: "@e2", targetDesc: "button 立即支付", allowRiskyActions: false });
    expect(pay?.kind).toBe("label");
    expect(pay?.summary).toBe("拒绝自动点击高风险元素 @e2（button 立即支付）。");
    expect(pay?.needsHuman).toContain("不可逆");
    expect(assessActionRisk({ action: "click", targetRef: "@e2", targetDesc: "button 立即支付", allowRiskyActions: true })).toBeNull();
    // 新增 label 词也会拦点击。
    expect(assessActionRisk({ action: "click", targetRef: "@e3", targetDesc: "button 发送", allowRiskyActions: false })?.kind).toBe("label");
    // submit 控件（desc 含 submit）同样命中。
    expect(assessActionRisk({ action: "click", targetRef: "@e4", targetDesc: "button submit", allowRiskyActions: false })?.kind).toBe("label");
  });

  it("allowedHosts 规范化与匹配（精确 / 子域通配 / 非 http(s) / 空=不限）", () => {
    expect(normalizeAllowedHosts([" Example.COM ", "", "*.foo.test", ".bar.test", "example.com"])).toEqual(["example.com", "*.foo.test", ".bar.test"]);
    const allowed = ["example.com", "*.foo.test", ".bar.test"];
    expect(hostAllowed("https://example.com/a", allowed)).toBe(true);
    expect(hostAllowed("https://example.com.evil.test/a", allowed)).toBe(false);
    expect(hostAllowed("https://api.foo.test/x", allowed)).toBe(true);
    expect(hostAllowed("https://foo.test/x", allowed)).toBe(false);
    expect(hostAllowed("https://a.bar.test/x", allowed)).toBe(true);
    expect(hostAllowed("https://other.test/x", allowed)).toBe(false);
    expect(hostAllowed("", allowed)).toBe(false);
    expect(hostAllowed("about:blank", allowed)).toBe(false);
    expect(hostAllowed("https://anything.test/", [])).toBe(true);
  });

  it("决策错误瞬时性分类（DecisionError code/status）", () => {
    expect(isTransientDecisionFailure(new DecisionError("NETWORK", "fetch failed"))).toBe(true);
    expect(isTransientDecisionFailure(new DecisionError("HTTP", "HTTP 500", { status: 500 }))).toBe(true);
    expect(isTransientDecisionFailure(new DecisionError("HTTP", "HTTP 429", { status: 429 }))).toBe(true);
    expect(isTransientDecisionFailure(new DecisionError("HTTP", "HTTP 408", { status: 408 }))).toBe(true);
    expect(isTransientDecisionFailure(new DecisionError("HTTP", "HTTP 400", { status: 400 }))).toBe(false);
    expect(isTransientDecisionFailure(new DecisionError("HTTP", "HTTP 401", { status: 401 }))).toBe(false);
    expect(isTransientDecisionFailure(new DecisionError("NO_API_KEY", "无 key"))).toBe(false);
    expect(isTransientDecisionFailure(new DecisionError("NO_ENDPOINT", "无端点"))).toBe(false);
    expect(isTransientDecisionFailure(new DecisionError("BAD_RESPONSE", "坏响应"))).toBe(true);
    expect(isTransientDecisionFailure(new Error("plain"))).toBe(false);
  });
});

describe("prompt：expect 说明 / 上一步验证 / 预算 / 用户占用", () => {
  it("buildStepState 带上一步 verified、剩余步数/时长/决策调用预算、用户占用与后置条件说明", () => {
    const state = buildStepState({
      goal: "读取标题",
      observation: "@e1 button 提交",
      refs: [{ ref: "@e1", desc: "button 提交", interactive: true }],
      values: [],
      urls: [],
      history: ["click @e1 → 成功"],
      step: 2,
      maxSteps: 12,
      page: { url: "https://a.test/x", title: "T" },
      previousCheck: "第 1 步 click @e1 成功，后置条件「页面状态变化」已本地验证（verified，等待 0ms）。",
      budget: { maxSteps: 12, remainingMs: 45_600, maxDurationMs: 180_000, decisionCalls: 2, maxDecisionCalls: 5, checkTimeoutMs: 2000 },
      userOccupied: true,
    });
    expect(state).toContain("第 2/12 步");
    expect(state).toContain("剩余时间预算约 46s");
    expect(state).toContain("决策调用 2/5");
    expect(state).toContain("上一步验证：第 1 步 click @e1 成功，后置条件「页面状态变化」已本地验证（verified");
    expect(state).toContain("页面当前被用户占用/共享控制未就绪");
    expect(state).toContain("超时 2000ms");
    expect(state).toContain("sent, not verified");
    expect(state).toContain("优先选择能用本地后置条件（expect）验证的最短动作");
    // 不传新参数时保持旧输出（无新行）。
    const plain = buildStepState({ goal: "g", observation: "o", refs: [], values: [], urls: [], step: 1, maxSteps: 12 });
    expect(plain).not.toContain("上一步验证");
    expect(plain).not.toContain("页面当前被用户占用");
    expect(plain).not.toContain("剩余时间预算");
  });

  it("setting 键 browser.checkTimeoutMs / browser.maxDecisionCalls 已登记且 clamp（200–15000 / 0–200）", () => {
    const cfgDefault = readBrowserConfig(() => null);
    expect(cfgDefault.checkTimeoutMs).toBe(2000);
    expect(cfgDefault.maxDecisionCalls).toBe(0);
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.checkTimeoutMs ? "10" : null).checkTimeoutMs).toBe(200);
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.checkTimeoutMs ? "99999" : null).checkTimeoutMs).toBe(15000);
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.maxDecisionCalls ? "-5" : null).maxDecisionCalls).toBe(0);
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.maxDecisionCalls ? "9999" : null).maxDecisionCalls).toBe(200);
    expect(readBrowserConfig((k) => k === BROWSER_SETTING_KEYS.maxDecisionCalls ? "5" : null).maxDecisionCalls).toBe(5);
  });
});

// ===========================================================================
// loop：后置条件验证
// ===========================================================================

describe("loop：每步本地后置条件（expect/check）与 verified", () => {
  it("text_contains:v0 轮询通过 → trace verified=true，下一步 state 显示上一步已验证，最终 done", async () => {
    const clock = makeClock();
    const page = "@e1 button 搜索\n@e2 button 取消";
    const mock = mockBsk({
      sync: (call) => {
        if (call === 1) return { text: page };
        if (call === 2) return { text: `${page}\n正在处理…` };
        return { text: `${page}\n操作成功` };
      },
    });
    const decision = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "text_contains:v0") : doneAnswer()));
    const result = await runTask({ bsk: mock.bsk, decision, data: { values: ["成功"] }, clock });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("done");
    expect(result.usage.calls).toBe(2);
    expect(result.trace[0]).toMatchObject({ step: 1, action: "click", target: "@e1", verified: true });
    expect(result.trace[0]?.check).toMatchObject({ kind: "text_contains", passed: true, waitedMs: 200, attempts: 2, index: 0 });
    expect(result.trace[0]?.check?.label).toContain("成功");
    expect(result.trace[0]?.stateHash).toMatch(/^[0-9a-f]{12}$/);
    expect(mock.calls.click).toHaveLength(1);
    expect(mock.counts().sync).toBe(3); // 初始 + 动作后 + 1 次轮询
    // 第 2 步的 state 带上一步验证结果与预算。
    const second = decision.calls[1]!;
    expect(second.state).toContain("上一步验证：第 1 步 click @e1 成功，后置条件「页面文本出现 v0（\"成功\"）」已本地验证（verified，等待 200ms）");
    expect(second.state).toContain("第 2/12 步");
    expect(second.state).toContain("剩余时间预算约");
    // 第 1 步传给决策的问题里带 expect，且 state 含后置条件说明。
    expect(decision.calls[0]!.questions).toHaveProperty("expect");
    expect(decision.calls[0]!.state).toContain("sent, not verified");
  });

  it("后置条件超时未通过 → 停止并上报「第 k 步未通过本地后置条件」，不继续下一步、不重放动作", async () => {
    const clock = makeClock();
    const page = "@e1 button 开始";
    const mock = mockBsk({ sync: () => ({ text: page }) });
    const decision = mockDecision(() => clickAnswer("@e1", "text_absent:v0"));
    const config = makeConfig({ [BROWSER_SETTING_KEYS.checkTimeoutMs]: "600" });
    const result = await runTask({ bsk: mock.bsk, decision, data: { values: ["开始"] }, config, clock });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("escalated");
    expect(result.summary).toContain("第 1 步未通过本地后置条件");
    expect(result.summary).toContain("不再出现 v0");
    expect(result.summary).toContain("等待 600ms 超时");
    expect(result.needsHuman).toContain("不要自动重放该动作");
    expect(result.check).toMatchObject({ step: 1, kind: "text_absent", passed: false, waitedMs: 600 });
    expect(result.error?.code).toBe("CHECK_FAILED");
    expect(result.trace[0]).toMatchObject({ step: 1, action: "click", verified: false });
    expect(result.trace[0]?.check).toMatchObject({ kind: "text_absent", passed: false, waitedMs: 600, attempts: 4 });
    expect(decision.calls).toHaveLength(1); // 没有继续下一步
    expect(mock.calls.click).toHaveLength(1); // 没有自动重放
    expect(clock.sleep).toHaveBeenCalled();
  });

  it("state_changed：URL 变化即通过（等待 0ms，无轮询）；随后 done", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: (call) => (call === 1 ? { text: "@e1 link 下一页", url: "https://site.test/p1" } : { text: "@e1 link 下一页", url: "https://site.test/p2" }) });
    const decision = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "state_changed") : doneAnswer()));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.status).toBe("done");
    expect(result.trace[0]?.verified).toBe(true);
    expect(result.trace[0]?.check).toMatchObject({ kind: "state_changed", passed: true, waitedMs: 0, attempts: 1 });
    expect(mock.counts().sync).toBe(2);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it("没有 expect/expect=none → verified:false 但不在无 check 时阻断（sent, not verified）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    // 第 1 步显式 none；第 2 步完全不给 expect 答案（老模型/缺失）→ 都标 sent, not verified 并继续。
    const decision = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "none") : call === 2 ? clickAnswer("@e1") : doneAnswer()));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("done");
    expect(result.trace[0]).toMatchObject({ step: 1, verified: false });
    expect(result.trace[0]?.check).toMatchObject({ kind: "none", passed: null, note: "sent, not verified" });
    expect(result.trace[1]).toMatchObject({ step: 2, verified: false });
    expect(result.trace[1]?.check).toMatchObject({ kind: "none", passed: null, note: "sent, not verified" });
    expect(mock.calls.click).toHaveLength(2);
    expect(decision.calls[1]!.state).toContain("成功，但未验证（sent, not verified）");
  });

  it("动作本身报错（provenNoEffect）→ 跳过后置条件验证（skipped）并按既有逻辑继续", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    mock.setClickError(Object.assign(new Error("element hidden"), { data: { effect_state: "none", dispatched: false, reason: "hidden" } }));
    const decision = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "state_changed") : doneAnswer()));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.status).toBe("done");
    expect(result.trace[0]).toMatchObject({ step: 1, action: "click", verified: false });
    expect(result.trace[0]?.check).toMatchObject({ kind: "state_changed", passed: null, skipped: "action_error" });
    expect(result.trace[0]?.result).toMatchObject({ provenNoEffect: true });
    expect(clock.sleep).not.toHaveBeenCalled(); // 不做后置条件轮询
    // 第二次决策前 state 显示上一步未做验证。
    expect(decision.calls[1]!.state).toContain("动作报错/被拒，未做后置条件验证（sent, not verified）");
  });

  it("非法 expect 值 → 按 none 处理（verified:false，不阻断）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const decision = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "text_contains:v9") : doneAnswer()));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.status).toBe("done");
    expect(result.trace[0]).toMatchObject({ verified: false });
    expect(result.trace[0]?.check).toMatchObject({ kind: "none", passed: null, note: "sent, not verified" });
  });
});

// ===========================================================================
// loop：停滞 / 循环 / 决策失败 / 预算
// ===========================================================================

describe("loop：状态哈希停滞、周期循环、决策失败与预算", () => {
  it("状态哈希含 URL：文本不变但 URL 连续变化不算停滞（旧「仅文本」口径会误停）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: (call) => ({ text: "@e1 link 下一页", url: `https://site.test/p${call - 1}` }) });
    const decision = mockDecision((_args, call) => (call <= 3 ? clickAnswer("@e1", "none") : doneAnswer()));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.status).toBe("done");
    expect(decision.calls).toHaveLength(4);
    expect(mock.calls.click).toHaveLength(3);
  });

  it("状态哈希不变：连续 3 步（click）无变化 → 停滞停止（保持既有 3 步阈值与 readCompletion 豁免）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const decision = mockDecision(() => clickAnswer("@e1", "none"));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("escalated");
    expect(result.summary).toContain(`连续 ${STAGNANT_LIMIT} 步页面状态没有变化`);
    expect(result.summary).toContain("URL、页面文本");
    expect(decision.calls).toHaveLength(3);
    expect(STAGNANT_LIMIT).toBe(3);

    // 读取类任务：同样 3 步无变化，按 readCompletion 兜底 done（豁免保留）。
    const readMock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const readDecision = mockDecision(() => clickAnswer("@e1", "none"));
    const readResult = await runTask({ bsk: readMock.bsk, decision: readDecision, goal: "读取页面内容", clock });
    expect(readResult.ok).toBe(true);
    expect(readResult.status).toBe("done");
    expect(readResult.weakDone).toBe(true);
    expect(readResult.summary).toContain("读取类任务");
  });

  it("周期循环检测：A,B,A,B,A,B 且状态哈希按周期相同 → 第 6 步停止并汇报 loop={period:2,repeats:3}", async () => {
    const clock = makeClock();
    const refs = "@e1 button A\n@e2 button B";
    // 初始 STATE:0 → 动作后 1,2,1,2,1,2（每步状态都变化，不会触发停滞）。
    const states = ["0", "1", "2", "1", "2", "1", "2"];
    const mock = mockBsk({ sync: (call) => ({ text: `STATE:${states[Math.min(call, states.length) - 1]}\n${refs}` }) });
    const seq = ["@e1", "@e2", "@e1", "@e2", "@e1", "@e2"];
    const decision = mockDecision((_args, call) => clickAnswer(seq[(call - 1) % seq.length]!, "none"));
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("escalated");
    expect(result.summary).toContain("检测到循环");
    expect(result.summary).toContain("周期 2");
    expect(result.summary).toContain("重复 3 次");
    expect(result.loop).toMatchObject({ period: 2, repeats: 3, length: 6 });
    expect(result.loop?.signatures).toEqual([
      actionSignature({ action: "click", target: "@e1" }),
      actionSignature({ action: "click", target: "@e2" }),
      actionSignature({ action: "click", target: "@e1" }),
      actionSignature({ action: "click", target: "@e2" }),
      actionSignature({ action: "click", target: "@e1" }),
      actionSignature({ action: "click", target: "@e2" }),
    ]);
    expect(decision.calls).toHaveLength(6);
    expect(mock.calls.click).toHaveLength(6);
    expect(result.trace).toHaveLength(6);
  });

  it("决策调用瞬时失败：本轮内重试 1 次后成功（usage.calls=2，不中断任务）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const decision = mockDecision((_args, call) => {
      if (call === 1) throw new DecisionError("NETWORK", "fetch failed");
      return doneAnswer();
    });
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.status).toBe("done");
    expect(result.usage.calls).toBe(2);
    expect(clock.sleep).toHaveBeenCalledWith(250);
    expect(result.trace.every((entry) => entry.action !== "decision_failed")).toBe(true);
  });

  it("连续 5 轮决策调用失败（每轮重试 1 次）→ 停止并说明错误；连续失败计数遇成功会清零", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const decision = mockDecision(() => {
      throw new DecisionError("NETWORK", "connect ECONNREFUSED");
    });
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("escalated");
    expect(result.summary).toContain(`连续 ${DECISION_FAILURE_LIMIT} 轮决策调用失败`);
    expect(result.error?.code).toBe("NETWORK");
    expect(result.needsHuman).toContain("决策模型连续不可用");
    expect(decision.calls).toHaveLength(DECISION_FAILURE_LIMIT * DECISION_TRANSIENT_ATTEMPTS);
    expect(result.usage.calls).toBe(DECISION_FAILURE_LIMIT * DECISION_TRANSIENT_ATTEMPTS);
    expect(result.trace.filter((e) => e.action === "decision_failed")).toHaveLength(DECISION_FAILURE_LIMIT);
    expect(result.trace.map((e) => e.action)).toEqual(["decision_failed", "decision_failed", "decision_failed", "decision_failed", "decision_failed"]);
    expect(mock.calls.click).toHaveLength(0);
    expect(DECISION_FAILURE_LIMIT).toBe(5);
    expect(DECISION_TRANSIENT_ATTEMPTS).toBe(2);
  });

  it("非瞬时决策错误（NO_API_KEY/HTTP 400）不重试、不耗 5 轮，按旧行为立即停止", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const decision = mockDecision(() => {
      throw new DecisionError("NO_API_KEY", "没有可用的决策模型 API Key");
    });
    const result = await runTask({ bsk: mock.bsk, decision, clock });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("NO_API_KEY");
    expect(decision.calls).toHaveLength(1);
    expect(result.usage.calls).toBe(1);
    expect(result.trace.some((e) => e.action === "decision_failed")).toBe(false);
  });

  it("决策调用预算 browser.maxDecisionCalls：超限停止（status=escalated, error.code=BUDGET）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const decision = mockDecision(() => clickAnswer("@e1", "none"));
    const config = makeConfig({ [BROWSER_SETTING_KEYS.maxDecisionCalls]: "1" });
    const result = await runTask({ bsk: mock.bsk, decision, config, clock });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("escalated");
    expect(result.summary).toContain("决策调用已达到每任务上限 1 次");
    expect(result.error?.code).toBe("BUDGET");
    expect(result.needsHuman).toContain("maxDecisionCalls");
    expect(result.usage.calls).toBe(1);
    expect(decision.calls).toHaveLength(1);
    expect(mock.calls.click).toHaveLength(1);
  });
});

// ===========================================================================
// text+image 相同帧不重复发图
// ===========================================================================

describe("loop：text+image 相同帧不重复发图", () => {
  it("与上一步发送的截图 base64 相同 → images=[] 且 state 注明「画面自第 n 步未变」；画面变化后才重新发图", async () => {
    const clock = makeClock();
    const frameA = Buffer.from("frame-A").toString("base64");
    const frameB = Buffer.from("frame-B").toString("base64");
    // 截图顺序：初始 A → 动作1后 A（相同）→ 动作2后 B（变化）。
    const shots = [frameA, frameA, frameB];
    let shotIndex = 0;
    const mock = mockBsk({
      sync: () => ({ text: "@e1 button 下一步" }),
      screenshot: () => ({ image_base64: shots[Math.min(shotIndex++, shots.length - 1)] }),
    });
    const decision = mockDecision((_args, call) => (call <= 2 ? clickAnswer("@e1", "none") : doneAnswer()));
    const config = makeConfig({ [BROWSER_SETTING_KEYS.observationMode]: "text+image" });
    const result = await runTask({ bsk: mock.bsk, decision, config, clock });
    expect(result.status).toBe("done");
    expect(decision.calls).toHaveLength(3);
    // 第 1 步：有截图。
    expect(decision.calls[0]!.images).toHaveLength(1);
    expect(decision.calls[0]!.state).toContain("当前视口截图：<asset:screenshot>");
    // 第 2 步：与第 1 步同一帧 → 不重复发图，state 注明。
    expect(decision.calls[1]!.images).toEqual([]);
    expect(decision.calls[1]!.state).toContain("画面自第 1 步未变（未重复发送截图）");
    expect(decision.calls[1]!.state).not.toContain("<asset:screenshot>");
    // 第 3 步：画面已变化 → 重新发图。
    expect(decision.calls[2]!.images).toHaveLength(1);
    expect(decision.calls[2]!.state).toContain("当前视口截图：<asset:screenshot>");
    expect(decision.calls[2]!.state).not.toContain("未重复发送截图");
    expect(mock.counts().screenshot).toBe(3);
    // trace 里有状态哈希（帧参与哈希）；画面未变的循环里仍按状态哈希判定停滞。
    const clickEntries = result.trace.filter((e) => e.action === "click");
    expect(clickEntries).toHaveLength(2);
    expect(clickEntries.every((e) => typeof e.stateHash === "string" && e.stateHash.length === 12)).toBe(true);
  });
});

// ===========================================================================
// allowedHosts / approve / maxTurns / maxSeconds
// ===========================================================================

describe("browser_task 参数：allowedHosts / approve / maxTurns / maxSeconds", () => {
  it("allowedHosts：初始 URL 主机越界 → 拒绝打开（不导航、不调决策）", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "x" }) });
    const decision = mockDecision(() => doneAnswer());
    const result = await runTask({ bsk: mock.bsk, decision, startUrl: "https://evil.test/x", allowedHosts: ["example.com"], clock });
    expect(result.status).toBe("escalated");
    expect(result.summary).toContain("allowedHosts 白名单");
    expect(result.summary).toContain("https://evil.test/x");
    expect(mock.calls.navigate).toHaveLength(0);
    expect(decision.calls).toHaveLength(0);
  });

  it("allowedHosts：open 选择白名单外 URL → 拒绝；动作后页面跳到白名单外主机 → 停止", async () => {
    const clock = makeClock();
    // A：open 越界（startUrl 在白名单内，data.urls 的候选在白名单外）。
    const mockA = mockBsk({ sync: () => ({ text: "@e1 button 下一页", url: "https://example.com/a" }) });
    const decisionA = mockDecision(() => ({
      done: { noul: 0 },
      action: { choice: "open", confidence: 0.9 },
      url: { choice: "u1" },
      expect: { choice: "none" },
    }));
    const resultA = await runTask({
      bsk: mockA.bsk,
      decision: decisionA,
      startUrl: "https://example.com/a",
      data: { urls: ["https://evil.test/b"] },
      allowedHosts: ["example.com"],
      clock,
    });
    expect(resultA.status).toBe("escalated");
    expect(resultA.summary).toContain("拒绝打开不在 allowedHosts 白名单内的 URL");
    expect(resultA.summary).toContain("https://evil.test/b");
    expect(mockA.calls.navigate).toHaveLength(1); // 只有初始导航

    // B：初始在白名单内，点击后页面跳到白名单外主机。
    const mockB = mockBsk({ sync: (call) => ({ text: "@e1 button 去外站", url: call === 1 ? "https://example.com/start" : "https://evil.test/landing" }) });
    const decisionB = mockDecision(() => clickAnswer("@e1", "none"));
    const resultB = await runTask({ bsk: mockB.bsk, decision: decisionB, startUrl: "https://example.com/start", allowedHosts: ["example.com"], clock });
    expect(resultB.ok).toBe(false);
    expect(resultB.status).toBe("escalated");
    expect(resultB.summary).toContain("页面跳转到不在 allowedHosts 白名单内的主机");
    expect(resultB.summary).toContain("https://evil.test/landing");
    expect(decisionB.calls).toHaveLength(1);
    expect(mockB.calls.click).toHaveLength(1);
  });

  it("loop 层结构风险：fill 凭据输入框恒拦（allowRiskyActions=1 也拦）；press Enter 消息框默认拦", async () => {
    const clock = makeClock();
    // fill 密码（即使 allowRiskyActions=1）。
    const mockFill = mockBsk({ sync: () => ({ text: "@e1 textbox 密码" }) });
    const decisionFill = mockDecision(() => fillAnswer("@e1", "v0", "none"));
    const cfgRisky = makeConfig({ [BROWSER_SETTING_KEYS.allowRiskyActions]: "1" });
    const fillResult = await runTask({ bsk: mockFill.bsk, decision: decisionFill, data: { values: ["hunter2"] }, config: cfgRisky, clock });
    expect(fillResult.status).toBe("escalated");
    expect(fillResult.summary).toContain("凭据/支付类输入框");
    expect(fillResult.summary).toContain("密码");
    expect(fillResult.needsHuman).toContain("凭据类输入不自动填写");
    expect(mockFill.calls.fill).toHaveLength(0);
    expect(decisionFill.calls).toHaveLength(1);

    // press Enter 到 textarea 评论内容（默认不放行）。
    const mockEnter = mockBsk({ sync: () => ({ text: "@e1 textarea 评论内容" }) });
    const decisionEnter = mockDecision(() => pressAnswer("@e1", "Enter", "none"));
    const enterResult = await runTask({ bsk: mockEnter.bsk, decision: decisionEnter, clock });
    expect(enterResult.status).toBe("escalated");
    expect(enterResult.summary).toContain("按 Enter");
    expect(enterResult.summary).toContain("textarea 评论内容");
    expect(enterResult.needsHuman).toContain("消息");
    expect(mockEnter.calls.press).toHaveLength(0);

    // 同一 Enter 在 allowRiskyActions=1 时放行（结构信号可被显式配置放行；凭据输入除外）。
    const mockEnter2 = mockBsk({ sync: (call) => ({ text: "@e1 textarea 评论内容" }) });
    const decisionEnter2 = mockDecision((_args, call) => (call === 1 ? pressAnswer("@e1", "Enter", "none") : doneAnswer()));
    const enterOk = await runTask({ bsk: mockEnter2.bsk, decision: decisionEnter2, config: cfgRisky, clock });
    expect(enterOk.status).toBe("done");
    expect(mockEnter2.calls.press).toHaveLength(1);
  });

  it("loop：新增 label（发送/回复/关注等）默认拦截；allowRiskyActions=1 放行（label 语义不变）", async () => {
    const clock = makeClock();
    for (const desc of ["button 发送", "button 回复", "button 关注", "button 提交审核", "button 标记已读"]) {
      const mock = mockBsk({ sync: () => ({ text: `@e1 ${desc}` }) });
      const decision = mockDecision(() => clickAnswer("@e1", "none"));
      const result = await runTask({ bsk: mock.bsk, decision, clock });
      expect(result.status, desc).toBe("escalated");
      expect(result.summary, desc).toBe(`拒绝自动点击高风险元素 @e1（${desc}）。`);
      expect(mock.calls.click).toHaveLength(0);
    }
    // 放行开关打开后 label 高风险点击不再被拦。
    const mockOk = mockBsk({ sync: (call) => ({ text: "@e1 button 发送" }) });
    const decisionOk = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "none") : doneAnswer()));
    const ok = await runTask({ bsk: mockOk.bsk, decision: decisionOk, config: makeConfig({ [BROWSER_SETTING_KEYS.allowRiskyActions]: "1" }), clock });
    expect(ok.status).toBe("done");
    expect(mockOk.calls.click).toHaveLength(1);
  });

  it("tool：参数 schema 含 allowedHosts/approve/maxTurns/maxSeconds；approve=none 强制拒绝，缺省保持现有语义", async () => {
    const cfg = { [BROWSER_SETTING_KEYS.allowRiskyActions]: "1" };
    const makeCase = () => {
      const mock = mockBsk({ sync: () => ({ text: "@e1 button 立即支付" }) });
      const decision = mockDecision((_args, call) => (call === 1 ? clickAnswer("@e1", "none") : doneAnswer()));
      return { mock, decision };
    };
    const makeTool = (decision: ReturnType<typeof mockDecision>, mock: ReturnType<typeof mockBsk>, configTable: Record<string, string> = {}) =>
      browserTaskTool({
        getConfig: () => makeConfig(configTable),
        decision: decision as unknown as ReturnType<typeof import("./decision-client.js").createDecisionClient>,
        bsk: mock.bsk,
      });
    const first = makeCase();
    const schema = makeTool(first.decision, first.mock).parameters.properties as Record<string, unknown>;
    expect(schema).toHaveProperty("allowedHosts");
    expect(schema).toHaveProperty("approve");
    expect(schema).toHaveProperty("maxTurns");
    expect(schema).toHaveProperty("maxSeconds");
    expect((schema.approve as { enum?: string[] }).enum).toEqual(["acts", "none"]);

    // allowRiskyActions=1 时：缺省/acts → 允许点击支付（现有语义）；approve=none → 强制拒绝。
    const c1 = makeCase();
    const r1 = await makeTool(c1.decision, c1.mock, cfg).execute({ goal: "检查支付页", screenshot: "none" });
    expect(r1.status).toBe("done");
    expect(c1.mock.calls.click).toHaveLength(1); // 缺省 approve：允许点击
    expect(String(r1.summary)).not.toContain("拒绝自动点击高风险元素");

    const c2 = makeCase();
    const r2 = await makeTool(c2.decision, c2.mock, cfg).execute({ goal: "检查支付页", screenshot: "none", approve: "none" });
    expect(r2.status).toBe("needs_human");
    expect(String(r2.summary)).toContain("拒绝自动点击高风险元素");
    expect(c2.mock.calls.click).toHaveLength(0); // 没点

    // acts 显式等价缺省（放行由配置决定）。
    const c3 = makeCase();
    const r3 = await makeTool(c3.decision, c3.mock, cfg).execute({ goal: "检查支付页", screenshot: "none", approve: "acts" });
    expect(r3.status).toBe("done");
    expect(c3.mock.calls.click).toHaveLength(1);
  });

  it("tool：allowedHosts 越界 → needs_human；maxTurns 覆盖步数；maxSeconds 覆盖时长（fake clock）", async () => {
    // allowedHosts 越界。
    const mockHost = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const dHost = mockDecision(() => doneAnswer());
    const tHost = browserTaskTool({
      getConfig: () => makeConfig(),
      decision: dHost as unknown as ReturnType<typeof import("./decision-client.js").createDecisionClient>,
      bsk: mockHost.bsk,
    });
    const rHost = await tHost.execute({ goal: "打开页面", startUrl: "https://evil.test/x", allowedHosts: ["example.com"], screenshot: "none" });
    expect(rHost.status).toBe("needs_human");
    expect(String(rHost.summary)).toContain("allowedHosts 白名单");
    expect(mockHost.calls.navigate).toHaveLength(0);
    const req = rHost.request as { message?: string } | undefined;
    expect(String(req?.message || "")).toContain("allowedHosts");

    // maxTurns=1 → 达到最大步数 1（loop 的 maxSteps 被覆盖）。
    const clockTurn = makeClock();
    const mockTurn = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const dTurn = mockDecision(() => clickAnswer("@e1", "none"));
    const tTurn = browserTaskTool({
      getConfig: () => makeConfig(),
      decision: dTurn as unknown as ReturnType<typeof import("./decision-client.js").createDecisionClient>,
      bsk: mockTurn.bsk,
      now: () => clockTurn.t,
      sleep: clockTurn.sleep,
    });
    const rTurn = await tTurn.execute({ goal: "点一下", maxTurns: 1, screenshot: "none" });
    expect(rTurn.status).toBe("max_steps");
    expect(String(rTurn.summary)).toContain("达到最大步数 1");
    expect(dTurn.calls).toHaveLength(1);

    // maxSeconds=1 → 1000ms 预算；决策调用消耗 1.2s 后下一步开始即超时。
    const clockSec = makeClock();
    const mockSec = mockBsk({ sync: () => ({ text: "@e1 button 下一步" }) });
    const dSec = mockDecision(() => {
      clockSec.t += 1200;
      return clickAnswer("@e1", "none");
    });
    const tSec = browserTaskTool({
      getConfig: () => makeConfig(),
      decision: dSec as unknown as ReturnType<typeof import("./decision-client.js").createDecisionClient>,
      bsk: mockSec.bsk,
      now: () => clockSec.t,
      sleep: clockSec.sleep,
    });
    const rSec = await tSec.execute({ goal: "点一下", maxSeconds: 1, screenshot: "none" });
    expect(rSec.status).toBe("max_steps");
    expect(String(rSec.summary)).toContain("超过总时长预算 1000ms");
    expect(dSec.calls).toHaveLength(1);
  });

  it("tool：trace 渲染带 verified/后置条件；后置条件未通过时 warnings 与 request 说明原因", async () => {
    const clock = makeClock();
    const mock = mockBsk({ sync: () => ({ text: "@e1 button 开始" }) });
    const d = mockDecision(() => clickAnswer("@e1", "text_absent:v0"));
    const t = browserTaskTool({
      getConfig: () => makeConfig({ [BROWSER_SETTING_KEYS.checkTimeoutMs]: "400" }),
      decision: d as unknown as ReturnType<typeof import("./decision-client.js").createDecisionClient>,
      bsk: mock.bsk,
      now: () => clock.t,
      sleep: clock.sleep,
    });
    const r = await t.execute({ goal: "检查表单", data: { values: ["开始"] }, screenshot: "none" });
    expect(r.status).toBe("needs_human");
    expect(String(r.summary)).toContain("第 1 步未通过本地后置条件");
    expect(String((r.request as { message?: string })?.message || "")).toContain("不要自动重放该动作");
    expect((r.warnings as string[]).some((w) => w.includes("第 1 步未通过本地后置条件"))).toBe(true);
    const trace = r.trace as Array<Record<string, unknown>>;
    expect(trace[0]).toMatchObject({ action: "click", verified: false });
    expect(String((trace[0]?.check as { label?: string })?.label || "")).toContain("不再出现");
    // render 输出包含后置条件未通过标注。
    const out = (t as unknown as { output: { render: (a: unknown, v: Record<string, unknown>) => Array<{ text: string }> } }).output.render({}, r);
    expect(out[0]!.text).toContain("后置条件未通过");
    expect(out[0]!.text).toContain("步数：");
  });
});
