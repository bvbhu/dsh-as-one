/**
 * DSH `compaction-basic` 写入桥回归（2026-12-31 用户定案）。
 *
 * 钉住四件事：
 * 1. 宿主 settings 能列出 `compaction-basic`（字段是 volatile）时走 `settings.mutate`；
 * 2. 当前 DSH（compaction-basic 的 Config 没有 volatile 字段）→ 走
 *    `configEditor.edit(entry, change)`，change 只改 summarizationProvider /
 *    summarizationModel，其它配置（thresholdRatio / modelPolicies 等）原样保留；
 * 3. 空值 = unset：两个字段从配置里移除（回落会话当前模型）；
 * 4. 宿主没有 settings / configEditor（Electron 面板 / 旧宿主）→ undefined，面板跳过。
 *
 * 不发网络、不碰真实 profile：settings / configEditor 都用内存假件。
 */
import { describe, expect, it } from "vitest";

import { COMPACTION_ENTRY_ID, createCompactionSettingsBridge } from "./dsh-compaction-bridge.js";

type Op = { op: "set" | "unset"; path: string[]; value?: unknown };

function hostWith(services: Record<string, unknown>): { get: (name: string) => unknown } {
  return { get: (name) => services[name] };
}

const SET_OPS: Op[] = [
  { op: "set", path: ["summarizationProvider"], value: "as-one" },
  { op: "set", path: ["summarizationModel"], value: "free" },
];

const UNSET_OPS: Op[] = [
  { op: "unset", path: ["summarizationProvider"] },
  { op: "unset", path: ["summarizationModel"] },
];

const CURRENT_CONFIG = {
  thresholdRatio: 0.5,
  summarizationProvider: "as-one",
  summarizationModel: "compact",
  modelPolicies: [{ provider: "as-one", model: "free", thresholdRatio: 0.8 }],
};

describe("createCompactionSettingsBridge", () => {
  it("没有 settings / configEditor → undefined（面板跳过 DSH 写入，不报错）", () => {
    expect(createCompactionSettingsBridge(undefined)).toBeUndefined();
    expect(createCompactionSettingsBridge({})).toBeUndefined();
    expect(createCompactionSettingsBridge({ get: () => null })).toBeUndefined();
    expect(createCompactionSettingsBridge(hostWith({ settings: {}, configEditor: {} }))).toBeUndefined();
  });

  it("settings.describe() 列出 compaction-basic（volatile）→ 走 settings.mutate，不碰 configEditor", async () => {
    const mutated: Array<{ ns: string; ops: Op[] }> = [];
    const settings = {
      describe: () => [{ ns: "web" }, { ns: COMPACTION_ENTRY_ID }],
      mutate: async (ns: string, ops: Op[]) => {
        mutated.push({ ns, ops });
      },
    };
    const editor = {
      entries: () => {
        throw new Error("不该走 configEditor");
      },
      edit: () => {
        throw new Error("不该走 configEditor");
      },
    };
    const bridge = createCompactionSettingsBridge(hostWith({ settings, configEditor: editor }));
    await bridge!.mutate!(COMPACTION_ENTRY_ID, SET_OPS);
    expect(mutated).toEqual([{ ns: COMPACTION_ENTRY_ID, ops: SET_OPS }]);
  });

  it("settings 不能列出 compaction-basic（当前 DSH：无 volatile）→ 走 configEditor.edit，保留其它配置", async () => {
    const settings = {
      describe: () => [{ ns: "web" }],
      mutate: async () => {
        throw new Error("Plugin entry \"compaction-basic\" has no volatile fields");
      },
    };
    const entry = { options: { id: COMPACTION_ENTRY_ID } };
    const edited: Array<{ entry: unknown; next: Record<string, unknown> }> = [];
    const configEditor = {
      entries: () => [entry, { options: { id: "other" } }],
      edit: async (target: unknown, change: (raw: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>) => {
        edited.push({ entry: target, next: change(CURRENT_CONFIG, {}) });
      },
    };
    const bridge = createCompactionSettingsBridge(hostWith({ settings, configEditor }));
    await bridge!.mutate!(COMPACTION_ENTRY_ID, SET_OPS);
    expect(edited).toHaveLength(1);
    expect(edited[0]!.entry).toBe(entry);
    expect(edited[0]!.next).toEqual({
      thresholdRatio: 0.5,
      summarizationProvider: "as-one",
      summarizationModel: "free",
      modelPolicies: [{ provider: "as-one", model: "free", thresholdRatio: 0.8 }],
    });
  });

  it("只有 configEditor（没有 settings 服务）也能写；空值 = 移除两个字段、其余保留", async () => {
    const entry = { options: { id: COMPACTION_ENTRY_ID } };
    const edited: Array<Record<string, unknown>> = [];
    const configEditor = {
      entries: () => [entry],
      edit: async (_target: unknown, change: (raw: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>) => {
        edited.push(change(CURRENT_CONFIG, {}));
      },
    };
    const bridge = createCompactionSettingsBridge(hostWith({ configEditor }));
    await bridge!.mutate!(COMPACTION_ENTRY_ID, UNSET_OPS);
    expect(edited).toHaveLength(1);
    expect(edited[0]).toEqual({
      thresholdRatio: 0.5,
      modelPolicies: [{ provider: "as-one", model: "free", thresholdRatio: 0.8 }],
    });
    expect("summarizationProvider" in edited[0]!).toBe(false);
    expect("summarizationModel" in edited[0]!).toBe(false);
  });

  it("settings.mutate 抛错时如实上抛（面板据此 ok:false）", async () => {
    const settings = {
      describe: () => [{ ns: COMPACTION_ENTRY_ID }],
      mutate: async () => {
        throw new Error("revision mismatch");
      },
    };
    const bridge = createCompactionSettingsBridge(hostWith({ settings }));
    await expect(bridge!.mutate!(COMPACTION_ENTRY_ID, SET_OPS)).rejects.toThrow("revision mismatch");
  });

  it("DSH 配置里找不到 compaction-basic 行 → 明确报错", async () => {
    const configEditor = {
      entries: () => [{ options: { id: "other" } }],
      edit: async () => undefined,
    };
    const bridge = createCompactionSettingsBridge(hostWith({ configEditor }));
    await expect(bridge!.mutate!(COMPACTION_ENTRY_ID, SET_OPS)).rejects.toThrow(/找不到 compaction-basic 行/);
  });

  it("只允许写 compaction-basic 行（别的 ns 拒绝）", async () => {
    const configEditor = {
      entries: () => [{ options: { id: COMPACTION_ENTRY_ID } }],
      edit: async () => undefined,
    };
    const bridge = createCompactionSettingsBridge(hostWith({ configEditor }));
    await expect(bridge!.mutate!("web", SET_OPS)).rejects.toThrow(/不支持写入 DSH 配置行/);
  });
});
