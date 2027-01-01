/**
 * 决策模型档链（2027-01-01 用户定案，参考 `LogicalModelEditor` 的档链视觉）：
 * - 两段直接列出**所有** System One 决策模型：档链（按拖动顺序主备）+ 没有在档链中的决策模型；
 * - **不提供**供应商 / 模型选择器 —— 模型 ID 在「其他供应商」页维护，这里只调顺序与是否入链；
 * - 档链内用 ⠿ 拖动调序，✕ 移出档链；未入档链列表用 ＋ 加入档链。
 */
import React from "react";
import { insertIndexAt, moveItemTo, type RowBand } from "./logical-model-dnd.js";

export interface DecisionModelItem {
  /** 完整决策模型 ID（`provider/model`），也是档链存储键。 */
  key: string;
  provider: string;
  model: string;
}

/** 空档链 = 首次默认（全部模型按目录顺序入链）；非空档链 = 只启用列出的模型。 */
export function effectiveDecisionChain(items: readonly DecisionModelItem[], chain: readonly string[]): string[] {
  if (chain.length === 0) return items.map((item) => item.key);
  const known = new Set(items.map((item) => item.key));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of chain) {
    if (known.has(key) && !seen.has(key)) {
      out.push(key);
      seen.add(key);
    }
  }
  // 档链里的条目全部失效（例如模型被删）时回落默认全部，避免页面变成空档链。
  return out.length === 0 ? items.map((item) => item.key) : out;
}

export function decisionChainSections(items: readonly DecisionModelItem[], chain: readonly string[]): {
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

/** 加入/移出档链；至少保留一条入链模型，避免把决策链清空。 */
export function toggleDecisionInChain(
  items: readonly DecisionModelItem[],
  chain: readonly string[],
  key: string,
  include: boolean,
): string[] {
  const active = effectiveDecisionChain(items, chain);
  if (include) return active.includes(key) ? active : [...active, key];
  const next = active.filter((k) => k !== key);
  return next.length === 0 ? active : next;
}

interface DragState {
  pointerId: number;
  srcIndex: number;
  startY: number;
  started: boolean;
  bands: RowBand[];
  height: number;
  gap: number;
  insertAt: number;
}

export function DecisionModelChain({ items, chain, busy, onChangeChain }: {
  items: DecisionModelItem[];
  chain: string[];
  busy: boolean;
  onChangeChain: (next: string[]) => void;
}): React.JSX.Element {
  const { inChain, outside } = decisionChainSections(items, chain);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const dragRef = React.useRef<DragState | null>(null);
  const [dragIndex, setDragIndex] = React.useState<number | null>(null);

  function clearTransforms(): void {
    const rows = listRef.current?.querySelectorAll<HTMLElement>(".nodeRow");
    rows?.forEach((row) => { row.style.transform = ""; });
  }

  function onHandlePointerDown(index: number, event: React.PointerEvent<HTMLSpanElement>): void {
    if (busy || inChain.length < 2) return;
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".nodeRow") ?? []);
    const bands: RowBand[] = rows.map((row) => {
      const rect = row.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    if (bands.length !== inChain.length) return;
    const gap = bands.length > 1 ? Math.max(0, bands[1]!.top - bands[0]!.bottom) : 6;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      srcIndex: index,
      startY: event.clientY,
      started: false,
      bands,
      height: bands[index]!.bottom - bands[index]!.top,
      gap,
      insertAt: index,
    };
  }

  function onHandlePointerMove(event: React.PointerEvent<HTMLSpanElement>): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dy = event.clientY - drag.startY;
    if (!drag.started) {
      if (Math.abs(dy) < 4) return;
      drag.started = true;
      setDragIndex(drag.srcIndex);
    }
    const y = drag.bands[drag.srcIndex]!.top + dy;
    drag.insertAt = insertIndexAt(drag.bands, y);
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".nodeRow") ?? []);
    const shifted = moveItemTo(drag.bands.map((_, i) => i), drag.srcIndex, drag.insertAt);
    rows.forEach((row, i) => {
      if (i === drag.srcIndex) {
        row.style.transform = `translateY(${dy}px)`;
        return;
      }
      const newIndex = shifted.indexOf(i);
      const target = drag.bands[newIndex]!;
      row.style.transform = `translateY(${target.top - drag.bands[i]!.top}px)`;
    });
  }

  function finishDrag(event: React.PointerEvent<HTMLSpanElement>, commit: boolean): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    clearTransforms();
    setDragIndex(null);
    if (commit && drag.started && drag.insertAt !== drag.srcIndex) {
      const keys = inChain.map((item) => item.key);
      onChangeChain(moveItemTo(keys, drag.srcIndex, drag.insertAt));
    }
  }

  const cancelDrag = React.useCallback((): void => {
    if (!dragRef.current) return;
    dragRef.current = null;
    clearTransforms();
    setDragIndex(null);
  }, []);

  React.useEffect(() => {
    window.addEventListener("blur", cancelDrag);
    return () => window.removeEventListener("blur", cancelDrag);
  }, [cancelDrag]);

  if (items.length === 0) {
    return (
      <p className="setting-card-intro">
        还没有决策模型 —— 在「其他供应商」页新建 protocol=System One 的 provider 并添加模型 ID。
      </p>
    );
  }

  return (
    <div className="decision-chain">
      <div className="chainHead">
        <span className="fieldLabel">档链</span>
        <span className="chainHint">
          {dragIndex !== null ? "拖动 ⠿ 调整优先级" : "拖动 ⠿ 调整优先级 · ✕ 移出档链"}
        </span>
      </div>
      <div ref={listRef} className="nodeList">
        {inChain.map((item, i) => (
          <div key={item.key} className="nodeRow" data-index={i}>
            <span
              className="dragHandle"
              title={inChain.length > 1 ? "拖动排序" : "只有一条，无需排序"}
              aria-label={`第 ${i + 1} 档的拖动手柄`}
              onPointerDown={(e) => onHandlePointerDown(i, e)}
              onPointerMove={onHandlePointerMove}
              onPointerUp={(e) => finishDrag(e, true)}
              onPointerCancel={(e) => finishDrag(e, false)}
            >
              ⠿
            </span>
            <span className="nodeText" title={item.key}>
              <span className="nodeProvider">{item.provider}</span>
              <span className="nodeSlash">/</span>
              <span className="nodeModel">{item.model}</span>
            </span>
            <button
              type="button"
              className="rowBtn"
              disabled={busy || inChain.length < 2}
              title="移出档链"
              onClick={() => onChangeChain(toggleDecisionInChain(items, chain, item.key, false))}
            >
              ✕
            </button>
          </div>
        ))}
      </div>

      <div className="chainHead">
        <span className="fieldLabel">没有在档链中的决策模型</span>
        <span className="chainHint">＋ 加入档链后按上面顺序参与决策</span>
      </div>
      <div className="nodeList">
        {outside.length === 0 ? (
          <div className="nodeEmpty">（无）</div>
        ) : outside.map((item) => (
          <div key={item.key} className="nodeRow">
            <span className="dragHandle" aria-hidden="true">·</span>
            <span className="nodeText" title={item.key}>
              <span className="nodeProvider">{item.provider}</span>
              <span className="nodeSlash">/</span>
              <span className="nodeModel">{item.model}</span>
            </span>
            <button
              type="button"
              className="rowBtn"
              disabled={busy}
              title="加入档链"
              onClick={() => onChangeChain(toggleDecisionInChain(items, chain, item.key, true))}
            >
              ＋
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
