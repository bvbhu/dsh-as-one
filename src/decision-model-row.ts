/**
 * `@bvbhu/as-one/decision-model` —— browser_task 原生 TS 子组件行（2026-12-31 并入）。
 * 行名 2026-12-31 用户定案由 `@bvbhu/as-one/browser` 改为 `@bvbhu/as-one/decision-model`
 * （用户原话 `@bvbhu/asone/decision-model` 无法解析，按带连字符的包名落地；行 id 同步为
 * `as-one-decision-model`，locale 目录为 `locale/decision-model/`；工具名 `browser_task`、
 * web provider id 与 `browser.*` setting 键保持不变）。
 *
 * 源：`dsh-bsk-and-search-with-decision-model`（已包含旧
 * `dsh-BrowserSkill-with-decision-model`）。按用户定案**重写为 as-one 原生 TS 行**，
 * 不 vendor `.mjs` bundle；配置全部读 as-one `setting` 表（panel/constants.ts 的
 * SETTING_FIELDS），不引 schemastery、不写 profile volatile Config。
 *
 * 决策模型 = 兼容供应商 provider（`protocol = systemone`）：
 * - `browser.decision.provider` 指向 provider id，取 base_url + as-one credential 表的
 *   API Key（**不读 DSH 凭据中心**，密钥不落日志/响应）；
 * - `browser.decision.model / preset / timeoutMs`、`browser.observationMode` 仍走 setting。
 *
 * 能力（P1/P2/P3）：
 * - `ctx.inject(['tools'])` → `tools.register(browser_task)`；
 * - `ctx.inject(['web'])` → `registerSearchProvider` / `registerFetchProvider`
 *   注册 `browser-task` / `browser-task-fetch`，并按开关接管 web 搜索/抓取；
 * - 搜索池、抓取/浏览器回退、以图搜图（P2/P3 已接入）。
 *
 * 跨行只经 `asOneCore` 服务（runtime.getSetting / registry / vault），
 * 遵守 R1 行隔离（不 import 其它行模块）。
 */

import type { Context } from "./context-types.js";
import type { AsOneCoreService } from "./core-service.js";
import { readBrowserConfig } from "./browser/config.js";
import { createDecisionClient } from "./browser/decision-client.js";
import {
  decisionEndpointOf,
  markDecisionSourceFailed,
  markDecisionSourceOk,
  resolveDecisionPlan,
  resolveDecisionSource,
  type DecisionProviderDeps,
} from "./browser/credentials.js";
import { createDaemonManager } from "./browser/daemon-client.js";
import { createBskAdapter } from "./browser/bsk-adapter.js";
import { createBskCli } from "./browser/fetch/browser.js";
import { createPageFetcher } from "./browser/fetch/page.js";
import { createSearchPool } from "./browser/search/pool.js";
import { browserTaskTool } from "./browser/tool.js";
import { applyWebTakeover, createFetchProvider, createSearchProvider } from "./browser/web-providers.js";

export const name = "@bvbhu/as-one/decision-model";
export const inject = ["asOneCore", "tools", "web"];

/** 宿主 tools / web 服务形状（结构镜像，避免直接依赖宿主包类型）。 */
interface BrowserHostContext {
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void; error?: (msg: string) => void; debug?: (msg: string) => void };
  attachments?: { saveImage?: (input: { data: Buffer; mediaType: string; name: string }) => Promise<Record<string, unknown>> };
  inject(names: string[], callback: (sctx: BrowserHostContext) => void): void;
  effect(fn: () => void | (() => void), label?: string): void;
  tools: {
    register(def: unknown): () => void;
  };
  web: {
    registerSearchProvider(provider: unknown): () => void;
    registerFetchProvider(provider: unknown): () => void;
    listProviders?: () => { search?: Array<{ id: string }>; fetch?: Array<{ id: string }> };
  };
}

