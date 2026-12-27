/**
 * 用量统计页「各供应商用量」二次展开回归钉（2026-12-27 用户反馈）。
 *
 * 现象：展开「其他」→ 某供应商 → 模型时，模型行只有 tokens 和百分比两列，
 * 缺「每请求平均耗时」—— 上层「minimax 1 个模型」行明明有 9.7s，
 * 深展开的「minimax-m3.1-flash」行却没有耗时列，且 usage-pct 右移、列不对齐。
 *
 * 数据层不是问题：panel/overview.ts 的 providerModels 已为 folded[].models[]
 * 算好 avg_latency_ms（L1560），panel/usage-latency.test.ts 也断言了该字段。
 * 缺的只是渲染 —— 二次展开分支（expanded[`pf:${f.key}`]）漏了 usage-lat span。
 *
 * 钉住：深展开模型行必须渲染 usage-lat（与 L892 普通展开行同形）。
 * 静态读源码（React 渲染不在 node 环境里跑），不发真实网络。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

describe("UsageStatsPage 各供应商用量二次展开接线(静态钉)", () => {
  it("「其他」→ 供应商 → 模型深展开行渲染每请求平均耗时(与 L892 普通展开行同形)", () => {
    const src = readFileSync(join(here, "..", "panel-ui", "pages", "UsageStatsPage.tsx"), "utf8");
    // 定位二次展开分支：expanded[`pf:${f.key}`] 之后的 usage-fold deep 块。
    const start = src.indexOf("expanded[`pf:${f.key}`]");
    expect(start).toBeGreaterThan(-1);
    const deepOpen = src.indexOf('className="usage-fold deep"', start);
    expect(deepOpen).toBeGreaterThan(start);
    // 深展开块内第一个 </div> 之前就是模型 subrow 的全部 span —— 正是要钉的行。
    const deepClose = src.indexOf("</div>", deepOpen);
    expect(deepClose).toBeGreaterThan(deepOpen);
    const deepRow = src.slice(deepOpen, deepClose);

    expect(deepRow).toContain('className="usage-subrow"');
    expect(deepRow).toContain('className="usage-lat" title="每请求平均耗时"');
    expect(deepRow).toContain("fmtAvgLatency(m.avg_latency_ms)");
    // 回归锁：修复前该块只有 name/val/pct 三个 span，usage-lat 不在深展开行里。
    expect(deepRow.indexOf('className="usage-lat"')).toBeGreaterThan(
      deepRow.indexOf('className="usage-pct"'),
    );
  });

  it("普通展开行(对照)同样渲染 usage-lat —— 两种展开列一致", () => {
    const src = readFileSync(join(here, "..", "panel-ui", "pages", "UsageStatsPage.tsx"), "utf8");
    // 普通展开:p.models.map 所在的 usage-fold 块(非 deep)。
    const start = src.indexOf("{p.models.map((m) => (");
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 700);
    expect(block).toContain('className="usage-lat" title="每请求平均耗时"');
    expect(block).toContain("fmtAvgLatency(m.avg_latency_ms)");
  });
});
