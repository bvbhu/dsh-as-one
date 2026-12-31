/**
 * browser_task 内循环 —— 移植自源插件 `src/browser/loop.js`。
 *
 * observe → 决策模型 → 执行一条预设指令 → 再观测。任务失败一律返回结构化结果，
 * 不向主模型抛异常；高风险动作默认拦截，needsHuman 如实上报。
 */

import type { BrowserConfig } from "./config.js";
import type { BskAdapter, BskObservation } from "./bsk-adapter.js";
import { DecisionError, type DecisionAskArgs, type DecisionAskResult } from "./decision-client.js";
import type { ScreenshotRecord } from "./screenshots.js";
import { buildStepQuestions, buildStepState, collectUrls, collectValues, describeAction, extractRefs, trimObservation, type RefItem } from "./prompt.js";
import {
  actionSignature,
  assessActionRisk,
  detectSignatureCycle,
  evaluateExpect,
  hashBase64,
  hostAllowed,
  isTransientDecisionFailure,
  normalizeAllowedHosts,
  parseExpectChoice,
  stateHashOf,
  type CycleDetection,
  type ExpectSpec,
} from "./check.js";

/** 高风险 label 规则已扩到 `check.ts`（RISKY_LABEL）；此处保留旧导出供外部引用。 */
export { isRiskyActionLabel as isRiskyLabel } from "./check.js";

/** 2027-01-01 P1 优化常量（借鉴 openSkydive/Mars；见 docs/p5-skydive-clones.md §5）。 */
/** 连续 N 个动作后状态哈希不变 → 停滞停止（沿用既有 3 步阈值，读类任务 readCompletion 豁免）。 */
export const STAGNANT_LIMIT = 3;
/** 循环检测窗口：最近 ≤12 步。 */
export const CYCLE_WINDOW = 12;
/** 同一动作签名序列连续重复次数。 */
export const CYCLE_REPEATS = 3;
/** 连续 N 轮决策调用失败 → 停止。 */
export const DECISION_FAILURE_LIMIT = 5;
/** 单轮决策调用的瞬时错误尝试次数（1 次初始 + 1 次重试）。 */
export const DECISION_TRANSIENT_ATTEMPTS = 2;
/** 后置条件本地轮询间隔（毫秒）。 */
export const CHECK_POLL_MS = 200;

function truncate(text: unknown, max: number): { text: string; truncated: boolean } {
  const value = String(text ?? "");
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

function probability(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

function controlBlocked(state: Record<string, unknown> | undefined): boolean {
  if (!state || typeof state !== "object") return false;
  return state.editing === true || ["human", "held", "unavailable"].includes(String(state.mode));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCodeOf(error: unknown): string {
  const e = error as { code?: string; name?: string } | null;
  return String(e?.code || e?.name || "ERROR");
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBudgetError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: string }).code === "BUDGET";
}

/** `tool.cooperate sync` 是只读的；导航后可能与 bfcache / 文档变化短暂竞态，短重试。 */
async function syncWithRetry(
  bsk: Pick<BskAdapter, "sync">,
  sessionId: string,
  { attempts = 4, baseDelayMs = 500, pause = sleep }: { attempts?: number; baseDelayMs?: number; pause?: (ms: number) => Promise<void> } = {},
): Promise<BskObservation> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await bsk.sync(sessionId);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const transient = /back\/forward cache|message channel is closed|wait and synchronize|observation changed|document changed during observation|observe again|control_context_invalid/i.test(message);
      if (!transient || attempt === attempts) throw error;
      await pause(baseDelayMs * attempt);
    }
  }
  throw lastError;
}

function summarizeResult(action: string, result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as Record<string, unknown>;
  switch (action) {
    case "open":
    case "back":
      return { reached: r.reached, finalUrl: r.final_url, errorText: r.error_text };
    case "click":
      return { tabId: r.tab_id, usedRef: r.used_ref };
    case "fill":
      return { tabId: r.tab_id, valueLength: r.value_length, formatted: r.formatted };
    case "press":
    case "scroll_down":
    case "scroll_up":
      return { tabId: r.tab_id };
    case "wait":
      return { waitedMs: r.waited_ms };
    default:
      return undefined;
  }
}

export interface LoopTraceEntry {
  step: number;
  action: string;
  url?: string;
  target?: string;
  valueIndex?: number;
  urlIndex?: number;
  key?: string;
  doneProb?: number;
  confidence?: number;
  result?: Record<string, unknown>;
  /** 2027-01-01：动作后置条件是否由宿主本地验证通过（true=已验证；false=未验证/未通过/未做）。 */
  verified?: boolean;
  /** 后置条件详情：kind/label/passed（true=通过，false=超时未通过，null=无可判定条件或不适用）/waitedMs/attempts/note/skipped。 */
  check?: {
    kind: string;
    label?: string;
    passed?: boolean | null;
    waitedMs?: number;
    attempts?: number;
    index?: number;
    note?: string;
    skipped?: string;
  };
  /** 页面状态哈希前 12 位（URL + 规范化文本 + 可选帧哈希）。 */
  stateHash?: string;
}

export interface LoopUsage {
  calls: number;
  input_tokens: number;
  output_tokens: number;
}

export interface LoopResult {
  ok: boolean;
  status: string;
  summary: string;
  needsHuman?: string;
  weakDone?: boolean;
  doneConfidence?: number;
  steps: number;
  trace: LoopTraceEntry[];
  usage: LoopUsage;
  final?: {
    url?: unknown;
    title?: unknown;
    pageTree: string;
    pageTreeTruncated: boolean;
    text: string;
    textTruncated: boolean;
    screenshot?: ScreenshotRecord;
  };
  error?: { code: string; message: string; effectState?: unknown; data?: unknown };
  /** 后置条件未通过时的结构化信息（status=escalated）。 */
  check?: { step: number; kind: string; label: string; passed: boolean; waitedMs?: number };
  /** 检测到周期循环时的结构化信息（status=escalated）。 */
  loop?: CycleDetection;
  screenshots?: ScreenshotRecord[];
  keptOpen?: boolean;
  sessionId?: string;
  cleanupError?: string;
}

