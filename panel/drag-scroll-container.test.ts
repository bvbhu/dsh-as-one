/**
 * 拖动排序的滚动容器工具（2027-01-01 用户报「滚动鼠标滚轮后元素不再跟随指针」）。
 *
 * 回归点：旧实现用 `window.scrollY` 做位移补偿，但 DSH 面板滚动发生在内部
 * `.app-scroll` 容器里，`window.scrollY` 恒 0 ⇒ 滚轮滚动后元素不再跟手。
 * 下面用最小替身（node 环境，无 DOM）覆盖工具的三条契约。
 */
import { describe, expect, it } from "vitest";
import {
  findScrollContainer,
  scrollByDuringDrag,
  scrollTopOf,
} from "../panel-ui/components/scroll-container.js";

interface FakeNode {
  name: string;
  style: { overflowY: string };
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  parentElement: FakeNode | null;
}

function node(
  name: string,
  opts: { overflowY?: string; scrollTop?: number; scrollHeight?: number; clientHeight?: number; parent?: FakeNode | null } = {},
): FakeNode {
  return {
    name,
    style: { overflowY: opts.overflowY ?? "visible" },
    scrollTop: opts.scrollTop ?? 0,
    scrollHeight: opts.scrollHeight ?? 100,
    clientHeight: opts.clientHeight ?? 100,
    parentElement: opts.parent ?? null,
  };
}

function withFakeWindow<T>(fn: () => T): T {
  const g = globalThis as { window?: unknown; getComputedStyle?: unknown };
  const prevWindow = g.window;
  const prevGetComputed = g.getComputedStyle;
  g.window = {
    scrollY: 0,
    scrollBy: (_x: number, _y: number) => {},
    getComputedStyle: (n: { style: { overflowY: string } }) => ({ overflowY: n.style.overflowY }),
  };
  g.getComputedStyle = (n: { style: { overflowY: string } }) => ({ overflowY: n.style.overflowY });
  try {
    return fn();
  } finally {
    g.window = prevWindow;
    g.getComputedStyle = prevGetComputed;
  }
}

describe("scroll-container（拖动排序的滚动容器）", () => {
  it("向上找最近的可滚祖先（overflow-y auto/scroll 且内容溢出）", () => {
    withFakeWindow(() => {
      const scroller = node("app-scroll", { overflowY: "auto", scrollHeight: 800, clientHeight: 300 });
      const inner = node("list", { parent: scroller });
      const hit = findScrollContainer(inner as unknown as HTMLElement);
      expect(hit).toBe(scroller);
      // 自身可滚时返回自身
      expect(findScrollContainer(scroller as unknown as HTMLElement)).toBe(scroller);
    });
  });

  it("overflow hidden / 内容未溢出 / 没有祖先 → null（退化到 window）", () => {
    withFakeWindow(() => {
      const hidden = node("hidden", { overflowY: "hidden", scrollHeight: 800, clientHeight: 300 });
      const fits = node("fits", { overflowY: "auto", scrollHeight: 100, clientHeight: 300, parent: hidden });
      const leaf = node("leaf", { parent: fits });
      expect(findScrollContainer(leaf as unknown as HTMLElement)).toBeNull();
      expect(findScrollContainer(null)).toBeNull();
    });
  });

  it("scrollTopOf / scrollByDuringDrag：容器优先，取不到退化 window", () => {
    withFakeWindow(() => {
      const scroller = node("app-scroll", { overflowY: "auto", scrollHeight: 800, clientHeight: 300, scrollTop: 40 });
      expect(scrollTopOf(scroller as unknown as HTMLElement)).toBe(40);
      scrollByDuringDrag(scroller as unknown as HTMLElement, 12);
      expect(scroller.scrollTop).toBe(52);
      // 无容器：读 window.scrollY（替身恒 0），且不抛错
      expect(scrollTopOf(null)).toBe(0);
      scrollByDuringDrag(null, 12);
    });
  });
});
