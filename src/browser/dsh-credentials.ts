/**
 * 搜索/图搜 API Key 读取 —— 一律走 **DSH 凭据中心**（2026-12-31 用户定案）。
 *
 * 与决策模型 Key（as-one provider vault，见 credentials.ts）严格分开：
 * 搜索/图搜 Key 不写进 as-one credential 表、不落日志/请求日志，也不在 settings
 * 里保存明文。凭据引用名即环境变量名（ANYSEARCH_API_KEY / DEEPSEEK_API_KEY /
 * EXA_API_KEY / SERPER_API_KEY / FIRECRAWL_API_KEY / SEARCHAPI_API_KEY /
 * TAVILY_API_KEY / SAUCENAO_API_KEY 等）。
 *
 * 宿主侧按源插件 `src/credentials.mjs` 的口径读 `ctx.get('credentials')`
 * （同时兼容 `ctx.credentials` / `ctx.remote.credentials`），失败回落
 * `process.env[ref]`；绝不打印 key 值。
 */

export interface DshCredentialsService {
  resolve?: (ref: string) => Promise<{ value?: string; source?: string } | string | undefined> | { value?: string } | undefined;
  describe?: (ref: string) => Promise<{ configured?: boolean; source?: string; writable?: boolean; masked?: string }>;
  set?: (ref: string, value: string) => Promise<unknown>;
  unset?: (ref: string) => Promise<unknown>;
}

export interface CredentialHost {
  get?: (name: string) => unknown;
  credentials?: DshCredentialsService;
  remote?: { credentials?: DshCredentialsService };
}

export function credentialsOf(ctx: unknown): DshCredentialsService | undefined {
  const host = ctx as CredentialHost | null | undefined;
  if (!host) return undefined;
  try {
    const fromGet = typeof host.get === "function" ? host.get("credentials") : undefined;
    if (fromGet && typeof fromGet === "object") return fromGet as DshCredentialsService;
  } catch {
    /* ignore */
  }
  return host.credentials ?? host.remote?.credentials ?? undefined;
}

/** Resolve one credential reference to its value, or '' when unconfigured. */
export async function resolveKey(ctx: unknown, ref: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const name = String(ref || "").trim();
  if (!name) return "";
  const credentials = credentialsOf(ctx);
  if (credentials?.resolve) {
    try {
      const resolved = await credentials.resolve(name);
      if (typeof resolved === "string" && resolved) return resolved;
      if (resolved && typeof resolved === "object" && resolved.value) return String(resolved.value);
    } catch {
      /* 凭据读取失败回落 env */
    }
  }
  return String(env[name] || "");
}

/** Split a stored credential into individual keys (newline/comma/space separated). */
export function parseKeyList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(parseKeyList);
  if (typeof value !== "string") return [];
  return value.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

/** Resolve one reference into a de-duplicated list of usable keys. */
export async function resolveKeys(ctx: unknown, ref: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return [...new Set(parseKeyList(await resolveKey(ctx, ref, env)))];
}

/** Configuration-surface view: never returns the secret value. */
export async function keyInfo(ctx: unknown, ref: string, env: NodeJS.ProcessEnv = process.env): Promise<{
  ref: string;
  configured: boolean;
  source: string;
  writable: boolean;
  masked?: string;
  error?: string;
}> {
  const name = String(ref || "").trim();
  const credentials = credentialsOf(ctx);
  if (credentials?.describe) {
    try {
      const info = await credentials.describe(name);
      return {
        ref: name,
        configured: Boolean(info?.configured) || Boolean(env[name]),
        source: info?.source || (env[name] ? "env" : "none"),
        writable: Boolean(info?.writable),
        ...(info?.masked ? { masked: info.masked } : {}),
      };
    } catch (error) {
      return {
        ref: name,
        configured: Boolean(env[name]),
        source: env[name] ? "env" : "none",
        writable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { ref: name, configured: Boolean(env[name]), source: env[name] ? "env" : "none", writable: false };
}
