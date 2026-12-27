/**
 * 压缩检测纯逻辑（从旧独立插件 `dsh-compact-status` 复制而来,as-one 不依赖它）。
 *
 * ## 为什么单独成模块
 * - 只做"从 ChatSnapshot 派生是否正在压缩"这一个纯函数族,组件本身保持薄;
 * - 单测可直接喂快照,不渲染 React。
 *
 * ## 判据（DSH ChatSnapshot 的节点语义, verified 口径）
 * - 自动压缩:`node.kind === 'compaction'` && `data.kind === 'compaction-progress'`
 *   && `data.status === 'running'`；
 * - 手动 `/compact`:`node.kind === 'manual-compaction'` && `data.compaction == null`
 *   && `data.command?.outcome == null`（命令尚未终结）。
 * 已结束/中断/失败的压缩、普通节点一律 false；节点集合缺失（未绑定会话）时 false。
 *
 * ⚠️ `isCompactingNode` 不检查 visibility：隐藏节点同样算运行中（与旧插件一致）。
 */

/** 单个 Chat 节点（鸭子类型,不 import 宿主类型）。 */
export type CompactingNode = {
  kind?: unknown;
  data?: unknown;
};

/** ChatSnapshot（鸭子类型）。 */
export type CompactingSnapshot = {
  nodes?: unknown;
};

export function isCompactingNode(node: unknown): boolean {
  if (node === null || typeof node !== "object") return false;
  const n = node as { kind?: unknown; data?: unknown };
  const data = n.data;
  if (n.kind === "compaction") {
    if (data === null || typeof data !== "object") return false;
    const d = data as { kind?: unknown; status?: unknown };
    return d.kind === "compaction-progress" && d.status === "running";
  }
  if (n.kind === "manual-compaction") {
    if (data === null || typeof data !== "object") return false;
    const d = data as { compaction?: unknown; command?: unknown };
    if (d.compaction != null) return false;
    const cmd = d.command;
    if (cmd === null || typeof cmd !== "object") return false;
    const outcome = (cmd as { outcome?: unknown }).outcome;
    return outcome == null;
  }
  return false;
}

export function isCompactingSnapshot(snapshot: unknown): boolean {
  if (snapshot === null || typeof snapshot !== "object") return false;
  const nodes = (snapshot as { nodes?: unknown }).nodes;
  if (nodes === null || typeof nodes !== "object") return false;
  const nodeObj = nodes as { values?: unknown };
  const values = typeof nodeObj.values === "function" ? nodeObj.values() : [];
  let iterable: unknown = values;
  if (iterable === null || iterable === undefined) return false;
  if (typeof (iterable as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== "function") {
    return false;
  }
  for (const node of iterable as Iterable<unknown>) {
    if (isCompactingNode(node)) return true;
  }
  return false;
}

/**
 * 状态词纯函数(2026-12-25 任务卡 badge-label-impl):压缩时优先显示「正在压缩」,
 * 否则沿用原口径「正在使用/预计使用」。compacting 优先级高于 in_flight。
 */
export function statusWordOf(route: { in_flight?: boolean } | null | undefined, compacting: boolean): string {
  if (compacting) return "正在压缩";
  return route?.in_flight ? "正在使用" : "预计使用";
}
