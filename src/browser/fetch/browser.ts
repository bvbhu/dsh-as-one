/**
 * BrowserSkill CLI adapter for the browser router / fallback
 * (移植自源插件 src/fetch/browser.mjs)。
 *
 * 每次调用是短命的 `bsk ... --json` 子进程；失败返回 null/false，绝不抛出路由。
 * ⚠️ `bsk session start` 必须带 `--agent-name`；`bsk` 不在 PATH 时由
 * resolveBskExecutable 自动探测 ~/.local/bin。
 */

import { execFile } from "node:child_process";
import { resolveBskExecutable } from "../daemon-client.js";
import type { BrowserConfig } from "../config.js";

interface ExecResult {
  ok: boolean;
  code: number | string;
  stdout: string;
  stderr: string;
  error: string;
}

function execBsk(bskPath: string, args: string[], { timeoutMs = 20000 }: { timeoutMs?: number } = {}): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    execFile(bskPath, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolvePromise({ ok: !error, code: (error as { code?: number | string } | null)?.code ?? 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: error?.message || "" });
    });
  });
}

function parseJson(text: string): Record<string, unknown> | null {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>; } catch { /* ignore */ }
    }
    return null;
  }
}

export interface BskTab {
  tabId?: number | string;
  url: string;
  title: string;
  scope: string;
}

function collectTabs(node: unknown, out: BskTab[] = [], depth = 0): BskTab[] {
  if (!node || typeof node !== "object" || depth > 5) return out;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === "object" && ((item as BskTab).url || (item as { tab_id?: unknown }).tab_id || (item as { tabId?: unknown }).tabId)) {
        const it = item as Record<string, unknown>;
        out.push({
          tabId: (it.tab_id ?? it.tabId ?? it.id) as number | string | undefined,
          url: String(it.url || ""),
          title: String(it.title || ""),
          scope: String(it.scope || it.kind || ""),
        });
      } else {
        collectTabs(item, out, depth + 1);
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "tabs" || key === "tab_list" || key === "tabList") collectTabs(value, out, depth + 1);
    else if (value && typeof value === "object" && depth < 3) collectTabs(value, out, depth + 1);
  }
  return out;
}

function deepestText(node: unknown, depth = 0): string {
  if (!node || typeof node !== "object" || depth > 6) return "";
  let best = "";
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (["text", "vom", "tree", "snapshot", "observation", "content", "html"].includes(key) && value.length > best.length) best = value;
    } else if (value && typeof value === "object") {
      const nested = deepestText(value, depth + 1);
      if (nested.length > best.length) best = nested;
    }
  }
  return best;
}

function normalizeUrlForMatch(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = "";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    for (const name of ["utm_source", "utm_medium", "utm_campaign", "ref"]) url.searchParams.delete(name);
    return url.toString();
  } catch {
    return String(raw || "").trim().toLowerCase();
  }
}

function urlMatches(target: string, candidate: string): boolean {
  const a = normalizeUrlForMatch(target);
  const b = normalizeUrlForMatch(candidate);
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.hostname === ub.hostname && ua.pathname === ub.pathname;
  } catch {
    return false;
  }
}

export interface BskCliObservation {
  text: string;
  url: string;
  title: string;
}

export interface BskCli {
  run(args: string[], timeoutMs?: number): Promise<Record<string, unknown> | null>;
  daemonAvailable(): Promise<boolean>;
  startSession(taskName?: string): Promise<string>;
  stopSession(sessionId: string): Promise<void>;
  listTabs(sessionId?: string): Promise<BskTab[]>;
  findOpenTab(targetUrl: string, opts?: { reuse?: boolean }): Promise<{ sessionId: string; tabId?: number | string; url: string; title: string; borrowed: boolean } | null>;
  observeSession(sessionId: string, tabId?: number | string): Promise<BskCliObservation | null>;
  openAndRead(url: string, opts?: { keepOpen?: boolean }): Promise<(BskCliObservation & { sessionId: string }) | null>;
  normalizeUrlForMatch(raw: string): string;
  urlMatches(target: string, candidate: string): boolean;
}

