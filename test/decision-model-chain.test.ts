/**
 * 决策模型档链（2027-01-01 用户定案）纯逻辑单测：
 * 两段直接列出所有决策模型、无 provider/model 选择器；空档链 = 全部按目录顺序。
 */
import { describe, expect, it } from "vitest";
import {
  decisionChainSections,
  effectiveDecisionChain,
  toggleDecisionInChain,
  type DecisionModelItem,
} from "../panel-ui/components/DecisionModelChain.js";

const ITEMS: DecisionModelItem[] = [
  { key: "sensenova-decision/sensenova-decision", provider: "sensenova-decision", model: "sensenova-decision" },
  { key: "typesafe-decision/jev-latest", provider: "typesafe-decision", model: "jev-latest" },
  { key: "typesafe-decision/jev-mini", provider: "typesafe-decision", model: "jev-mini" },
];

describe("决策模型档链两段分区", () => {
  it("空档链（首次默认）= 全部模型在档链，未入链为空", () => {
    const sections = decisionChainSections(ITEMS, []);
    expect(sections.inChain.map((i) => i.key)).toEqual(ITEMS.map((i) => i.key));
    expect(sections.outside).toEqual([]);
  });

  it("非空档链：按档链顺序出链内，其余进「没有在档链中的决策模型」", () => {
    const chain = ["typesafe-decision/jev-mini", "sensenova-decision/sensenova-decision"];
    const sections = decisionChainSections(ITEMS, chain);
    expect(sections.inChain.map((i) => i.key)).toEqual(chain);
    expect(sections.outside.map((i) => i.key)).toEqual(["typesafe-decision/jev-latest"]);
  });

  it("档链里的失效条目/重复项被忽略，不拖垮其余模型", () => {
    const sections = decisionChainSections(ITEMS, ["gone/x", "typesafe-decision/jev-latest", "typesafe-decision/jev-latest"]);
    expect(sections.inChain.map((i) => i.key)).toEqual(["typesafe-decision/jev-latest"]);
    expect(sections.outside.map((i) => i.key)).toEqual([
      "sensenova-decision/sensenova-decision",
      "typesafe-decision/jev-mini",
    ]);
  });

  it("effectiveDecisionChain：空串/空数组视为全部；非法输入回落全部", () => {
    expect(effectiveDecisionChain(ITEMS, [])).toEqual(ITEMS.map((i) => i.key));
    expect(effectiveDecisionChain(ITEMS, ["", "  "])).toEqual(ITEMS.map((i) => i.key));
  });
});

describe("加入/移出档链", () => {
  it("移出：从档链删除，进入未入链区；至少保留一条入链模型", () => {
    const first = toggleDecisionInChain(ITEMS, [], "typesafe-decision/jev-latest", false);
    expect(first).toEqual(["sensenova-decision/sensenova-decision", "typesafe-decision/jev-mini"]);
    const single = toggleDecisionInChain(ITEMS, ["sensenova-decision/sensenova-decision"], "sensenova-decision/sensenova-decision", false);
    expect(single).toEqual(["sensenova-decision/sensenova-decision"]);
  });

  it("加入：追加到档链末尾，不重复", () => {
    const chain = ["typesafe-decision/jev-mini"];
    expect(toggleDecisionInChain(ITEMS, chain, "sensenova-decision/sensenova-decision", true)).toEqual([
      "typesafe-decision/jev-mini",
      "sensenova-decision/sensenova-decision",
    ]);
    expect(toggleDecisionInChain(ITEMS, chain, "typesafe-decision/jev-mini", true)).toEqual(chain);
  });
});
