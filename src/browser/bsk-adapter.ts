/**
 * BrowserSkill daemon RPC 适配 —— 移植自源插件 `src/browser/bsk-adapter.js`。
 *
 * 每个方法对应一次 daemon `IpcEnvelope` 请求；不另起 CLI 进程。
 * ⚠️ 踩坑记录：CLI 形态的 `bsk session start` 必须带 `--agent-name`
 * （见 `bskSessionStartArgs`，供 P3 的 CLI 兜底复用）；daemon RPC 的等价
 * 字段是 `controller.name` / `task_name`。`bsk` 可执行文件探测见 daemon-client.ts。
 */

import type { DaemonManager } from "./daemon-client.js";
import type { BrowserConfig } from "./config.js";

export interface BskSessionStartResult {
  sessionId: string;
  browserInstanceId?: string;
  agentWindowId?: string;
}

export interface BskObservation {
  text: string;
  observationId?: string;
  tabId?: number;
  truncated: boolean;
  dialogs: unknown[];
  contextId?: string;
  kind?: string;
  state?: Record<string, unknown>;
}

/** CLI `bsk session start` 参数（必须有 `--agent-name`，否则 daemon 拒绝）。 */
export function bskSessionStartArgs(opts: { agentName?: string; name?: string; project?: string } = {}): string[] {
  const args = ["session", "start", "--agent-name", opts.agentName || "DSH Browser Task"];
  if (opts.name) args.push("--name", opts.name);
  if (opts.project) args.push("--project", opts.project);
  return args;
}

export interface BskAdapter {
  startSession(args: { browser?: string; taskName?: string; controller?: { name?: string; project?: string } }): Promise<BskSessionStartResult>;
  observe(sessionId: string, opts?: { tabId?: number; contextId?: string; maxTokens?: number }): Promise<BskObservation>;
  sync(sessionId: string): Promise<BskObservation>;
  navigate(sessionId: string, opts?: { tabId?: number; url?: string; contextId?: string; timeoutMs?: number }): Promise<unknown>;
  back(sessionId: string, opts?: { tabId?: number; contextId?: string; timeoutMs?: number }): Promise<unknown>;
  click(sessionId: string, opts?: { tabId?: number; ref?: string; contextId?: string; timeoutMs?: number }): Promise<unknown>;
  fill(sessionId: string, opts?: { tabId?: number; ref?: string; value?: string; contextId?: string; timeoutMs?: number }): Promise<unknown>;
  press(sessionId: string, opts?: { tabId?: number; ref?: string; key?: string; contextId?: string; timeoutMs?: number }): Promise<unknown>;
  wheel(sessionId: string, opts?: { tabId?: number; deltaY?: number; ref?: string; observationId?: string; contextId?: string; timeoutMs?: number }): Promise<unknown>;
  wait(durationMs: number): Promise<unknown>;
  screenshot(sessionId: string, opts?: { tabId?: number; ref?: string; contextId?: string }): Promise<{ image_base64?: string; width?: number; height?: number }>;
  stopSession(sessionId: string): Promise<unknown>;
}

