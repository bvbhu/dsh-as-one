/**
 * 拖动排序的**滚动容器**工具（2027-01-01 用户报「滚动鼠标滚轮后元素不再跟随指针」后提取）。
 *
 * ## 为什么要这个模块
 *
 * 拖动排序要在「拖动期间页面被滚动」时保持元素跟手：源的 translateY 必须补上
 * 这段滚动位移，落点换算也必须把指针 Y 映射回**拖动开始时的视口坐标系**。
 *
 * 旧代码用 `window.scrollY` 做这件事 —— 在 DSH 外壳里**恒为 0**：DSH 把面板放进
 * 中列（`.BynINW_centerCol`），窗口本身不滚，真正的滚动发生在面板内部的
 * `.app-scroll`（`overflow-y:auto`）里。于是：
 *
 * - `scrollDelta = window.scrollY - scrollY0` 永远是 0 ⇒ 源行 translateY 少加了
 *   滚动位移 ⇒ **元素与指针分离**（用户报的现象）；
 * - 落点换算同样错位 ⇒ 插入位置算到别的地方。
 *
 * ## 口径
 *
 * - `findScrollContainer(el)`：从元素往上找**最近的、确实能滚**的祖先
 *   （`overflow-y` 是 auto/scroll 且 scrollHeight > clientHeight）。
 *   不写死 `.app-scroll`：列表可能嵌在别的滚动层里，写死类名会取到不滚的那个。
 * - 取不到（独立 Electron 面板直接滚 window）时退化到 `window`，行为与旧实现一致。
 */

/** 面板内真正的滚动容器（`overflow-y:auto`）。取不到时返回 null（退化到 window）。 */
export function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node: HTMLElement | null = el;
  while (node !== null) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    const scrollable =
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 1;
    if (scrollable) return node;
    node = node.parentElement;
  }
  return null;
}

/** 当前滚动量（px）：内部容器优先，取不到时退化到 window。 */
export function scrollTopOf(scroller: HTMLElement | null): number {
  return scroller !== null ? scroller.scrollTop : window.scrollY;
}

/** 拖动到视口上下边缘时的自动滚动（内部容器优先）。 */
export function scrollByDuringDrag(scroller: HTMLElement | null, dy: number): void {
  if (scroller !== null) {
    scroller.scrollTop += dy;
    return;
  }
  window.scrollBy(0, dy);
}
