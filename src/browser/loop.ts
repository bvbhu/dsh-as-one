/**
 * browser_task 内循环 —— 移植自源插件 `src/browser/loop.js`。
 *
 * observe → 决策模型 → 执行一条预设指令 → 再观测。任务失败一律返回结构化结果，
 * 不向主模型抛异常；高风险动作默认拦截，needsHuman 如实上报。
 */

import type { BrowserConfig } from "./config.js";
import type { BskAdapter, BskObservation } from "./bsk-adapter.js";
import type { DecisionAskArgs, DecisionAskResult } from "./decision-client.js";
import type { ScreenshotRecord } from "./screenshots.js";
import { buildStepQuestions, buildStepState, collectUrls, collectValues, describeAction, extractRefs, trimObservation, type RefItem } from "./prompt.js";

const RISKY_LABEL = /(提交|支付|付款|购买|下单|确认订单|删除|清空|注销|退出登录|退出账号|解绑|转账|提现|确认删除|立即支付|立即购买|submit|pay now|purchase|delete|remove|place order|checkout|sign out|log out|unsubscribe)/i;

export function isRiskyLabel(desc: string): boolean {
  return RISKY_LABEL.test(String(desc || ""));
}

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

/** `tool.cooperate sync` 是只读的；导航后可能与 bfcache / 文档变化短暂竞态，短重试。 */
async function syncWithRetry(bsk: Pick<BskAdapter, "sync">, sessionId: string, { attempts = 4, baseDelayMs = 500 } = {}): Promise<BskObservation> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await bsk.sync(sessionId);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const transient = /back\/forward cache|message channel is closed|wait and synchronize|observation changed|document changed during observation|observe again|control_context_invalid/i.test(message);
      if (!transient || attempt === attempts) throw error;
      await sleep(baseDelayMs * attempt);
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
}: RunBrowserTaskArgs): Promise<LoopResult> {
  const startedAt = now();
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
    if (urls.length) {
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

    let lastText = obs?.text || "";
    let stagnant = 0;

    for (let step = 1; !result && step <= limit; step++) {
      if (now() - startedAt > (config.maxDurationMs || 180000)) {
        result = {
          ok: false,
          status: "timeout",
          summary: `超过总时长预算 ${config.maxDurationMs || 180000}ms，已停止。`,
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
      });
      if (excludedTargets.size) {
        state += `\n已排除连续失败的目标：${[...excludedTargets].join("、")}（操作未生效，请改用其他可见元素）`;
      }
      if (scrollNudge) {
        state += "\n注意：上一次滚动没有改变页面观测（VOM 通常已包含整页内容）。如果任务是读取/查看信息且观测里已有答案，请选择 read 或 done，不要继续滚动。";
      }
      const { questions } = buildStepQuestions({ refs: candidateRefs, values, urls: stepUrls });

      let images: DecisionAskArgs["images"] = [];
      if (observeImages) {
        const shot = await viewportImage();
        if (shot) {
          images = [shot];
          state += "\n当前视口截图：<asset:screenshot>（页面可见区域，用于判断视觉位置、遮挡和布局）";
        }
      }

      let decisionResult: DecisionAskResult;
      try {
        decisionResult = await decision.ask({ state, questions, images });
      } catch (error) {
        result = errorResult(error, trace, usage);
        break;
      }
      usage.calls += 1;
      usage.input_tokens += decisionResult.usage?.input_tokens || 0;
      usage.output_tokens += decisionResult.usage?.output_tokens || 0;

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
          const retry = await decision.ask({ state: retryState, questions, images });
          usage.calls += 1;
          usage.input_tokens += retry.usage?.input_tokens || 0;
          usage.output_tokens += retry.usage?.output_tokens || 0;
          answers = retry.answers || {};
          doneProb = probability(answers.done?.noul);
          action = String(answers.action?.choice || "");
          actionConfidence = probability(answers.action?.confidence);
        } catch (error) {
          logger?.warn?.(`[browser-task] escalate re-check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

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
          const retry = await decision.ask({ state: retryState, questions, images });
          usage.calls += 1;
          usage.input_tokens += retry.usage?.input_tokens || 0;
          usage.output_tokens += retry.usage?.output_tokens || 0;
          const retryAnswers = retry.answers || {};
          const retryAction = String(retryAnswers.action?.choice || "");
          if (retryAction && questions.action.criteria[retryAction]) {
            answers = retryAnswers;
            doneProb = probability(retryAnswers.done?.noul);
            action = retryAction;
            actionConfidence = probability(retryAnswers.action?.confidence);
          }
        } catch (error) {
          logger?.warn?.(`[browser-task] confidence re-check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      if (action === "done" && doneProb < doneThreshold) {
        const verifyState = `${state}\n\n注意：你上一次选择了 done，但完成概率只有 ${doneProb.toFixed(2)}，低于阈值 ${doneThreshold}。如果任务尚未真正完成，请选择下一步操作；如果确实已完成，请再次选择 done。`;
        try {
          const verify = await decision.ask({ state: verifyState, questions, images });
          usage.calls += 1;
          usage.input_tokens += verify.usage?.input_tokens || 0;
          usage.output_tokens += verify.usage?.output_tokens || 0;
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
          logger?.warn?.(`[browser-task] done verification failed: ${error instanceof Error ? error.message : String(error)}`);
          weakDone = true;
        }
      }

      const done = action === "done" && (doneProb >= doneThreshold || weakDone);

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

      if ((action === "click" || action === "press") && !config.allowRiskyActions) {
        const targetInfo = refs.find((ref: RefItem) => ref.ref === target);
        if (targetInfo && isRiskyLabel(targetInfo.desc)) {
          result = {
            ok: false,
            status: "escalated",
            summary: `拒绝自动点击高风险元素 ${target}（${targetInfo.desc}）。`,
            needsHuman: "该点击可能提交、支付、删除或造成不可逆后果；请主模型或用户确认后手动继续。",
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
      }

      obs = await syncWithRetry(bsk, sessionId);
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

      const text = obs?.text || "";
      const textChanged = text !== lastText;
      if (textChanged) {
        stagnant = 0;
        lastText = text;
        scrollNudge = false;
      } else if (["click", "fill", "press", "scroll_down", "scroll_up"].includes(action) && !entry.result?.error) {
        stagnant += 1;
      }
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
      if (stagnant >= 3) {
        result = readCompletion(obs) || {
          ok: false,
          status: "escalated",
          summary: "连续 3 步页面没有变化，已停止以避免无效循环。",
          needsHuman: "任务未完成，请主模型或用户根据当前页面继续处理。",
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
        const refreshed = await syncWithRetry(bsk, sessionId, { attempts: 2, baseDelayMs: 400 });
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
        const refreshed = await syncWithRetry(bsk, sessionId, { attempts: 2, baseDelayMs: 400 });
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
