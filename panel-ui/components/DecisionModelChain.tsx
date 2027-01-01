/**
 * 决策模型档链（2027-01-01 用户定案，参考调度优先级/逻辑模型档链的纯拖动交互）：
 * - 两段直接列出**所有** System One 决策模型：档链（按拖动顺序主备）+ 没有在档链中的决策模型；
 * - **不提供**供应商 / 模型选择器，也没有 ✕ / ＋ 按钮 —— 直接拖动：
 *   · 档链内拖动 = 调整主备顺序；
 *   · 把档链行拖到下方「没有在档链中的决策模型」= 移出档链；
 *   · 把下方行拖进档链 = 加入档链（插到指针所在缝隙）。
 * - `chain === null`（从未配置）= 默认全部模型按目录顺序在档链里；显式 `[]` = 全部移出（不启用任何决策模型）。
 */
import React from "react";
import { insertIndexAt, moveItemTo, type RowBand } from "./logical-model-dnd.js";

export interface DecisionModelItem {
  /** 完整决策模型 ID（`provider/model`），也是档链存储键。 */
  key: string;
  provider: string;
  model: string;
}

export type DecisionDropTarget = { zone: "chain"; index: number } | { zone: "outside" } | null;

/** `null` = 未配置（默认全部入链）；显式数组 = 按数组筛选定序（`[]` = 全部移出）。 */
export function effectiveDecisionChain(items: readonly DecisionModelItem[], chain: readonly string[] | null): string[] {
  if (chain === null) return items.map((item) => item.key);
  const known = new Set(items.map((item) => item.key));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of chain) {
    if (known.has(key) && !seen.has(key)) {
      out.push(key);
      seen.add(key);
    }
  }
  // 非空档链里的条目全部失效（模型被删）时回落默认全部；显式空数组保持为空（用户全部移出）。
  if (chain.length > 0 && out.length === 0) return items.map((item) => item.key);
  return out;
}

export function decisionChainSections(items: readonly DecisionModelItem[], chain: readonly string[] | null): {
  inChain: DecisionModelItem[];
  outside: DecisionModelItem[];
} {
  const active = effectiveDecisionChain(items, chain);
  const byKey = new Map(items.map((item) => [item.key, item]));
  const inChain = active.flatMap((key) => {
    const item = byKey.get(key);
    return item ? [item] : [];
  });
  const inside = new Set(active);
  return { inChain, outside: items.filter((item) => !inside.has(item.key)) };
}

/** 拖动预览（不修改入参）：把 `sourceKey` 按 `target` 重排/跨段移动后的两段结果。 */
export function previewDecisionChain(
  items: readonly DecisionModelItem[],
  chain: readonly string[] | null,
  sourceKey: string | null,
  target: DecisionDropTarget,
): { inChain: DecisionModelItem[]; outside: DecisionModelItem[] } {
  const current = decisionChainSections(items, chain);
  if (sourceKey === null || target === null) return current;
  const byKey = new Map(items.map((item) => [item.key, item]));
  const source = byKey.get(sourceKey);
  if (!source) return current;
  const inKeys = current.inChain.map((item) => item.key);
  const fromChain = inKeys.includes(sourceKey);
  if (target.zone === "chain") {
    if (fromChain) {
      const from = inKeys.indexOf(sourceKey);
      const nextKeys = moveItemTo(inKeys, from, target.index);
      return {
        inChain: nextKeys.flatMap((key) => { const item = byKey.get(key); return item ? [item] : []; }),
        outside: current.outside,
      };
    }
    const at = Math.max(0, Math.min(inKeys.length, Math.trunc(target.index)));
    const nextKeys = [...inKeys.slice(0, at), sourceKey, ...inKeys.slice(at)];
    return {
      inChain: nextKeys.flatMap((key) => { const item = byKey.get(key); return item ? [item] : []; }),
      outside: current.outside.filter((item) => item.key !== sourceKey),
    };
  }
  // target.zone === "outside"：把档链行移出档链（追加到未入链列表）；未入链行拖回未入链区 = 无变化。
  if (!fromChain) return current;
  const nextKeys = inKeys.filter((key) => key !== sourceKey);
  return {
    inChain: nextKeys.flatMap((key) => { const item = byKey.get(key); return item ? [item] : []; }),
    outside: [...current.outside, source],
  };
}

