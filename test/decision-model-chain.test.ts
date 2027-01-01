/**
 * 决策模型档链（2027-01-01 用户定案）纯逻辑单测：
 * 两段直接列出所有决策模型、无 provider/model 选择器；纯拖动（无 ✕/＋ 按钮）：
 * 档链内排序、拖出档链进下方列表、下方拖入档链。
 */
import { describe, expect, it } from "vitest";
import {
  decisionChainSections,
  effectiveDecisionChain,
  previewDecisionChain,
  type DecisionModelItem,
} from "../panel-ui/components/DecisionModelChain.js";

const ITEMS: DecisionModelItem[] = [
  { key: "sensenova-decision/sensenova-decision", provider: "sensenova-decision", model: "sensenova-decision" },
  { key: "typesafe-decision/jev-latest", provider: "typesafe-decision", model: "jev-latest" },
  { key: "typesafe-decision/jev-mini", provider: "typesafe-decision", model: "jev-mini" },
];

describe("决策模型档链两段分区", () => {
  it("未配置（null）= 全部模型在档链，未入链为空", () => {
    const sections = decisionChainSections(ITEMS, null);
    expect(sections.inChain.map((i) => i.key)).toEqual(ITEMS.map((i) => i.key));
    expect(sections.outside).toEqual([]);
  });

  it("显式空档链（[]）= 全部模型在「没有在档链中的决策模型」，不启用任何决策模型", () => {
    const sections = decisionChainSections(ITEMS, []);
    expect(sections.inChain).toEqual([]);
    expect(sections.outside.map((i) => i.key)).toEqual(ITEMS.map((i) => i.key));
  });

  it("非空档链：按档链顺序出链内，其余进「没有在档链中的决策模型」", () => {
    const chain = ["typesafe-decision/jev-mini", "sensenova-decision/sensenova-decision"];
    const sections = decisionChainSections(ITEMS, chain);
    expect(sections.inChain.map((i) => i.key)).toEqual(chain);
    expect(sections.outside.map((i) => i.key)).toEqual(["typesafe-decision/jev-latest"]);
  });

  it("档链里的失效条目/重复项被忽略，不拖垮其余模型；全部失效回落默认全部", () => {
    const partial = decisionChainSections(ITEMS, ["gone/x", "typesafe-decision/jev-latest", "typesafe-decision/jev-latest"]);
    expect(partial.inChain.map((i) => i.key)).toEqual(["typesafe-decision/jev-latest"]);
    expect(partial.outside.map((i) => i.key)).toEqual([
      "sensenova-decision/sensenova-decision",
      "typesafe-decision/jev-mini",
    ]);
    expect(effectiveDecisionChain(ITEMS, ["gone/x"])).toEqual(ITEMS.map((i) => i.key));
  });
});

describe("纯拖动预览：档链内排序 / 拖出档链 / 拖入档链", () => {
  const chain = [
    "sensenova-decision/sensenova-decision",
    "typesafe-decision/jev-latest",
  ];

  it("档链内拖动：从第 1 位拖到末尾", () => {
    const view = previewDecisionChain(ITEMS, chain, "sensenova-decision/sensenova-decision", { zone: "chain", index: 2 });
    expect(view.inChain.map((i) => i.key)).toEqual([
      "typesafe-decision/jev-latest",
      "sensenova-decision/sensenova-decision",
    ]);
    expect(view.outside.map((i) => i.key)).toEqual(["typesafe-decision/jev-mini"]);
  });

  it("拖出档链到下方列表：从档链移除并追加到未入链区", () => {
    const view = previewDecisionChain(ITEMS, chain, "typesafe-decision/jev-latest", { zone: "outside" });
    expect(view.inChain.map((i) => i.key)).toEqual(["sensenova-decision/sensenova-decision"]);
    expect(view.outside.map((i) => i.key)).toEqual(["typesafe-decision/jev-mini", "typesafe-decision/jev-latest"]);
  });

  it("从下方列表拖入档链：插到指针所在缝隙", () => {
    const view = previewDecisionChain(ITEMS, chain, "typesafe-decision/jev-mini", { zone: "chain", index: 1 });
    expect(view.inChain.map((i) => i.key)).toEqual([
      "sensenova-decision/sensenova-decision",
      "typesafe-decision/jev-mini",
      "typesafe-decision/jev-latest",
    ]);
    expect(view.outside).toEqual([]);
  });

  it("全部拖出后档链为空（显式 []），可再从下方拖回", () => {
    const emptied = previewDecisionChain(ITEMS, ["sensenova-decision/sensenova-decision"], "sensenova-decision/sensenova-decision", { zone: "outside" });
    expect(emptied.inChain).toEqual([]);
    // 拖出档链的行追加到「没有在档链中的决策模型」末尾（原有顺序不变）。
    expect(emptied.outside.map((i) => i.key)).toEqual([
      "typesafe-decision/jev-latest",
      "typesafe-decision/jev-mini",
      "sensenova-decision/sensenova-decision",
    ]);
    const refilled = previewDecisionChain(ITEMS, [], "typesafe-decision/jev-mini", { zone: "chain", index: 0 });
    expect(refilled.inChain.map((i) => i.key)).toEqual(["typesafe-decision/jev-mini"]);
  });

  it("未入链行拖回未入链区 = 无变化；无目标 = 无变化", () => {
    expect(previewDecisionChain(ITEMS, chain, "typesafe-decision/jev-mini", { zone: "outside" })).toEqual(
      decisionChainSections(ITEMS, chain),
    );
    expect(previewDecisionChain(ITEMS, chain, "typesafe-decision/jev-mini", null)).toEqual(
      decisionChainSections(ITEMS, chain),
    );
  });
});
