/**
 * 决策模型聚合（2026-12-31）：聚合模型页的 System One 决策模型候选 + 设置字段登记。
 *
 * - 候选目录 = getDeployments().deployments（聊天模型）+ getModelProviders() 里
 *   protocol === "systemone" 的 provider（模型名手填，预置默认值）；
 * - 不新增面板方法；systemone 仍不进聊天选择器 / 调度链（见 systemone-no-chat.test.ts）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  defaultDecisionModelOf,
  isSystemOneProtocol,
  mergeLogicalCatalog,
  systemOneCatalogOf,
  systemOneProvidersOf,
} from "../panel-ui/components/logical-model-systemone.js";
import { SETTING_FIELDS } from "../panel/constants.js";
import { BROWSER_SETTING_KEYS } from "../src/browser/config.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("System One 决策模型候选（逻辑模型编辑器）", () => {
  it("systemOneProvidersOf 只筛 protocol=systemone 的 provider，保序去重", () => {
    expect(systemOneProvidersOf([
      { id: "openai-p", protocol: "openai" },
      { id: "sensenova-decision", protocol: "systemone" },
      { id: "plugin-x", protocol: "plugin" },
      { id: "typesafe-decision", protocol: "SystemOne" },
      { id: "sensenova-decision", protocol: "systemone" },
    ])).toEqual(["sensenova-decision", "typesafe-decision"]);
    expect(systemOneProvidersOf([])).toEqual([]);
    expect(isSystemOneProtocol("systemone")).toBe(true);
    expect(isSystemOneProtocol("openai")).toBe(false);
    expect(isSystemOneProtocol(null)).toBe(false);
  });

  it("默认模型名：已知预设给默认值，未知 provider 用 id 兜底（仍可手动改）", () => {
    expect(defaultDecisionModelOf("sensenova-decision")).toBe("sensenova-decision");
    expect(defaultDecisionModelOf("typesafe-decision")).toBe("jev-latest");
    expect(defaultDecisionModelOf("aliyun-decision")).toBe("decision-model");
    expect(defaultDecisionModelOf("custom-decision")).toBe("custom-decision");
  });

  it("systemOneCatalogOf 给每个 systemone provider 一条候选", () => {
    expect(systemOneCatalogOf([
      { id: "sensenova-decision", protocol: "systemone" },
      { id: "typesafe-decision", protocol: "systemone" },
      { id: "openai-p", protocol: "openai" },
    ])).toEqual([
      { provider: "sensenova-decision", model: "sensenova-decision" },
      { provider: "typesafe-decision", model: "jev-latest" },
    ]);
  });

  it("mergeLogicalCatalog：部署候选在前、System One 候选在后，按 provider/model 去重", () => {
    const merged = mergeLogicalCatalog(
      [
        { provider: "openai-p", model: "gpt-x" },
        { provider: "sensenova-decision", model: "sensenova-decision" },
      ],
      [
        { id: "sensenova-decision", protocol: "systemone" },
        { id: "typesafe-decision", protocol: "systemone" },
      ],
    );
    expect(merged).toEqual([
      { provider: "openai-p", model: "gpt-x" },
      { provider: "sensenova-decision", model: "sensenova-decision" },
      { provider: "typesafe-decision", model: "jev-latest" },
    ]);
  });

  it("UI 接线：聚合模型页从 getModelProviders 取 System One 候选，编辑器对手填 provider 渲染输入框", () => {
    const page = readFileSync(join(root, "panel-ui/pages/models/LogicalModelsPage.tsx"), "utf8");
    expect(page).toContain("rendererApi.getModelProviders()");
    expect(page).toContain("mergeLogicalCatalog(");
    expect(page).toContain("systemOneProvidersOf(");
    // 编辑态 + 新建态两个编辑器都传 freeModelProviders。
    expect(page.match(/freeModelProviders=\{systemOneProviders\}/g)?.length).toBe(2);
    const editor = readFileSync(join(root, "panel-ui/components/LogicalModelEditor.tsx"), "utf8");
    expect(editor).toContain("freeModelProviders?: string[]");
    expect(editor).toContain("freeProviders.has(m.provider)");
    expect(editor).toContain("System One 决策模型");
    // 模型名手填：free provider 的模型单元格是文本输入框而不是 select。
    expect(editor).toMatch(/freeProviders\.has\(m\.provider\) \? \([\s\S]*?<input[\s\S]*?type="text"/);
  });

  it("设置字段 browser.decision.logicalModel 已登记（settings-page 维护 panel/constants.ts），config 键与之一致", () => {
    expect(BROWSER_SETTING_KEYS.decisionLogicalModel).toBe("browser.decision.logicalModel");
    const spec = SETTING_FIELDS.find((f) => f.key === "browser.decision.logicalModel");
    expect(spec, "missing setting field browser.decision.logicalModel").toBeDefined();
    expect(spec?.kind).toBe("str");
    expect(spec?.def).toBe("");
    expect(spec?.section).toBe("browser.decision");
  });
});
