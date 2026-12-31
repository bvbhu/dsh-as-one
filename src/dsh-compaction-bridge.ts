/**
 * DSH `compaction-basic` 配置写入桥（2026-12-31 用户定案）。
 *
 * 背景：设置页的「压缩摘要」（`route.compact`）不再做网关重路由，保存时要把所选
 * as-one 聚合模型写进 DSH 的 `compaction-basic` 行（summarizationProvider=as-one
 * + summarizationModel=<模型>；清空则移除两字段，回落会话当前模型）。
 *
 * 为什么不能直接把宿主 `settings` 服务交给面板：
 * - `dsh-settings` 的 `mutate/update/replace` 只接受 **volatile** 字段
 *   （`volatileForm(schema)` 为空的条目直接抛
 *   `Plugin entry "compaction-basic" has no volatile fields`）；
 * - 而 `@deepseek-ai/dsh-compaction-basic` 0.4.0-rc.2 的 `Config` 没有任何
 *   `.volatile()` 字段（对比 `dsh-web` 的 `searchProvider/fetchProvider` 是
 *   `.volatile()`）—— 压缩摘要模型不在 DSH 设置页可热改的表单里。
 *
 * 所以这里给面板一个**窄桥**（`DshSettingsBridge.mutate(ns, ops)`，ns 固定
 * `compaction-basic`），由宿主装配层决定真正怎么写：
 * 1. 若将来 DSH 把该行字段标成 volatile（`settings.describe()` 能列出该 ns），
 *    走 `settings.mutate(ns, ops)`（与宿主设置页同一写口）；
 * 2. 否则走 DSH 自己的 `configEditor.edit(entry, change)`：按插件 Config 校验
 *    新配置、原子写回 profile patch 并 reconcile 该行（DSH 配置编辑器同款路径；
 *    只重载 compaction-basic 行，不重启 DSH）。
 *
 * 取服务的方式与 `src/browser/web-providers.ts` 的 `settingsOf` 同款：
 * `ctx.get(name)` 惰性取，取不到返回 undefined（面板保存时静默跳过 DSH 写入）。
 */

import type { DshSettingsBridge } from "@as-one/panel/src/context.js";

export const COMPACTION_ENTRY_ID = "compaction-basic";

interface SettingsServiceLike {
  describe?: (opts: { redactSecrets: boolean }) => unknown;
  mutate?: (
    ns: string,
    ops: Array<{ op: string; path: string[]; value?: unknown }>,
    expectedRevision?: number,
  ) => Promise<unknown> | unknown;
}

interface ConfigEditorEntryLike {
  options?: { id?: string };
}

interface ConfigEditorServiceLike {
  entries?: () => ConfigEditorEntryLike[];
  edit?: (
    entry: ConfigEditorEntryLike,
    change: (raw: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<unknown> | unknown;
}

function serviceOf<T>(ctx: unknown, name: string): T | undefined {
  const host = ctx as { get?: (name: string) => unknown } | null | undefined;
  if (!host || typeof host.get !== "function") return undefined;
  try {
    const value = host.get(name);
    return value && typeof value === "object" ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

/** 只处理 summarizationProvider / summarizationModel 两个字段，其它配置原样保留。 */
function applySummarizationOps(
  raw: Record<string, unknown>,
  ops: ReadonlyArray<{ op: string; path: string[]; value?: unknown }>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw };
  for (const op of ops) {
    const key = op.path.length === 1 ? op.path[0] : undefined;
    if (key !== "summarizationProvider" && key !== "summarizationModel") continue;
    if (op.op === "set") next[key] = op.value;
    else delete next[key];
  }
  return next;
}

/**
 * 从宿主 ctx 取 settings / configEditor，拼出面板用的 `DshSettingsBridge`。
 * 两个服务都取不到（Electron 面板 / 老宿主 / 单测）→ undefined，面板跳过 DSH 写入。
 */
export function createCompactionSettingsBridge(ctx: unknown): DshSettingsBridge | undefined {
  const settings = serviceOf<SettingsServiceLike>(ctx, "settings");
  const editor = serviceOf<ConfigEditorServiceLike>(ctx, "configEditor");
  const hasSettings = typeof settings?.mutate === "function";
  const hasEditor = typeof editor?.edit === "function" && typeof editor?.entries === "function";
  if (!hasSettings && !hasEditor) return undefined;

  return {
    async mutate(ns, ops) {
      if (ns !== COMPACTION_ENTRY_ID) {
        throw new Error(`不支持写入 DSH 配置行:${ns}`);
      }
      // 1) 将来若 compaction-basic 出现在 settings.describe() 里（字段变 volatile），
      //    优先走宿主 settings.mutate，与 DSH 设置页同一写口。
      let listedInSettings = false;
      if (typeof settings?.describe === "function") {
        try {
          const rows = await settings.describe({ redactSecrets: false });
          listedInSettings =
            Array.isArray(rows) &&
            rows.some((row) => (row as { ns?: unknown } | null)?.ns === COMPACTION_ENTRY_ID);
        } catch {
          /* describe 失败/不可用 → 走 configEditor */
        }
      }
      // 只吞 describe 的错；mutate 的错（如 revision 冲突）必须如实上抛给面板。
      if (listedInSettings && typeof settings?.mutate === "function") {
        await settings.mutate(ns, ops);
        return;
      }
      // 2) 当前 DSH：compaction-basic 的 Config 没有 volatile 字段，只能经
      //    configEditor.edit 持久化并 reconcile 该行。
      if (typeof editor?.edit !== "function" || typeof editor?.entries !== "function") {
        throw new Error("宿主没有可用的 DSH settings / configEditor 服务");
      }
      const entry = editor.entries().find((row) => row?.options?.id === COMPACTION_ENTRY_ID);
      if (entry === undefined) throw new Error(`DSH 配置里找不到 ${COMPACTION_ENTRY_ID} 行`);
      await editor.edit(entry, (raw) => {
        const base = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        return applySummarizationOps(base, ops);
      });
    },
  };
}