export function DecisionModelChain({ items, chain, busy, onChangeChain }: {
  items: DecisionModelItem[];
  chain: string[] | null;
  busy: boolean;
  onChangeChain: (next: string[]) => void;
}): React.JSX.Element {
  const sections = decisionChainSections(items, chain);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const chainListRef = React.useRef<HTMLDivElement | null>(null);
  const outsideListRef = React.useRef<HTMLDivElement | null>(null);
  const [dragKey, setDragKey] = React.useState<string | null>(null);
  const [dropTarget, setDropTarget] = React.useState<DecisionDropTarget>(null);
  const view = dragKey === null ? sections : previewDecisionChain(items, chain, dragKey, dropTarget);

  function clearRowStyles(): void {
    rootRef.current?.querySelectorAll<HTMLElement>(".nodeRow").forEach((row) => {
      row.style.transform = "";
    });
  }

  function onHandlePointerDown(sourceKey: string, sourceZone: "chain" | "outside", event: React.PointerEvent<HTMLSpanElement>): void {
    if (busy) return;
    event.preventDefault();
    const chainList = chainListRef.current;
    const outsideList = outsideListRef.current;
    if (!chainList || !outsideList) return;
    const readBands = (list: HTMLElement): RowBand[] => Array.from(list.querySelectorAll<HTMLElement>(".nodeRow")).map((row) => {
      const rect = row.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    const chainBands = readBands(chainList);
    const chainRect = chainList.getBoundingClientRect();
    const outsideRect = outsideList.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    let lastTarget: DecisionDropTarget = null;
    const startChainKeys = sections.inChain.map((item) => item.key);

    const applySourceTransform = (dx: number, dy: number): void => {
      const row = Array.from(rootRef.current?.querySelectorAll<HTMLElement>(".nodeRow") ?? [])
        .find((el) => el.dataset.key === sourceKey);
      if (!row) return;
      // 跨段预览时源行已重挂到目标列表；跟随指针只对仍留在原列表的源行有意义，
      // 否则相对新布局位置的 translate 会让它乱跳。
      if (row.dataset.zone !== sourceZone) {
        row.style.transform = "";
        return;
      }
      row.style.transform = `translate(${dx}px, ${dy}px) scale(1.01)`;
    };

    const computeTarget = (clientY: number): DecisionDropTarget => {
      const overChain = clientY >= chainRect.top - 18 && clientY <= chainRect.bottom + 18;
      const overOutside = clientY >= outsideRect.top - 18 && clientY <= outsideRect.bottom + 18;
      if (overChain) {
        return { zone: "chain", index: insertIndexAt(chainBands, clientY) };
      }
      if (overOutside) return { zone: "outside" };
      // 拖出档链区域（且不在下方列表上）= 移出档链；未入链行拖到空白处 = 取消。
      return sourceZone === "chain" ? { zone: "outside" } : null;
    };

    const cleanup = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.userSelect = "";
      clearRowStyles();
      setDragKey(null);
      setDropTarget(null);
    };

    const onMove = (ev: PointerEvent): void => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        started = true;
        document.body.style.userSelect = "none";
        setDragKey(sourceKey);
      }
      ev.preventDefault();
      const target = computeTarget(ev.clientY);
      const same = (lastTarget === null && target === null)
        || (lastTarget !== null && target !== null && lastTarget.zone === target.zone
          && (target.zone !== "chain" || (lastTarget.zone === "chain" && lastTarget.index === target.index)));
      if (!same) {
        lastTarget = target;
        setDropTarget(target);
      }
      applySourceTransform(ev.clientX - startX, ev.clientY - startY);
    };

    const finish = (commit: boolean): void => {
      const preview = commit && started && lastTarget !== null
        ? previewDecisionChain(items, chain, sourceKey, lastTarget)
        : null;
      cleanup();
      if (preview === null) return;
      const nextKeys = preview.inChain.map((item) => item.key);
      const unchanged = nextKeys.length === startChainKeys.length
        && nextKeys.every((key, index) => key === startChainKeys[index]);
      if (!unchanged) onChangeChain(nextKeys);
    };

    const onUp = (ev: PointerEvent): void => {
      if (ev.pointerId !== event.pointerId && ev.pointerType !== "mouse") return;
      finish(true);
    };
    const onCancel = (): void => finish(false);
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") finish(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKeyDown);
  }

  if (items.length === 0) {
    return (
      <p className="setting-card-intro">
        还没有决策模型 —— 在「其他供应商」页新建 protocol=System One 的 provider 并添加模型 ID。
      </p>
    );
  }

  const renderRow = (item: DecisionModelItem, zone: "chain" | "outside"): React.JSX.Element => (
    <div
      key={item.key}
      className={`nodeRow${dragKey === item.key ? " isDragSource" : ""}`}
      data-key={item.key}
      data-zone={zone}
    >
      <span
        className="dragHandle"
        title={zone === "chain" ? "拖动调整顺序 · 拖出档链即移出" : "拖入档链"}
        aria-label={`${item.provider}/${item.model} 的拖动手柄`}
        onPointerDown={(e) => onHandlePointerDown(item.key, zone, e)}
      >
        ⠿
      </span>
      <span className="nodeText" title={item.key}>
        <span className="nodeProvider">{item.provider}</span>
        <span className="nodeSlash">/</span>
        <span className="nodeModel">{item.model}</span>
      </span>
    </div>
  );

  return (
    <div className="decision-chain" ref={rootRef}>
      <div className="chainHead">
        <span className="fieldLabel">档链</span>
        <span className="chainHint">
          {dragKey !== null ? "松手落位 · 拖出档链即移出" : "拖动 ⠿ 调整优先级 · 拖出档链即移出"}
        </span>
      </div>
      <div ref={chainListRef} className={`nodeList${dragKey !== null ? " isDragging" : ""}`}>
        {view.inChain.length === 0 ? (
          <div className="nodeEmpty">（档链为空，不启用决策模型 —— 从下方拖入）</div>
        ) : view.inChain.map((item) => renderRow(item, "chain"))}
      </div>

      <div className="chainHead">
        <span className="fieldLabel">没有在档链中的决策模型</span>
        <span className="chainHint">拖动 ⠿ 加入档链</span>
      </div>
      <div ref={outsideListRef} className={`nodeList${dragKey !== null ? " isDragging" : ""}`}>
        {view.outside.length === 0 ? (
          <div className="nodeEmpty">（无）</div>
        ) : view.outside.map((item) => renderRow(item, "outside"))}
      </div>
    </div>
  );
}
