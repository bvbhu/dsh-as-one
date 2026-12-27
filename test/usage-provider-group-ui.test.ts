/**
 * 「按供应商」统计维度的 UI 静态钉(2026-12-27 用户定案第三档 + 布局修正)。
 *
 * panel-ui/ 没有前端测试基建(见 settings-layout-classes.test.ts 的先例),
 * 只能静态钉源码。本文件钉:
 * 1. 统计维度 seg 有三个按钮(按真实模型 / 按聚合模型 / 按供应商),
 *    aria-pressed/on 与 group state 一致;
 * 2. 「模型用量」section 在 group=provider 下隐藏(渲染条件 group !== "provider");
 * 3. 「各供应商用量」section 在 group=logical 下隐藏(渲染条件 group !== "logical");
 *    —— 两个列表按统计维度互斥切换,model 模式两者都显示;
 * 4. KPI 卡片标题随 group 切换(最常用模型 / 最常用聚合模型 / 最常用供应商);
 * 5. seriesLabel / rowSub 的 provider 分支(不重复显示 provider/provider)。
 *
 * 后端聚合口径见 panel/usage-provider-group.test.ts。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(join(here, "..", "panel-ui", "pages", "UsageStatsPage.tsx"), "utf8");
const types = readFileSync(join(here, "..", "panel", "types.ts"), "utf8");
const overview = readFileSync(join(here, "..", "panel", "overview.ts"), "utf8");

describe("用量统计页「按供应商」维度接线(静态钉)", () => {
  it("类型契约:UsageGroup 三档含 provider", () => {
    expect(types).toMatch(/export type UsageGroup = "model" \| "logical" \| "provider"/);
  });

  it("后端归一化:provider 是合法档,未知值回退 model", () => {
    expect(overview).toContain(
      'group === "logical" || group === "provider" ? group : "model"',
    );
  });

  it("统计维度 seg:三个按钮齐全,aria-pressed/on 与 group state 一致", () => {
    for (const label of ["按真实模型", "按聚合模型", "按供应商"]) {
      // 按钮文案在 JSX 里独占一行(多行 button),只断言文案本身。
      expect(page, label).toContain(label);
    }
    expect(page).toContain('className={group === "provider" ? "on" : ""}');
    expect(page).toContain('aria-pressed={group === "provider"}');
    expect(page).toContain('onClick={() => setGroup("provider")}');
    // 旧两档的接线不被削弱。
    expect(page).toContain('className={group === "model" ? "on" : ""}');
    expect(page).toContain('className={group === "logical" ? "on" : ""}');
  });

  it("「模型用量」section:provider 模式隐藏(model/logical 保留)", () => {
    // 渲染条件必须精确钉在模型用量 section 之前(取该条件第一次出现的位置,
    // 其后紧跟的 h2 即模型用量标题)。
    const condIdx = page.indexOf('{group !== "provider" ? (');
    expect(condIdx, "模型用量 section 的渲染条件缺失").toBeGreaterThan(-1);
    const h2Idx = page.indexOf("<h2>模型用量</h2>", condIdx);
    expect(h2Idx).toBeGreaterThan(condIdx);
    // 条件闭合在 section 之后。
    const secEnd = page.indexOf("</section>", h2Idx);
    expect(page.indexOf(") : null}", secEnd)).toBeGreaterThan(secEnd);
  });

  it("「各供应商用量」section:logical 模式隐藏(model/provider 保留)", () => {
    const condIdx = page.indexOf('{group !== "logical" ? (');
    expect(condIdx, "各供应商用量 section 的渲染条件缺失").toBeGreaterThan(-1);
    const h2Idx = page.indexOf("<h2>各供应商用量</h2>", condIdx);
    expect(h2Idx).toBeGreaterThan(condIdx);
    const secEnd = page.indexOf("</section>", h2Idx);
    expect(page.indexOf(") : null}", secEnd)).toBeGreaterThan(secEnd);
  });

  it("两张列表的渲染条件互不串扰:model 两者都显示、provider 隐藏模型列表、logical 隐藏供应商列表", () => {
    // provider 条件只挡模型用量;logical 条件只挡各供应商用量。
    expect(page).not.toMatch(/\{group !== "provider"[\s\S]{0,200}各供应商用量/);
    expect(page).not.toMatch(/\{group !== "logical"[\s\S]{0,200}模型用量/);
  });

  it("KPI 卡片:三档标题切换(最常用模型 / 最常用聚合模型 / 最常用供应商)", () => {
    expect(page).toContain(
      '{group === "logical" ? "最常用聚合模型" : group === "provider" ? "最常用供应商" : "最常用模型"}',
    );
  });

  it("seriesLabel:provider 模式不加 provider/ 前缀(name 即供应商名)", () => {
    expect(page).toContain(
      'group === "logical" || group === "provider" || !s.provider ? s.name : `${s.provider}/${s.name}`',
    );
  });

  it("rowSub:provider 模式给「N 个模型」/「N 个供应商」辅助信息", () => {
    expect(page).toContain("if (group === \"provider\") {");
    expect(page).toContain("`${s.models.length} 个模型`");
    expect(page).toContain("`${s.folded?.length ?? 0} 个供应商`");
  });
});
