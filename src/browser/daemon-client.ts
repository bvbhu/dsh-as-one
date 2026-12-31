/**
 * BrowserSkill daemon 客户端 —— 移植自源插件 `src/browser/daemon-client.js`。
 *
 * 踩过的坑（源 DETAILS.md 实测）：
 * - `bsk` 不一定在 PATH，实际位于 `~/.local/bin/bsk.exe` ⇒ `resolveBskExecutable`
 *   在 PATH 之后自动探测 `BSK_INSTALL_DIR` / `~/.local/bin`；
 * - CLI 的 `bsk session start` 需要 `--agent-name`（见 bsk-adapter / P3 的 CLI 兜底）；
 * - daemon 用 JSON-lines IPC（Windows named pipe / UDS），`call()` 每次新建连接。
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveBskHome, type BrowserConfig } from "./config.js";

export class BskRpcError extends Error {
  readonly code?: string;
  readonly data?: unknown;
  constructor({ code, message, data }: { code?: string; message?: string; data?: unknown } = {}) {
    super(message || code || "BrowserSkill RPC failed");
    this.name = "BskRpcError";
    this.code = code;
    this.data = data;
  }
}

export class DaemonUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}

export interface DaemonInfo {
  sock_path: string;
  [key: string]: unknown;
}

function expandHome(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(home, rawPath.slice(2));
  return rawPath;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (process.platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 自动探测 bsk 可执行文件：显式路径 → PATH → BSK_INSTALL_DIR → ~/.local/bin。 */