function errorResult(error: unknown, trace: LoopTraceEntry[], usage: LoopUsage): LoopResult {
  const err = error as { data?: { effect_state?: unknown }; code?: string; name?: string; message?: string } | null;
  const data = err?.data && typeof err.data === "object" ? err.data as Record<string, unknown> : undefined;
  const effectState = data?.effect_state;
  const message = err?.message || String(error);
  if (/max_tokens is too small/i.test(message) || (err?.code === "invalid_params" && /observation/i.test(message))) {
    return {
      ok: false,
      status: "observation_budget",
      summary: "BrowserSkill 观察预算不足，未能读取当前页面（不是任务动作失败）。",
      needsHuman: "可直接重试本任务；插件已不再向 observe 传 0 预算。若仍失败，请检查浏览器扩展版本，或改用 bsk CLI + browser-skill 兜底。",
      error: { code: err?.code || "INVALID_PARAMS", message, effectState, data },
      steps: trace.length,
      trace,
      usage,
    };
  }
  const unknown = effectState === "unknown";
  return {
    ok: false,
    status: unknown ? "unknown_effect" : "error",
    summary: unknown ? "上一步动作的结果未知，已停止，不自动重试。" : `执行中断：${message}`,
    needsHuman: unknown ? "请先核对页面或业务状态；结果未知的动作不能自动重试。" : undefined,
    error: { code: err?.code || err?.name || "ERROR", message, effectState, data },
    steps: trace.length,
    trace,
    usage,
  };
}

export interface RunBrowserTaskArgs {
  goal: string;
  data?: Record<string, unknown>;
  startUrl?: string;
  maxSteps?: number;
  config: BrowserConfig;
  browser?: string;
  controller?: { name?: string; project?: string };
  bsk: BskAdapter;
  decision: { ask: (args: DecisionAskArgs) => Promise<DecisionAskResult> };
  logger?: { warn?: (msg: string) => void };
  capture?: (input: { png?: string; width?: number; height?: number; step: string | number; phase: string }) => Promise<ScreenshotRecord | null>;
  screenshots?: string;
  pageTree?: boolean;
  keepOpen?: boolean;
  now?: () => number;
  /** 2027-01-01：可注入的 sleep（测试用 fake clock 避免慢测）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 2027-01-01：打开/跳转 URL 的主机白名单（空/未给 = 不限制；命中列表才允许）。 */
  allowedHosts?: string[];
  /** 2027-01-01：高风险动作批准语义。"acts" 或省略 = 现有逐动作高风险检查；"none" = 强制拒绝自动高风险动作。 */
  approve?: "acts" | "none";
}

