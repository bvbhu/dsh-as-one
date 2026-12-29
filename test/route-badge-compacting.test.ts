/**
 * 徽标状态词纯函数单测(2026-12-29 定案:按请求 purpose 判定,不再用 ChatSnapshot)。
 *
 * purpose 来自服务端在途租约(由 DSH 辅助调用的 options.purpose / 等价请求头透传):
 * - compaction → 正在压缩
 * - session-title → 正在生成会话标题
 * - auto-review → 正在自动审查
 * - translation → 正在翻译
 * - timeline-report → 正在生成时间线报告
 * - 其它 / 空 → 正在使用
 * - 空闲(in_flight=false / null) → 预计使用
 */
import { describe, expect, it } from "vitest";
import { statusWordOf } from "../src/client/compacting.js";

describe("statusWordOf(按 purpose)", () => {
  it("五种 DSH 辅助用途各有状态词", () => {
    expect(statusWordOf({ in_flight: true, purpose: "compaction" })).toBe("正在压缩");
    expect(statusWordOf({ in_flight: true, purpose: "session-title" })).toBe("正在生成会话标题");
    expect(statusWordOf({ in_flight: true, purpose: "auto-review" })).toBe("正在自动审查");
    expect(statusWordOf({ in_flight: true, purpose: "translation" })).toBe("正在翻译");
    expect(statusWordOf({ in_flight: true, purpose: "timeline-report" })).toBe("正在生成时间线报告");
  });

  it("未知 purpose / 空 purpose / null → 正在使用", () => {
    expect(statusWordOf({ in_flight: true, purpose: "future-kind" })).toBe("正在使用");
    expect(statusWordOf({ in_flight: true, purpose: "" })).toBe("正在使用");
    expect(statusWordOf({ in_flight: true, purpose: null })).toBe("正在使用");
    expect(statusWordOf({ in_flight: true })).toBe("正在使用");
    // 空白 purpose 归一
    expect(statusWordOf({ in_flight: true, purpose: "  " })).toBe("正在使用");
  });

  it("空闲(in_flight=false / null / undefined) → 预计使用", () => {
    expect(statusWordOf({ in_flight: false, purpose: "compaction" })).toBe("预计使用");
    expect(statusWordOf(null)).toBe("预计使用");
    expect(statusWordOf(undefined)).toBe("预计使用");
  });
});