export function createBskCli({ getConfig, logger }: {
  getConfig: () => BrowserConfig;
  logger?: { debug?: (msg: string) => void; warn?: (msg: string) => void };
}): BskCli {
  const bskPath = (): string => resolveBskExecutable(getConfig().bsk.path) || getConfig().bsk.path;
  const baseArgs = (): string[] => {
    const cfg = getConfig();
    return cfg.bskHome ? ["--home", cfg.bskHome] : [];
  };

  async function run(args: string[], timeoutMs = 20000): Promise<Record<string, unknown> | null> {
    const result = await execBsk(bskPath(), [...baseArgs(), ...args, "--json"], { timeoutMs });
    if (!result.ok) {
      logger?.debug?.(`[browser-task] bsk ${args.join(" ")} failed: ${(result.stderr || result.stdout || result.error || "").slice(0, 200)}`);
      return null;
    }
    return parseJson(result.stdout);
  }

  async function daemonAvailable(): Promise<boolean> {
    // `bsk status` 非 JSON 输出但退出码 0 时也算可用。
    await run(["status"], 5000);
    return true;
  }

  async function startSession(taskName = "browser-task"): Promise<string> {
    // `bsk session start` 必须带 --agent-name（浏览器控制面板显示用）。
    const out = await run(["session", "start", "--agent-name", "DSH Browser Task", "--name", taskName, "--project", "browser_task"], 70000);
    const record = out as Record<string, unknown> | null;
    const nested = record?.session as Record<string, unknown> | undefined;
    const id = record?.session_id || record?.sessionId || nested?.session_id || nested?.id;
    return id ? String(id) : "";
  }

  async function stopSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    try { await run(["session", "stop", sessionId], 30000); } catch { /* best effort */ }
  }

  async function listTabs(sessionId?: string): Promise<BskTab[]> {
    const out = await run(["tab", "list", ...(sessionId ? ["--session", sessionId] : [])], 15000);
    return out ? collectTabs(out) : [];
  }

  async function findOpenTab(targetUrl: string, { reuse = true } = {}): Promise<{ sessionId: string; tabId?: number | string; url: string; title: string; borrowed: boolean } | null> {
    if (!reuse) return null;
    let candidates: BskTab[] = [];
    try {
      const listed = await run(["tab", "list"], 8000);
      candidates = listed ? collectTabs(listed) : [];
    } catch {
      candidates = [];
    }
    const match = candidates.find((tab) => urlMatches(targetUrl, tab.url));
    if (!match) return null;
    let sessionId = "";
    try {
      sessionId = await startSession("read page");
      if (!sessionId) return null;
      let borrowed = false;
      if (match.scope === "user" || match.scope === "") {
        borrowed = Boolean(await run(["tab", "borrow", String(match.tabId), "--session", sessionId], 65000));
      }
      return { sessionId, tabId: match.tabId, url: match.url, title: match.title, borrowed };
    } catch (error) {
      logger?.debug?.(`[browser-task] findOpenTab failed: ${error instanceof Error ? error.message : String(error)}`);
      if (sessionId) await stopSession(sessionId);
      return null;
    }
  }

  async function observeSession(sessionId: string, tabId?: number | string): Promise<BskCliObservation | null> {
    const args = ["observe", "--session", sessionId];
    if (tabId !== undefined && tabId !== null) args.push("--tab-id", String(tabId));
    const out = await run(args, 30000);
    if (!out) return null;
    const record = out as Record<string, unknown>;
    return {
      text: deepestText(out),
      url: String((record.state as Record<string, unknown> | undefined)?.url || record.url || (record.page as Record<string, unknown> | undefined)?.url || ""),
      title: String((record.state as Record<string, unknown> | undefined)?.title || record.title || (record.page as Record<string, unknown> | undefined)?.title || ""),
    };
  }

  async function openAndRead(url: string, { keepOpen = false } = {}): Promise<(BskCliObservation & { sessionId: string }) | null> {
    let sessionId = "";
    try {
      sessionId = await startSession("read page");
      if (!sessionId) return null;
      const opened = await run(["open", url, "--session", sessionId], 45000);
      const text = opened ? deepestText(opened) : "";
      const record = (opened ?? {}) as Record<string, unknown>;
      const observed = text.length > 50
        ? { text, url: String((record.state as Record<string, unknown> | undefined)?.url || record.url || url), title: String((record.state as Record<string, unknown> | undefined)?.title || record.title || "") }
        : await observeSession(sessionId);
      if (!keepOpen) await stopSession(sessionId);
      return observed ? { ...observed, sessionId } : null;
    } catch (error) {
      logger?.debug?.(`[browser-task] openAndRead failed: ${error instanceof Error ? error.message : String(error)}`);
      if (sessionId && !keepOpen) await stopSession(sessionId);
      return null;
    }
  }

  return { run, daemonAvailable, startSession, stopSession, listTabs, findOpenTab, observeSession, openAndRead, normalizeUrlForMatch, urlMatches };
}