export function createBskAdapter({ daemon, getConfig }: { daemon: DaemonManager; getConfig: () => BrowserConfig }): BskAdapter {
  const readConfig = (): BrowserConfig => getConfig();
  const rpcTimeout = (): number => readConfig().bsk.rpcTimeoutMs;

  async function startSession({ browser, taskName, controller }: { browser?: string; taskName?: string; controller?: { name?: string; project?: string } } = {}): Promise<BskSessionStartResult> {
    const params: Record<string, unknown> = {
      controller: controller ?? { name: "DSH browser task", project: "browser_task" },
      focused: false,
      task_name: taskName,
    };
    if (browser) params.browser_instance_id = browser;
    const result = await daemon.call("session.start", params, { timeoutMs: readConfig().bsk.sessionStartTimeoutMs });
    const out = result as { session_id?: string; browser_instance_id?: string; agent_window_id?: string } | null;
    if (!out || typeof out.session_id !== "string" || !out.session_id) {
      throw new Error("BrowserSkill 没有返回 session_id（浏览器扩展可能未连接）");
    }
    return { sessionId: out.session_id, browserInstanceId: out.browser_instance_id, agentWindowId: out.agent_window_id };
  }

  async function observe(sessionId: string, { tabId, contextId, maxTokens = 0 }: { tabId?: number; contextId?: string; maxTokens?: number } = {}): Promise<BskObservation> {
    const params: Record<string, unknown> = { session_id: sessionId };
    if (tabId != null) params.tab_id = tabId;
    if (contextId) params.context_id = contextId;
    // `max_tokens: 0` 会被扩展拒绝（"max_tokens is too small..."）， omit 表示无界。
    if (Number.isFinite(maxTokens) && maxTokens > 0) params.max_tokens = Math.trunc(maxTokens);
    const result = await daemon.call("tool.observe", params, { timeoutMs: rpcTimeout() }) as Record<string, unknown>;
    return {
      text: typeof result?.text === "string" ? result.text : "",
      observationId: result?.observation_id as string | undefined,
      tabId: (result?.tab_id as number | undefined) ?? tabId,
      truncated: Boolean(result?.truncated),
      dialogs: (result?.dialogs as unknown[]) ?? [],
    };
  }

  async function sync(sessionId: string): Promise<BskObservation> {
    const result = await daemon.call("tool.cooperate", {
      session_id: sessionId,
      action: "sync",
      control_policy: "target",
      timeout_ms: 5000,
    }, { timeoutMs: rpcTimeout() }) as {
      context_id?: string;
      tab_id?: number;
      observation?: { text?: string; tab_id?: number; truncated?: boolean; dialogs?: unknown[]; observation_id?: string };
      observation_id?: string;
      state?: Record<string, unknown>;
      kind?: string;
    } | null;
    const contextId = result?.context_id as string | undefined;
    const tabId = (result?.tab_id as number | undefined) ?? (result?.observation?.tab_id as number | undefined);
    const state = result?.state as Record<string, unknown> | undefined;
    if (typeof result?.observation?.text === "string") {
      return {
        contextId,
        tabId,
        observationId: (result?.observation_id as string | undefined) ?? (result?.observation?.observation_id as string | undefined),
        text: result.observation.text,
        truncated: Boolean(result.observation.truncated),
        dialogs: result.observation.dialogs ?? [],
        kind: result?.kind as string | undefined,
        state,
      };
    }
    const fresh = await observe(sessionId, { tabId, contextId });
    return {
      contextId,
      tabId: fresh.tabId ?? tabId,
      observationId: (result?.observation_id as string | undefined) ?? fresh.observationId,
      text: fresh.text,
      truncated: fresh.truncated,
      dialogs: fresh.dialogs,
      kind: result?.kind as string | undefined,
      state,
    };
  }

  const callWithTimeout = async (method: string, params: Record<string, unknown>, extraMs = 0): Promise<unknown> =>
    daemon.call(method, params, { timeoutMs: rpcTimeout() + extraMs });

  return {
    startSession,
    observe,
    sync,
    navigate: (sessionId, { tabId, url, contextId, timeoutMs = 30000 } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId, url, wait_until: "load", timeout_ms: timeoutMs };
      if (tabId != null) params.tab_id = tabId;
      if (contextId) params.context_id = contextId;
      return callWithTimeout("tool.navigate", params, timeoutMs);
    },
    back: (sessionId, { tabId, contextId, timeoutMs = 15000 } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId, wait_until: "load", timeout_ms: timeoutMs };
      if (tabId != null) params.tab_id = tabId;
      if (contextId) params.context_id = contextId;
      return callWithTimeout("tool.navigate_back", params, timeoutMs);
    },
    click: (sessionId, { tabId, ref, contextId, timeoutMs = 10000 } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId, ref, context_id: contextId, timeout_ms: timeoutMs };
      if (tabId != null) params.tab_id = tabId;
      return callWithTimeout("tool.click", params, timeoutMs);
    },
    fill: (sessionId, { tabId, ref, value, contextId, timeoutMs = 10000 } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId, ref, value, context_id: contextId, timeout_ms: timeoutMs };
      if (tabId != null) params.tab_id = tabId;
      return callWithTimeout("tool.fill", params, timeoutMs);
    },
    press: (sessionId, { tabId, ref, key, contextId, timeoutMs = 10000 } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId, ref, key, context_id: contextId, timeout_ms: timeoutMs };
      if (tabId != null) params.tab_id = tabId;
      return callWithTimeout("tool.press", params, timeoutMs);
    },
    wheel: (sessionId, { tabId, deltaY, ref, observationId, contextId, timeoutMs = 10000 } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId, delta_x: 0, delta_y: deltaY, context_id: contextId, timeout_ms: timeoutMs };
      if (tabId != null) params.tab_id = tabId;
      if (ref) params.ref = ref;
      else if (observationId) params.observation_id = observationId;
      return callWithTimeout("tool.wheel", params, timeoutMs);
    },
    wait: (durationMs: number) =>
      daemon.call("tool.wait_ms", { duration_ms: Math.max(0, Math.min(25000, Math.trunc(durationMs))) }, { timeoutMs: rpcTimeout() }),
    screenshot: (sessionId, { tabId, ref, contextId } = {}) => {
      const params: Record<string, unknown> = { session_id: sessionId };
      if (tabId != null) params.tab_id = tabId;
      if (ref) params.ref = ref;
      if (contextId) params.context_id = contextId;
      return daemon.call("tool.screenshot", params, { timeoutMs: rpcTimeout() }) as Promise<{ image_base64?: string; width?: number; height?: number }>;
    },
    stopSession: (sessionId: string) => daemon.call("session.stop", { session_id: sessionId }, { timeoutMs: 60000 }),
  };
}