export function resolveBskExecutable(bskPath: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const home = env.USERPROFILE || env.HOME || homedir();
  const isWin = process.platform === "win32";
  const exe = isWin ? "bsk.exe" : "bsk";
  const raw = String(bskPath || "bsk").trim();
  if (raw && raw !== "bsk" && raw.toLowerCase() !== "bsk.exe") {
    const target = resolve(expandHome(raw, home));
    try {
      const stat = statSync(target);
      if (stat.isDirectory()) {
        const candidate = join(target, exe);
        return isExecutableFile(candidate) ? candidate : null;
      }
      if (stat.isFile()) return isExecutableFile(target) ? target : null;
    } catch {
      if (isWin && !target.toLowerCase().endsWith(".exe")) {
        const withExe = `${target}.exe`;
        return isExecutableFile(withExe) ? withExe : null;
      }
      return null;
    }
    return null;
  }
  const sep = isWin ? ";" : ":";
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
  const dirs = String(env[pathKey] || "").split(sep).map((entry) => entry.trim()).filter(Boolean);
  const installDir = env.BSK_INSTALL_DIR ? resolve(expandHome(env.BSK_INSTALL_DIR, home)) : join(home, ".local", "bin");
  for (const dir of [...dirs, installDir]) {
    const candidate = join(dir, exe);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function readDaemonInfo(bskHome: string): DaemonInfo | null {
  try {
    const info: unknown = JSON.parse(readFileSync(join(bskHome, "daemon.json"), "utf8"));
    if (!info || typeof info !== "object" || typeof (info as DaemonInfo).sock_path !== "string" || !(info as DaemonInfo).sock_path) return null;
    return info as DaemonInfo;
  } catch {
    return null;
  }
}

/** 一次 JSON-lines IPC 请求/应答。 */
export function rpcOnce(info: DaemonInfo, method: string, params: unknown, timeoutMs: number): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const id = randomBytes(6).toString("hex");
    let settled = false;
    let buffer = "";
    let socket: ReturnType<typeof connect> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket?.destroy(); } catch { /* ignore */ }
      if (error) reject(error);
      else resolvePromise(value);
    };
    timer = setTimeout(() => {
      finish(new BskRpcError({ code: "TIMEOUT", message: `BrowserSkill daemon did not answer ${method} within ${timeoutMs}ms` }));
    }, timeoutMs);
    try {
      // `tcp://host:port` 仅用于测试沙箱；生产 daemon.json 是 named-pipe / UDS 路径。
      if (String(info.sock_path).startsWith("tcp://")) {
        const url = new URL(info.sock_path);
        socket = connect({ host: url.hostname, port: Number(url.port) });
      } else {
        socket = connect({ path: info.sock_path });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      finish(new DaemonUnavailableError(`BrowserSkill daemon connection failed: ${msg}`));
      return;
    }
    socket.setEncoding("utf8");
    socket.on("error", (error) => {
      finish(new DaemonUnavailableError(`BrowserSkill daemon connection failed: ${error.message}`));
    });
    socket.on("connect", () => {
      try {
        socket!.write(`${JSON.stringify({ id, method, params: params ?? {} })}\n`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        finish(new DaemonUnavailableError(`BrowserSkill daemon write failed: ${msg}`));
      }
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: { id?: string; event?: unknown; error?: { code?: string; message?: string; data?: unknown }; result?: unknown };
        try { message = JSON.parse(line); } catch { continue; }
        if (message.event !== undefined) continue;
        if (message.id !== id) continue;
        if (message.error) finish(new BskRpcError(message.error));
        else finish(null, message.result);
        return;
      }
    });
    socket.on("close", () => {
      if (!settled) finish(new DaemonUnavailableError("BrowserSkill daemon closed the connection"));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export interface DaemonManager {
  call(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
  ensureDaemon(): Promise<DaemonInfo>;
  ping(timeoutMs?: number): Promise<DaemonInfo | null>;
  readonly bskHome: string;
  readonly ownedPid: number | null;
  dispose(): void;
}

export function createDaemonManager({
  getConfig,
  logger,
  env = process.env,
}: {
  getConfig: () => BrowserConfig;
  logger?: { info?: (msg: string) => void };
  env?: NodeJS.ProcessEnv;
}): DaemonManager {
  const currentBskHome = (): string => resolveBskHome(getConfig(), env);
  const log = (message: string): void => logger?.info?.(`[browser-task] ${message}`);
  let ownedChild: ReturnType<typeof spawn> | null = null;
  let starting: Promise<DaemonInfo> | null = null;
  let disposed = false;

  async function ping(timeoutMs = 2000): Promise<DaemonInfo | null> {
    const info = readDaemonInfo(currentBskHome());
    if (!info) return null;
    try {
      await rpcOnce(info, "system.ping", {}, timeoutMs);
      return info;
    } catch {
      return null;
    }
  }

  async function ensureDaemon(): Promise<DaemonInfo> {
    if (disposed) throw new DaemonUnavailableError("BrowserSkill daemon manager is disposed");
    const existing = await ping();
    if (existing) return existing;
    const cfg = getConfig();
    const bskHome = currentBskHome();
    if (cfg.bsk.manageDaemon === false) {
      throw new DaemonUnavailableError(`BrowserSkill daemon 未运行（${bskHome} 无响应）。请先运行 "bsk daemon start --foreground"，或启用 browser.bsk.manageDaemon。`);
    }
    if (starting) return starting;
    starting = (async () => {
      const executable = resolveBskExecutable(cfg.bsk.path, env);
      if (!executable) {
        throw new DaemonUnavailableError("找不到 bsk 可执行文件。请安装 BrowserSkill CLI，或配置 browser.bsk.path / browser.bsk.home。");
      }
      if (!ownedChild || ownedChild.exitCode !== null) {
        ownedChild = spawn(executable, ["daemon", "start", "--foreground", "--daemon-idle", "24h"], {
          env: { ...env, BSK_HOME: bskHome, BSK_AUTO_START: "0" },
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        ownedChild.on("error", (error) => log(`daemon spawn error: ${error.message}`));
        ownedChild.unref();
        log(`started bsk daemon (pid ${ownedChild.pid ?? "?"})`);
      }
      const deadline = Date.now() + cfg.bsk.daemonReadyTimeoutMs;
      while (Date.now() < deadline) {
        await delay(250);
        const info = await ping(1500);
        if (info) return info;
        if (ownedChild && ownedChild.exitCode !== null) break;
      }
      throw new DaemonUnavailableError(`BrowserSkill daemon did not become ready within ${cfg.bsk.daemonReadyTimeoutMs}ms`);
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  async function call(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<unknown> {
    const timeout = opts.timeoutMs ?? getConfig().bsk.rpcTimeoutMs;
    const info = readDaemonInfo(currentBskHome());
    if (info) {
      try {
        return await rpcOnce(info, method, params, timeout);
      } catch (error) {
        if (!(error instanceof DaemonUnavailableError)) throw error;
      }
    }
    const ensured = await ensureDaemon();
    return rpcOnce(ensured, method, params, timeout);
  }

  return {
    call,
    ensureDaemon,
    ping,
    get bskHome() { return currentBskHome(); },
    get ownedPid() { return ownedChild?.pid ?? null; },
    dispose() {
      disposed = true;
      if (ownedChild && ownedChild.exitCode === null) {
        try { ownedChild.kill(); } catch { /* ignore */ }
      }
      ownedChild = null;
    },
  };
}