export function apply(ctx: Context): void {
  const host = ctx as unknown as BrowserHostContext & { get(name: string): unknown };
  const core = host.get("asOneCore") as AsOneCoreService | undefined;
  if (!core) {
    host.logger?.warn?.("[as-one] asOneCore service unavailable, browser row skipped");
    return;
  }
  const runtime = core.runtime;
  const logger = host.logger;
  // 每次调用现读 setting：面板改设置即刻生效，无需重组插件行。
  const getConfig = (): ReturnType<typeof readBrowserConfig> =>
    readBrowserConfig((key) => runtime.getSetting(key));

  const providerDeps: DecisionProviderDeps = {
    getProvider: (id: string) => runtime.registry.getProvider(id),
    vault: runtime.vault,
    // 决策聚合模型：as-one 逻辑模型表（有序成员）+ 端点健康表（冷却）。
    getLogicalModel: (name: string) => runtime.db.logicalModel.get(name),
    health: runtime.health,
  };

  const decision = createDecisionClient({
    getEndpoint: () => {
      const cfg = getConfig().decision;
      if (cfg.endpoint) return cfg.endpoint;
      const pdef = providerDeps.getProvider(cfg.provider);
      return pdef ? decisionEndpointOf(pdef.baseUrl, "") : cfg.presetEndpoint;
    },
    getModel: () => getConfig().decision.model,
    getTimeoutMs: () => getConfig().decision.timeoutMs,
    // 决策模型 Key 只从 as-one provider 凭据/vault 取（绝不记日志）。
    getKeys: async () => (await resolveDecisionSource(getConfig(), providerDeps)).keys,
    // 聚合模型（2026-12-31 用户定案）：browser.decision.logicalModel 非空时按成员顺序
    // 选第一个可用（systemone + 有凭据 + 未冷却）的成员；空/不存在/全不可用 → 返回 []
    // 让客户端回落上面的单 provider 回调，并把告警写日志。
    getSources: async () => {
      const plan = await resolveDecisionPlan(getConfig(), providerDeps);
      for (const warning of plan.warnings) logger?.warn?.(`[browser-task] ${warning}`);
      if (plan.mode !== "aggregate") return [];
      logger?.debug?.(`[browser-task] decision plan: logical=${plan.logicalModel} → ${plan.sources.map((s) => `${s.providerId}/${s.model}`).join(" → ")}`);
      return plan.sources;
    },
    // 同一成员失败 → 记冷却（下次调用跳过）；全部成员都失败 → 抛错，由上层回落单 provider。
    onSourceFailure: (source, error) => markDecisionSourceFailed(providerDeps.health, source, error),
    onSourceSuccess: (source) => markDecisionSourceOk(providerDeps.health, source),
    logger,
  });

  const daemon = createDaemonManager({ getConfig, logger });
  const bsk = createBskAdapter({ daemon, getConfig });
  // 搜索池 / 图搜的 API Key 一律从 DSH 凭据中心读（host ctx 传入），不落日志。
  const pool = createSearchPool({
    getConfig,
    ctx: host,
    logger,
    getDecision: async () => decision,
  });
  const bskCli = createBskCli({ getConfig, logger });
  const pageFetcher = createPageFetcher({ getConfig, logger, bskCli });

  host.inject(["tools"], (sctx) => {
    sctx.effect(() => {
      let dispose: (() => void) | undefined;
      try {
        dispose = sctx.tools.register(browserTaskTool({
          getConfig,
          decision,
          bsk,
          logger,
          ctx: host,
          dataDir: runtime.dataDir,
          saveImage: host.attachments?.saveImage,
        }));
      } catch (error) {
        logger?.error?.(`[browser-task] failed to register browser_task: ${error instanceof Error ? error.message : String(error)}`);
        return () => {};
      }
      return () => {
        try { dispose?.(); } catch { /* ignore */ }
        try { daemon.dispose(); } catch { /* ignore */ }
      };
    }, "browser-task: tool");
  });

  host.inject(["web"], (sctx) => {
    sctx.effect(() => {
      const disposers: Array<() => void> = [];
      const searchProvider = createSearchProvider({ getConfig, pool, logger });
      const fetchProvider = createFetchProvider({ getConfig, pageFetcher, logger });
      try {
        disposers.push(sctx.web.registerSearchProvider(searchProvider));
      } catch (error) {
        logger?.warn?.(`[browser-task] search provider registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        disposers.push(sctx.web.registerFetchProvider(fetchProvider));
      } catch (error) {
        logger?.warn?.(`[browser-task] fetch provider registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // 接管（P2/P3）：按 browser.takeoverSearch / browser.takeoverFetch 与当前
      // web 选择（未设置 / 官方默认 / 失效 id）决定是否经宿主 settings.mutate 改写。
      void applyWebTakeover({ ctx: host, getConfig, searchProvider, fetchProvider, logger }).catch((error) => {
        logger?.warn?.(`[browser-task] takeover failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return () => {
        for (const d of disposers) {
          try { d(); } catch { /* ignore */ }
        }
      };
    }, "browser-task: web providers");
  });

  logger?.info?.("[as-one] browser row ready (browser_task + search pool + fetch router + image search)");
}
