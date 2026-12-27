/**
 * 压缩检测纯函数单测（badge-label-impl / task-96）。
 *
 * 覆盖自动压缩 running/ended/interrupted/summary、手动 /compact 运行/成功/失败、
 * 普通节点、null/缺失、Map/values 快照。不渲染 React、不发网络。
 */
import { describe, expect, it } from "vitest";
import { isCompactingNode, isCompactingSnapshot, statusWordOf } from "../src/client/compacting.js";

function autoNode(status: string, kind = "compaction-progress") {
  return { kind: "compaction", data: { kind, status } };
}
function manualNode(over: { compaction?: unknown; outcome?: unknown; command?: unknown } = {}) {
  return {
    kind: "manual-compaction",
    data: {
      compaction: over.compaction ?? null,
      command: over.command ?? { outcome: over.outcome ?? null },
    },
  };
}
function snap(nodes: unknown) {
  return { nodes };
}

describe("isCompactingNode", () => {
  it("自动压缩 running → true;ended/interrupted/summary/非 progress → false", () => {
    expect(isCompactingNode(autoNode("running"))).toBe(true);
    for (const s of ["ended", "interrupted", "summary", "failed", "pending"]) {
      expect(isCompactingNode(autoNode(s)), s).toBe(false);
    }
    expect(isCompactingNode(autoNode("running", "other"))).toBe(false);
    expect(isCompactingNode({ kind: "compaction", data: null })).toBe(false);
    expect(isCompactingNode({ kind: "compaction" })).toBe(false);
  });

  it("手动 /compact:无 checkpoint 且命令未终结 → true;已终结/已落点 → false", () => {
    expect(isCompactingNode(manualNode())).toBe(true);
    expect(isCompactingNode(manualNode({ outcome: "success" }))).toBe(false);
    expect(isCompactingNode(manualNode({ outcome: "failure" }))).toBe(false);
    expect(isCompactingNode(manualNode({ compaction: { id: "cp1" } }))).toBe(false);
    expect(isCompactingNode({ kind: "manual-compaction", data: { compaction: null, command: null } })).toBe(false);
    expect(isCompactingNode({ kind: "manual-compaction", data: null })).toBe(false);
  });

  it("普通节点 / null / 非对象 → false", () => {
    expect(isCompactingNode({ kind: "message", data: { text: "hi" } })).toBe(false);
    expect(isCompactingNode(null)).toBe(false);
    expect(isCompactingNode(undefined)).toBe(false);
    expect(isCompactingNode("x")).toBe(false);
    expect(isCompactingNode(42)).toBe(false);
  });
});

describe("isCompactingSnapshot", () => {
  it("Map / values() 迭代器 / 普通数组都可;任一运行中节点即 true", () => {
    const running = autoNode("running");
    expect(isCompactingSnapshot(snap(new Map([["a", running]])))).toBe(true);
    expect(isCompactingSnapshot(snap({ values: () => [running][Symbol.iterator]() }))).toBe(true);
    expect(isCompactingSnapshot(snap([running]))).toBe(true);
    expect(isCompactingSnapshot(snap([manualNode()]))).toBe(true);
    expect(isCompactingSnapshot(snap([autoNode("ended"), manualNode()]))).toBe(true);
  });

  it("无运行中节点 / 空 / 缺失 → false;null/非对象不崩溃", () => {
    expect(isCompactingSnapshot(snap([autoNode("ended")]))).toBe(false);
    expect(isCompactingSnapshot(snap([]))).toBe(false);
    expect(isCompactingSnapshot(snap(new Map()))).toBe(false);
    expect(isCompactingSnapshot({})).toBe(false);
    expect(isCompactingSnapshot(null)).toBe(false);
    expect(isCompactingSnapshot(undefined)).toBe(false);
    expect(isCompactingSnapshot(snap(null))).toBe(false);
    expect(isCompactingSnapshot(snap({ values: null }))).toBe(false);
    expect(isCompactingSnapshot(snap({ values: 42 }))).toBe(false);
  });
});

describe("statusWordOf", () => {
  it("压缩优先「正在压缩」;否则 in_flight「正在使用」、空闲「预计使用」", () => {
    expect(statusWordOf({ in_flight: true }, true)).toBe("正在压缩");
    expect(statusWordOf({ in_flight: false }, true)).toBe("正在压缩");
    expect(statusWordOf(null, true)).toBe("正在压缩");
    expect(statusWordOf({ in_flight: true }, false)).toBe("正在使用");
    expect(statusWordOf({ in_flight: false }, false)).toBe("预计使用");
    expect(statusWordOf(null, false)).toBe("预计使用");
    expect(statusWordOf(undefined, false)).toBe("预计使用");
  });
});
