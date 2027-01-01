/**
 * 插件登录域（panel/plugin-auth.ts）的**转发**测试 —— 重点钉住 2027-01-01 加的
 * `pluginUsage` 可选第三参 `force`（task-133：渠道页「全部刷新」强制重读上游）。
 *
 * 该域只做转调：`ctx.pluginAuth` 是宿主注入的窄槽，本文件不碰 IO。测试用本地
 * 假 `ctx.pluginAuth`，零网络。
 */
import { describe, expect, it, vi } from "vitest";

import type { PanelContext } from "./context.js";
import { createPluginAuthDomain } from "./plugin-auth.js";
import { dispatchPanel, type Panel } from "./panel.js";

function ctxWith(pluginAuth: PanelContext["pluginAuth"]): PanelContext {
  return { pluginAuth } as unknown as PanelContext;
}

describe("pluginAuthDomain.pluginUsage 的 force 透传（task-133）", () => {
  it("force=true 原样转发给 ctx.pluginAuth.pluginUsage 的第三参", async () => {
    const pluginUsage = vi.fn(async (_provider: string, _account?: string, _force?: boolean) => ({
      ok: true,
      windows: [{ name: "额度", used: null, amount: 0, limit: 100 }],
    }));
    const { methods } = createPluginAuthDomain(
      ctxWith({ pluginUsage } as unknown as NonNullable<PanelContext["pluginAuth"]>),
    );

    const r = await methods.pluginUsage("codearts", "u1", true);

    expect(r.ok).toBe(true);
    expect(pluginUsage).toHaveBeenCalledWith("codearts", "u1", true);
  });

  it("不传 force（自动路径）→ 转发时第三参为 undefined（宿主守 usage 周期缓存）", async () => {
    const pluginUsage = vi.fn(async () => ({ ok: true, windows: [] }));
    const { methods } = createPluginAuthDomain(
      ctxWith({ pluginUsage } as unknown as NonNullable<PanelContext["pluginAuth"]>),
    );

    await methods.pluginUsage("codearts", "u1");

    expect(pluginUsage).toHaveBeenCalledWith("codearts", "u1", undefined);
  });

  it("宿主未注入 pluginAuth → 如实报能力不可用（不抛）", async () => {
    const { methods } = createPluginAuthDomain(ctxWith(undefined));
    const r = await methods.pluginUsage("codearts", "u1", true);
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("插件登录能力不可用");
  });
});

describe("dispatchPanel('pluginUsage') 的第三参 force（task-133）", () => {
  function fakePanel(pluginUsage: (...args: unknown[]) => unknown): Panel {
    return { pluginUsage } as unknown as Panel;
  }

  it("第三参 true/true 字符串/1 → force=true；空/null/undefined/省略 → force=false", async () => {
    const seen: unknown[] = [];
    const panel = fakePanel((...args: unknown[]) => {
      seen.push(args);
      return { ok: true };
    });

    await dispatchPanel(panel, "pluginUsage", ["codearts", "u1", true]);
    await dispatchPanel(panel, "pluginUsage", ["codearts", "u1", "true"]);
    await dispatchPanel(panel, "pluginUsage", ["codearts", "u1", 1]);
    await dispatchPanel(panel, "pluginUsage", ["codearts", "u1", undefined]);
    await dispatchPanel(panel, "pluginUsage", ["codearts", "u1", null]);
    await dispatchPanel(panel, "pluginUsage", ["codearts", "u1"]);

    expect(seen).toEqual([
      ["codearts", "u1", true],
      ["codearts", "u1", true],
      ["codearts", "u1", true],
      ["codearts", "u1", false],
      ["codearts", "u1", false],
      ["codearts", "u1", false],
    ]);
  });

  it("空串账号按未传处理（向后兼容 task-24）", async () => {
    const seen: unknown[] = [];
    const panel = fakePanel((...args: unknown[]) => {
      seen.push(args);
      return { ok: true };
    });
    await dispatchPanel(panel, "pluginUsage", ["codearts", "", true]);
    expect(seen).toEqual([["codearts", undefined, true]]);
  });
});