/** 主循环：失败返回结构化结果，永不因任务失败抛异常。 */
export async function runBrowserTask({
  goal,
  data = {},
  startUrl,
  maxSteps,
  config,
  browser,
  controller,
  bsk,
  decision,
  logger,
  capture,
  screenshots,
  pageTree,
  keepOpen,
  now = Date.now,
  sleep: pauseInput,
  allowedHosts: allowedHostsInput,
  approve,
}: RunBrowserTaskArgs): Promise<LoopResult> {
  const startedAt = now();
  const pause = pauseInput ?? sleep;
  const maxDuration = config.maxDurationMs || 180000;
  const allowedHosts = normalizeAllowedHosts(allowedHostsInput);
  /** 高风险自动动作是否允许：配置 allowRiskyActions 且任务未传 approve="none"。 */
  const allowRisky = config.allowRiskyActions && approve !== "none";
  const checkTimeoutMs = Math.max(200, Math.min(15000, Number(config.checkTimeoutMs) || 2000));
  const decisionLimit = Math.max(0, Number(config.maxDecisionCalls) || 0);
  const limit = Math.max(1, Math.min(30, Number(maxSteps) || config.maxSteps || 12));
  const shotMode = ["final", "every", "none"].includes(String(screenshots)) ? screenshots : config.screenshots || "final";
  const observeImages = config.decision.observationMode === "text+image";
  const includePageTree = pageTree === undefined ? config.pageTree !== false : pageTree !== false;
  const keepSessionOpen = keepOpen === undefined ? config.keepOpen === true : keepOpen === true;
  const trace: LoopTraceEntry[] = [];
  const history: string[] = [];
  const failedTargets = new Map<string, number>();
  const shots: ScreenshotRecord[] = [];
  let escalateRetried = false;
  let confidenceRetried = false;
  let scrollNudge = false;
  const usage: LoopUsage = { calls: 0, input_tokens: 0, output_tokens: 0 };
  let sessionId: string | null = null;
  let obs: BskObservation | null = null;
  let finalObs: BskObservation | null = null;
  let lastUrl = "";
  let lastText = "";
  let stagnant = 0;
  let lastStateHash = "";
  let lastCheckSummary = "";
  let consecutiveDecisionFailures = 0;
  const actionSignatures: string[] = [];
  const stateHashes: string[] = [];
  /** text+image 的当前视口帧（初始/上一步动作后抓取，供本步决策与状态哈希）。 */
  let currentFrame: { id: string; format: string; dataBase64: string } | null = null;
  let lastSentFrameHash = "";
  let lastFrameChangeStep = 0;
  let cleanupError: string | null = null;
  let result: LoopResult | null = null;

  const finalize = (observation: BskObservation | null): NonNullable<LoopResult["final"]> => {
    finalObs = observation || finalObs;
    const finalText = truncate(includePageTree ? finalObs?.text || "" : "", config.finalChars || 6000);
    return {
      url: finalObs?.state?.url,
      title: finalObs?.state?.title,
      pageTree: finalText.text,
      pageTreeTruncated: finalText.truncated,
      text: finalText.text,
      textTruncated: finalText.truncated,
    };
  };

  const takeShot = async (step: string | number, phase: string, observation: BskObservation | null): Promise<ScreenshotRecord | null> => {
    if (!capture || typeof bsk.screenshot !== "function" || !sessionId) return null;
    try {
      const shot = await bsk.screenshot(sessionId, { tabId: observation?.tabId });
      const record = await capture({ png: shot?.image_base64, width: shot?.width, height: shot?.height, step, phase });
      if (record) shots.push(record);
      return record;
    } catch (error) {
      logger?.warn?.(`[browser-task] screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  // text+image 观测：每步把当前视口作为 SenseNova Decision asset 发给决策模型。
  const viewportImage = async (): Promise<{ id: string; format: string; dataBase64: string } | null> => {
    if (!observeImages || typeof bsk.screenshot !== "function" || !sessionId) return null;
    try {
      const shot = await bsk.screenshot(sessionId, { tabId: obs?.tabId });
      if (!shot?.image_base64) return null;
      return { id: "screenshot", format: "png", dataBase64: shot.image_base64 };
    } catch (error) {
      logger?.warn?.(`[browser-task] viewport screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  /**
   * 决策调用统一入口（2027-01-01 P1）：
   * - 预算：`browser.maxDecisionCalls`（0=不限）；每次实际 ask（含瞬时错误重试）都计入 usage.calls；
   * - 瞬时错误（NETWORK/超时、HTTP 408/425/429/5xx、BAD_RESPONSE/FAILED）本轮内重试 1 次
   *   （总尝试 DECISION_TRANSIENT_ATTEMPTS 次），仍失败再交给外层的「连续 5 轮失败」计数；
   * - 非瞬时错误（NO_API_KEY/NO_ENDPOINT/NO_MODEL/HTTP 4xx 等）不重试，按旧行为立即停止。
   */
  const askDecision = async (args: DecisionAskArgs): Promise<DecisionAskResult> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= DECISION_TRANSIENT_ATTEMPTS; attempt += 1) {
      if (decisionLimit > 0 && usage.calls >= decisionLimit) {
        throw new DecisionError("BUDGET", `已达到每任务决策调用上限 ${decisionLimit} 次（含重试/复核调用）`);
      }
      usage.calls += 1;
      try {
        const res = await decision.ask(args);
        usage.input_tokens += res.usage?.input_tokens || 0;
        usage.output_tokens += res.usage?.output_tokens || 0;
        return res;
      } catch (error) {
        lastError = error;
        const transient = isTransientDecisionFailure(error);
        if (!transient || attempt === DECISION_TRANSIENT_ATTEMPTS) throw error;
        logger?.warn?.(`[browser-task] decision call transient failure (attempt ${attempt}/${DECISION_TRANSIENT_ATTEMPTS}): ${errorCodeOf(error)} ${errorMessageOf(error)}`);
        await pause(250 * attempt);
      }
    }
    throw lastError;
  };

  const budgetResult = (error: unknown): LoopResult => ({
    ok: false,
    status: "escalated",
    summary: `决策调用已达到每任务上限 ${decisionLimit} 次，任务停止。`,
    needsHuman: "任务未确认完成；可调大 browser.maxDecisionCalls，或拆分任务后重试。",
    error: { code: "BUDGET", message: errorMessageOf(error) },
    steps: trace.length,
    trace,
    usage,
    final: finalize(obs),
  });

  const decisionFailureResult = (error: unknown, rounds: number): LoopResult => ({
    ok: false,
    status: "escalated",
    summary: `连续 ${rounds} 轮决策调用失败，已停止（最后一次：${errorCodeOf(error)} ${errorMessageOf(error)}）。`,
    needsHuman: "决策模型连续不可用；请检查决策模型配置、网络或配额后重试。",
    error: { code: errorCodeOf(error), message: errorMessageOf(error) },
    steps: trace.length,
    trace,
    usage,
    final: finalize(obs),
  });

  const READ_GOAL = /(读出|读取|查看|确认|是什么|标题|内容|文字|文本|答案|read|extract|what is|title|heading)/i;
  const readGoal = READ_GOAL.test(String(goal || ""));
  const interactionDone = (): boolean => history.some((line) => /^(click|fill|press|back)\b.*→ 成功/.test(line));
  const readCompletion = (observation: BskObservation | null): LoopResult | null => {
    if (!readGoal || !interactionDone() || !observation || !(observation.text || "").trim()) return null;
    return {
      ok: true,
      status: "done",
      summary: "决策模型未能继续操作，但这是读取类任务且页面已加载（已执行过交互）；按读取完成返回，请核对页面树。",
      weakDone: true,
      steps: trace.length,
      trace,
      usage,
      final: finalize(observation),
    };
  };

  try {
    const started = await bsk.startSession({
      browser,
      taskName: String(goal || "").slice(0, 120),
      controller,
    });
    sessionId = started.sessionId;

    const urls = collectUrls({ goal, data, startUrl });
    if (urls.length && allowedHosts.length && !hostAllowed(urls[0]!, allowedHosts)) {
      // 2027-01-01：allowedHosts 白名单 —— 越界拒绝打开（不发起导航）。
      result = {
        ok: false,
        status: "escalated",
        summary: `目标 URL 主机不在 allowedHosts 白名单内，已拒绝打开：${urls[0]}`,
        needsHuman: `allowedHosts 只允许：${allowedHosts.join("、")}；请主模型或用户更换 URL，或由调用方调整白名单。`,
        steps: trace.length,
        trace,
        usage,
      };
    } else if (urls.length) {
      const url = urls[0];
      try {
        const nav = await bsk.navigate(sessionId, { url, timeoutMs: 30000 });
        trace.push({ step: 0, action: "open", url, result: summarizeResult("open", nav) });
      } catch (error) {
        result = errorResult(error, trace, usage);
      }
    }

    if (!result) {
      try {
        obs = await syncWithRetry(bsk, sessionId);
      } catch (error) {
        result = errorResult(error, trace, usage);
        if (!urls.length) {
          result.needsHuman = "BrowserSkill 新开的 Agent Window 初始页是 about:blank，无法观测；请在 goal、startUrl 或 data.urls 里给出要打开的网址。";
        }
      }
      finalObs = obs;
      lastUrl = obs?.state?.url ? String(obs.state.url) : "";
      if (!result && obs && shotMode === "every") await takeShot(0, "initial", obs);
    }

    // 2027-01-01：动作后的页面若跳转到白名单外主机（重定向/点击跳转）→ 停。
    if (!result && allowedHosts.length && !hostAllowed(obs?.state?.url ? String(obs.state.url) : "", allowedHosts)) {
      result = {
        ok: false,
        status: "escalated",
        summary: `当前页面主机不在 allowedHosts 白名单内：${String(obs?.state?.url || "(空)")}`,
        needsHuman: `allowedHosts 只允许：${allowedHosts.join("、")}；请核对后由主模型或用户继续。`,
        steps: trace.length,
        trace,
        usage,
        final: finalize(obs),
      };
    }

    if (!result && controlBlocked(obs?.state)) {
      result = {
        ok: false,
        status: "escalated",
        summary: "页面正由用户操作（共享控制未就绪），已停止。",
        needsHuman: "请用户完成当前操作后重试。",
        steps: trace.length,
        trace,
        usage,
        final: finalize(obs),
      };
    }

    // 初始状态：text+image 时先抓一帧（第 1 步决策 & 状态哈希共用；相同帧不重发）。
    lastText = obs?.text || "";
    stagnant = 0;
    if (!result && observeImages) currentFrame = await viewportImage();
    lastStateHash = stateHashOf({
      url: obs?.state?.url ? String(obs.state.url) : "",
      text: obs?.text || "",
      frameBase64: currentFrame?.dataBase64,
    });

    for (let step = 1; !result && step <= limit; step++) {
      if (now() - startedAt > maxDuration) {
        result = {
          ok: false,
          status: "timeout",
          summary: `超过总时长预算 ${maxDuration}ms，已停止。`,
          needsHuman: "任务未确认完成，可由主模型继续处理。",
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      const refs = extractRefs(obs?.text || "", config.maxTargets || 40);
      const excludedTargets = new Set([...failedTargets].filter(([, count]) => count >= 2).map(([ref]) => ref));
      const targetRefs = refs.filter((r) => !excludedTargets.has(r.ref));
      const candidateRefs = targetRefs.length ? targetRefs : refs;
      const values = collectValues(data, config.maxValues || 12);
      const stepUrls = collectUrls({ goal, data, startUrl });
      const observation = trimObservation(obs?.text || "", config.observationChars || 6000, { refs: candidateRefs });
      let state = buildStepState({
        goal,
        observation,
        refs,
        values,
        urls: stepUrls,
        history,
        step,
        maxSteps: limit,
        page: { url: obs?.state?.url ? String(obs.state.url) : undefined, title: obs?.state?.title ? String(obs.state.title) : undefined },
        // 2027-01-01：上一步是否 verified、预算剩余、是否用户占用。
        previousCheck: lastCheckSummary || undefined,
        userOccupied: controlBlocked(obs?.state),
        budget: {
          maxSteps: limit,
          remainingMs: Math.max(0, maxDuration - (now() - startedAt)),
          maxDurationMs: maxDuration,
          decisionCalls: usage.calls,
          maxDecisionCalls: decisionLimit,
          checkTimeoutMs,
        },
      });
      if (excludedTargets.size) {
        state += `\n已排除连续失败的目标：${[...excludedTargets].join("、")}（操作未生效，请改用其他可见元素）`;
      }
      if (scrollNudge) {
        state += "\n注意：上一次滚动没有改变页面观测（VOM 通常已包含整页内容）。如果任务是读取/查看信息且观测里已有答案，请选择 read 或 done，不要继续滚动。";
      }
      const { questions } = buildStepQuestions({ refs: candidateRefs, values, urls: stepUrls });

      // text+image：当前帧来自上一步动作后（或初始）抓取的视口截图；与上一步发送过的帧
      // 完全相同 → 不重复发图（images=[]），state 注明「画面自第 n 步未变」。
      let images: DecisionAskArgs["images"] = [];
      if (observeImages) {
        if (currentFrame) {
          const frameHash = hashBase64(currentFrame.dataBase64);
          if (lastSentFrameHash && frameHash === lastSentFrameHash) {
            state += `\n注意：画面自第 ${Math.max(1, lastFrameChangeStep)} 步未变（未重复发送截图），当前只提供文本观测；若判断依赖画面变化，请选择 wait 或带后置条件的动作。`;
          } else {
            images = [currentFrame];
            lastSentFrameHash = frameHash;
            lastFrameChangeStep = step;
            state += "\n当前视口截图：<asset:screenshot>（页面可见区域，用于判断视觉位置、遮挡和布局）";
          }
        }
      }

      // 决策调用：瞬时错误本轮重试 1 次；仍失败则记为连续 1 轮失败，连续 5 轮 → 停止。
      let decisionResult: DecisionAskResult | null = null;
      while (decisionResult === null) {
        try {
          decisionResult = await askDecision({ state, questions, images });
          consecutiveDecisionFailures = 0;
        } catch (error) {
          if (isBudgetError(error)) {
            result = budgetResult(error);
            break;
          }
          if (!isTransientDecisionFailure(error)) {
            // 非瞬时（配置/凭据/参数错误）：不重试、不耗 5 轮，按旧行为立即停止。
            result = errorResult(error, trace, usage);
            break;
          }
          consecutiveDecisionFailures += 1;
          const code = errorCodeOf(error);
          const message = errorMessageOf(error);
          logger?.warn?.(`[browser-task] decision call failed (round ${consecutiveDecisionFailures}/${DECISION_FAILURE_LIMIT}): ${code} ${message}`);
          trace.push({ step, action: "decision_failed", result: { error: message, code, consecutiveFailures: consecutiveDecisionFailures } });
          if (consecutiveDecisionFailures >= DECISION_FAILURE_LIMIT) {
            result = decisionFailureResult(error, consecutiveDecisionFailures);
            break;
          }
          if (now() - startedAt > maxDuration) {
            result = {
              ok: false,
              status: "timeout",
              summary: `超过总时长预算 ${maxDuration}ms，已停止。`,
              needsHuman: "任务未确认完成，可由主模型继续处理。",
              steps: trace.length,
              trace,
              usage,
              final: finalize(obs),
            };
            break;
          }
          await pause(Math.min(1000, 200 * consecutiveDecisionFailures));
        }
      }
      if (result || !decisionResult) break;

      let answers = decisionResult.answers || {};
      let doneProb = probability(answers.done?.noul);
      let action = String(answers.action?.choice || "");
      let actionConfidence = probability(answers.action?.confidence);
      let weakDone = false;
      const doneThreshold = config.doneThreshold ?? 0.6;

      if ((!action || action === "escalate" || !questions.action.criteria[action]) && !escalateRetried) {
        escalateRetried = true;
        const retryState = `${state}\n\n注意：上一步没有给出可执行的指令。页面观测文本已经包含页面内容，读取/查看类任务不需要额外动作；如果目标已达成请选择 done，只有确实无法继续时才选择 escalate。`;
        try {
          const retry = await askDecision({ state: retryState, questions, images });
          answers = retry.answers || {};
          doneProb = probability(answers.done?.noul);
          action = String(answers.action?.choice || "");
          actionConfidence = probability(answers.action?.confidence);
        } catch (error) {
          if (isBudgetError(error)) { result = budgetResult(error); break; }
          logger?.warn?.(`[browser-task] escalate re-check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (result) break;

      if (
        action
        && action !== "escalate"
        && questions.action.criteria[action]
        && actionConfidence < (config.minConfidence ?? 0.35)
        && !confidenceRetried
      ) {
        confidenceRetried = true;
        const retryState = `${state}\n\n注意：你上一次选择的动作（${action}）置信度只有 ${actionConfidence.toFixed(2)}，低于阈值 ${config.minConfidence}。请重新判断：如果页面已经显示任务所需的信息（读取/查看类任务），请选择 read 或 done；否则请选择更有把握的下一步动作。`;
        try {
          const retry = await askDecision({ state: retryState, questions, images });
          const retryAnswers = retry.answers || {};
          const retryAction = String(retryAnswers.action?.choice || "");
          if (retryAction && questions.action.criteria[retryAction]) {
            answers = retryAnswers;
            doneProb = probability(retryAnswers.done?.noul);
            action = retryAction;
            actionConfidence = probability(retryAnswers.action?.confidence);
          }
        } catch (error) {
          if (isBudgetError(error)) { result = budgetResult(error); break; }
          logger?.warn?.(`[browser-task] confidence re-check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (result) break;

      if (action === "done" && doneProb < doneThreshold) {
        const verifyState = `${state}\n\n注意：你上一次选择了 done，但完成概率只有 ${doneProb.toFixed(2)}，低于阈值 ${doneThreshold}。如果任务尚未真正完成，请选择下一步操作；如果确实已完成，请再次选择 done。`;
        try {
          const verify = await askDecision({ state: verifyState, questions, images });
          const verifyAnswers = verify.answers || {};
          const verifyAction = String(verifyAnswers.action?.choice || "");
          const verifyProb = probability(verifyAnswers.done?.noul);
          if (verifyAction && verifyAction !== "done") {
            answers = verifyAnswers;
            doneProb = verifyProb;
            action = verifyAction;
            actionConfidence = probability(verifyAnswers.action?.confidence);
          } else {
            answers = verifyAnswers;
            doneProb = verifyProb;
            action = "done";
            weakDone = verifyProb < doneThreshold;
          }
        } catch (error) {
          if (isBudgetError(error)) { result = budgetResult(error); break; }
          logger?.warn?.(`[browser-task] done verification failed: ${error instanceof Error ? error.message : String(error)}`);
          weakDone = true;
        }
      }
      if (result) break;

      const done = action === "done" && (doneProb >= doneThreshold || weakDone);

      // 后置条件（expect）：2027-01-01 P1 —— 动作后本地轮询验证；缺失/非法 → none（sent, not verified，不阻断）。
      const expectSpec: ExpectSpec = parseExpectChoice(answers.expect?.choice, values, stepUrls);

      const entry: LoopTraceEntry = {
        step,
        action: action || "none",
        target: answers.target?.choice ? String(answers.target.choice) : undefined,
        key: action === "press" ? (answers.key?.choice ? String(answers.key.choice) : undefined) : undefined,
        doneProb,
        confidence: actionConfidence,
      };

      if (done) {
        trace.push({ ...entry, action: "done", result: { done: true, weakDone } });
        result = {
          ok: true,
          status: "done",
          summary: weakDone
            ? `任务判定完成，但完成概率偏低（done=${doneProb.toFixed(2)} < ${doneThreshold}，已复核；第 ${step} 步）。`
            : `任务判定完成（done=${doneProb.toFixed(2)}，第 ${step} 步）。`,
          doneConfidence: doneProb,
          weakDone: weakDone || undefined,
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      if (!action || action === "escalate" || !questions.action.criteria[action]) {
        result = readCompletion(obs) || {
          ok: false,
          status: "escalated",
          summary: action
            ? `决策模型选择升级或无法执行（action=${action}，done=${doneProb.toFixed(2)}，conf=${actionConfidence.toFixed(2)}）。`
            : "决策模型没有返回下一步指令。",
          needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      if (actionConfidence < (config.minConfidence ?? 0.35)) {
        result = readCompletion(obs) || {
          ok: false,
          status: "escalated",
          summary: `动作选择置信度过低（${action}，${actionConfidence.toFixed(2)} < ${config.minConfidence}）。`,
          needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      const needsTarget = action === "click" || action === "fill" || action === "press";
      let target = answers.target?.choice ? String(answers.target.choice) : undefined;
      if (needsTarget) {
        if (!target || target === "none" || !questions.target?.criteria[target]) {
          result = readCompletion(obs) || {
            ok: false,
            status: "escalated",
            summary: `指令 ${action} 没有选中有效的目标元素。`,
            needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
        if (probability(answers.target?.confidence) < (config.minConfidence ?? 0.35)) {
          result = {
            ok: false,
            status: "escalated",
            summary: `目标元素置信度过低（${probability(answers.target?.confidence).toFixed(2)}）。`,
            needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
      } else {
        target = undefined;
      }

      let fillValue: string | undefined;
      if (action === "fill") {
        const choice = answers.value?.choice ? String(answers.value.choice) : "";
        const match = /^v(\d+)$/.exec(choice);
        if (!match || !values[Number(match[1])]) {
          result = {
            ok: false,
            status: "escalated",
            summary: "fill 指令没有选中有效的候选值。",
            needsHuman: "任务未完成；如页面需要输入文本，请主模型在 data.values 中提供候选值。",
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
        entry.valueIndex = Number(match[1]);
        fillValue = values[entry.valueIndex];
      }

      let openUrl: string | undefined;
      if (action === "open") {
        const choice = answers.url?.choice ? String(answers.url.choice) : "";
        const match = /^u(\d+)$/.exec(choice);
        if (!match || !stepUrls[Number(match[1])]) {
          result = {
            ok: false,
            status: "escalated",
            summary: "open 指令没有选中有效的 URL。",
            needsHuman: "任务未完成，请主模型提供 URL。",
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
        entry.urlIndex = Number(match[1]);
        openUrl = stepUrls[entry.urlIndex];
        if (allowedHosts.length && !hostAllowed(openUrl || "", allowedHosts)) {
          result = {
            ok: false,
            status: "escalated",
            summary: `拒绝打开不在 allowedHosts 白名单内的 URL：${openUrl}`,
            needsHuman: `allowedHosts 只允许：${allowedHosts.join("、")}；请选择其它 URL 或由调用方调整白名单。`,
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
      }

      let pressKey: string | undefined;
      if (action === "press") {
        const choice = answers.key?.choice ? String(answers.key.choice) : "";
        if (!choice || choice === "none") {
          result = {
            ok: false,
            status: "escalated",
            summary: "press 指令没有选中有效的按键。",
            needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
        pressKey = choice;
      }

      // 风险动作（2027-01-01 扩充）：label 规则 + 结构信号（凭据/支付输入框、消息框按 Enter）。
      // 结构信号不依赖模型对动作的描述放行：凭据输入恒拦；其余在 allowRiskyActions（且 approve!="none"）时放行。
      {
        const targetInfo = target ? refs.find((ref: RefItem) => ref.ref === target) : undefined;
        const risk = assessActionRisk({
          action,
          targetRef: target,
          targetDesc: targetInfo?.desc ?? "",
          pressKey,
          allowRiskyActions: allowRisky,
        });
        if (risk) {
          result = {
            ok: false,
            status: "escalated",
            summary: risk.summary,
            needsHuman: risk.needsHuman,
            steps: trace.length,
            trace,
            usage,
            final: finalize(obs),
          };
          break;
        }
      }

      entry.target = target;
      entry.action = action;
      trace.push(entry);
      history.push(describeAction({
        action,
        target,
        valueIndex: entry.valueIndex,
        urlIndex: entry.urlIndex,
        key: entry.key,
        doneProb,
        confidence: actionConfidence,
      }));

      if (action === "read") {
        entry.result = { read: true };
        result = {
          ok: true,
          status: "done",
          summary: `决策模型选择读取页面内容，任务完成（done=${doneProb.toFixed(2)}；页面树已随结果返回）。`,
          doneConfidence: doneProb,
          weakDone: doneProb < doneThreshold || undefined,
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      // 动作前状态（state_changed 后置条件的对照基准）。
      const preAction = {
        url: obs?.state?.url ? String(obs.state.url) : "",
        text: obs?.text || "",
      };
      let actionErrored = false;
      try {
        let actionResult: unknown;
        switch (action) {
          case "open":
            actionResult = await bsk.navigate(sessionId, { tabId: obs?.tabId, url: openUrl, contextId: obs?.contextId, timeoutMs: 30000 });
            break;
          case "click":
            actionResult = await bsk.click(sessionId, { tabId: obs?.tabId, ref: target, contextId: obs?.contextId });
            break;
          case "fill":
            actionResult = await bsk.fill(sessionId, { tabId: obs?.tabId, ref: target, value: fillValue, contextId: obs?.contextId });
            break;
          case "press":
            actionResult = await bsk.press(sessionId, { tabId: obs?.tabId, ref: target, key: pressKey, contextId: obs?.contextId });
            break;
          case "scroll_down":
          case "scroll_up":
            actionResult = await bsk.wheel(sessionId, {
              tabId: obs?.tabId,
              deltaY: action === "scroll_down" ? 600 : -600,
              ref: refs[0]?.ref,
              observationId: obs?.observationId,
              contextId: obs?.contextId,
            });
            break;
          case "back":
            actionResult = await bsk.back(sessionId, { tabId: obs?.tabId, contextId: obs?.contextId });
            break;
          case "wait":
            actionResult = await bsk.wait(800);
            break;
        }
        entry.result = summarizeResult(action, actionResult);
        history[history.length - 1] += " → 成功";
        if (target) failedTargets.delete(target);
      } catch (error) {
        const err = error as { data?: Record<string, unknown> } | null;
        const effectState = err?.data?.effect_state;
        const provenNoEffect = effectState === "none" || err?.data?.dispatched === false;
        const message = error instanceof Error ? error.message : String(error);
        const reason = typeof err?.data?.reason === "string" ? err.data.reason : "";
        const invisible = /hidden|not.?visible|no.?geometry|no.?box|no.?content.?quads/i.test(`${reason} ${message}`);
        entry.result = { error: message, effectState, provenNoEffect, invisible };
        if (!provenNoEffect) {
          history[history.length - 1] += " → 失败";
          result = errorResult(error, trace, usage);
          break;
        }
        history[history.length - 1] += " → 未生效（动作被拒绝，请换一个目标或动作）";
        const failKey = target || action;
        failedTargets.set(failKey, invisible ? 2 : (failedTargets.get(failKey) || 0) + 1);
        actionErrored = true;
      }

      obs = await syncWithRetry(bsk, sessionId, { pause });
      // 动作后置条件（expect）本地轮询：约 200ms 一次直到满足或超时；只轮询 bsk.sync，不调决策模型、不发图。
      // 动作本身报错/被拒（provenNoEffect）：按现有逻辑换目标继续，跳过后置条件验证并标 skipped。
      let checkOutcome: { passed: boolean; waitedMs: number; attempts: number } | null = null;
      if (actionErrored) {
        entry.verified = false;
        entry.check = { kind: expectSpec.kind, label: expectSpec.label, passed: null, skipped: "action_error" };
      } else if (!expectSpec.valid || expectSpec.kind === "none") {
        entry.verified = false;
        entry.check = { kind: "none", label: expectSpec.label, passed: null, note: "sent, not verified" };
      } else {
        const pollStart = now();
        let attempts = 0;
        let passed = false;
        for (;;) {
          attempts += 1;
          const curUrl = obs?.state?.url ? String(obs.state.url) : "";
          if (evaluateExpect(expectSpec, preAction, { url: curUrl, text: obs?.text || "" })) {
            passed = true;
            break;
          }
          const elapsed = now() - pollStart;
          if (elapsed >= checkTimeoutMs || controlBlocked(obs?.state)) break;
          await pause(Math.min(CHECK_POLL_MS, Math.max(1, checkTimeoutMs - elapsed)));
          try {
            obs = await syncWithRetry(bsk, sessionId, { pause });
          } catch (error) {
            logger?.warn?.(`[browser-task] check poll sync failed: ${errorMessageOf(error)}`);
            break;
          }
        }
        const waitedMs = Math.max(0, now() - pollStart);
        checkOutcome = { passed, waitedMs, attempts };
        entry.verified = passed;
        entry.check = {
          kind: expectSpec.kind,
          label: expectSpec.label,
          passed,
          waitedMs,
          attempts,
          ...(typeof expectSpec.index === "number" ? { index: expectSpec.index } : {}),
        };
        history[history.length - 1] += passed
          ? `（后置条件「${expectSpec.label}」已本地验证，等待 ${waitedMs}ms）`
          : `（后置条件「${expectSpec.label}」未通过，等待 ${waitedMs}ms）`;
      }
      finalObs = obs;
      const currentUrl = obs?.state?.url ? String(obs.state.url) : "";
      if (currentUrl !== lastUrl) {
        failedTargets.clear();
        lastUrl = currentUrl;
      }
      if (shotMode === "every") await takeShot(step, "after", obs);

      if (controlBlocked(obs?.state)) {
        result = {
          ok: false,
          status: "escalated",
          summary: "执行后共享控制显示用户正在操作，已停止。",
          needsHuman: "请用户完成当前操作后重试。",
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      // 后置条件未通过 → 停止并上报「第 k 步未通过本地后置条件」，不继续下一步、不自动重放。
      if (checkOutcome && !checkOutcome.passed) {
        result = {
          ok: false,
          status: "escalated",
          summary: `第 ${step} 步未通过本地后置条件：${expectSpec.label}（等待 ${checkOutcome.waitedMs}ms 超时；动作已执行，页面未出现预期变化）。`,
          needsHuman: `第 ${step} 步动作 ${action}${target ? ` ${target}` : ""} 已执行，但本地后置条件未在 ${checkTimeoutMs}ms 内满足；请核对页面后由主模型或用户继续（不要自动重放该动作）。`,
          check: { step, kind: expectSpec.kind, label: expectSpec.label, passed: false, waitedMs: checkOutcome.waitedMs },
          error: { code: "CHECK_FAILED", message: `后置条件未通过：${expectSpec.label}` },
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      // allowedHosts：动作后页面若跳到白名单外主机（点击跳转/重定向）→ 停。
      if (allowedHosts.length && !hostAllowed(currentUrl, allowedHosts)) {
        result = {
          ok: false,
          status: "escalated",
          summary: `页面跳转到不在 allowedHosts 白名单内的主机，已停止：${currentUrl || "(空)"}`,
          needsHuman: `allowedHosts 只允许：${allowedHosts.join("、")}；请核对后由主模型或用户继续。`,
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }

      // ── 状态哈希（2027-01-01）：URL + 规范化 VOM 文本 +（text+image 时）动作后的当前帧哈希 ──
      // 动作后的新帧同时留给下一步决策复用（相同帧不重复发图）。
      if (observeImages) currentFrame = await viewportImage();
      const text = obs?.text || "";
      const textChanged = text !== lastText;
      if (textChanged) lastText = text;
      const stateHash = stateHashOf({ url: currentUrl, text, frameBase64: currentFrame?.dataBase64 });
      const stateChanged = stateHash !== lastStateHash;
      if (stateChanged) {
        stagnant = 0;
        lastStateHash = stateHash;
        scrollNudge = false;
      } else if (["click", "fill", "press", "scroll_down", "scroll_up"].includes(action) && !entry.result?.error) {
        stagnant += 1;
      }
      entry.stateHash = stateHash.slice(0, 12);
      actionSignatures.push(actionSignature({ action, target, key: pressKey, valueIndex: entry.valueIndex, urlIndex: entry.urlIndex }));
      stateHashes.push(stateHash);
      lastCheckSummary = entry.verified
        ? `第 ${step} 步 ${action}${target ? ` ${target}` : ""} 成功，后置条件「${expectSpec.label}」已本地验证（verified，等待 ${entry.check?.waitedMs ?? 0}ms）。`
        : entry.check?.skipped
          ? `第 ${step} 步 ${action}${target ? ` ${target}` : ""} 动作报错/被拒，未做后置条件验证（sent, not verified）。`
          : `第 ${step} 步 ${action}${target ? ` ${target}` : ""} 成功，但未验证（sent, not verified）。`;

      if ((action === "scroll_down" || action === "scroll_up") && !textChanged) {
        scrollNudge = true;
        history[history.length - 1] += "（滚动后观测未变化——页面内容已在观测中）";
        if (readGoal && interactionDone()) {
          const completion = readCompletion(obs);
          if (completion) {
            result = completion;
            break;
          }
        }
      }
      if (stagnant >= STAGNANT_LIMIT) {
        result = readCompletion(obs) || {
          ok: false,
          status: "escalated",
          summary: `连续 ${STAGNANT_LIMIT} 步页面状态没有变化（URL、页面文本${observeImages ? "、画面" : ""}均未变化），已停止以避免无效循环。`,
          needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }
      // 周期循环检测（2027-01-01）：最近 ≤12 步的动作签名序列重复 3 次且相位对齐的状态哈希相同。
      const cycle = detectSignatureCycle(actionSignatures, stateHashes, { window: CYCLE_WINDOW, repeats: CYCLE_REPEATS });
      if (cycle) {
        result = readCompletion(obs) || {
          ok: false,
          status: "escalated",
          summary: `检测到循环：最近 ${cycle.length} 步的动作序列（周期 ${cycle.period}）重复 ${cycle.repeats} 次且页面状态相同，已停止以避免无效循环。`,
          needsHuman: "任务未完成；页面回到了相同状态，请在当前页面换一种做法，或由主模型/用户接管。",
          loop: cycle,
          steps: trace.length,
          trace,
          usage,
          final: finalize(obs),
        };
        break;
      }
    }

    if (!result) {
      result = readCompletion(obs) || {
        ok: false,
        status: "max_steps",
        summary: `达到最大步数 ${limit}，任务未确认完成。`,
        needsHuman: "可增大 browser.maxSteps 或由主模型根据当前页面继续处理。",
        steps: trace.length,
        trace,
        usage,
        final: finalize(obs),
      };
    }

    if (!result.ok && sessionId) {
      try {
        const refreshed = await syncWithRetry(bsk, sessionId, { attempts: 2, baseDelayMs: 400, pause });
        if (refreshed) {
          obs = refreshed;
          finalObs = refreshed;
          result.final = finalize(refreshed);
        }
      } catch { /* 刷新失败保留上次观测 */ }
    }

    if (shotMode !== "none" && finalObs) {
      const finalShot = await takeShot("final", "final", finalObs);
      if (finalShot) result.final = { ...(result.final || finalize(finalObs)), screenshot: finalShot };
    }
  } catch (error) {
    result = errorResult(error, trace, usage);
    if (sessionId) {
      try {
        const refreshed = await syncWithRetry(bsk, sessionId, { attempts: 2, baseDelayMs: 400, pause });
        if (refreshed) {
          obs = refreshed;
          finalObs = refreshed;
        }
      } catch { /* ignore */ }
    }
    if (finalObs) result.final = finalize(finalObs);
    if (shotMode !== "none" && (obs || finalObs)) {
      const finalShot = await takeShot("final", "final", obs || finalObs);
      if (finalShot) result.final = { ...(result.final || finalize(obs || finalObs)), screenshot: finalShot };
    }
  } finally {
    if (sessionId && !keepSessionOpen) {
      try {
        await bsk.stopSession(sessionId);
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
        logger?.warn?.(`[browser-task] session stop failed: ${cleanupError}`);
      }
    }
  }

  if (!result.final && finalObs) result.final = finalize(finalObs);
  if (shots.length) result.screenshots = shots;
  if (sessionId && keepSessionOpen) {
    result.keptOpen = true;
    result.sessionId = sessionId;
  }
  if (cleanupError) result.cleanupError = cleanupError;
  return result;
}
