/**
 * 重路由设置的单测。
 *
 * 钉死四件事,少一件都会让「默认没有重路由」这个定案悄悄失效:
 * 1. **没配 = 不重路由** —— 同一个 `purpose` 在没有设置时,模型 / 会话号 / 工具
 *    必须与客户端给的**逐字相同**(以前是写死 `free` 的,回归即变红);
 * 2. 配了之后,辅助请求要换模型、隔离会话号、丢掉工具、图片只留可寻址占位;
 * 3. 配了但库里没有这个模型 → **整体回落**成不重路由(不能出现"会话号换了、
 *    模型没换"的半个重路由);
 * 4. **2026-12-29 用户定案:会话标题不再重路由** —— `purpose:"session-title"`
 *    一律按原模型走,即使设置表里残留 `route.session_title`(自然失效,不删库)。
 * 5. **2026-12-31 用户定案:压缩摘要不再重路由** —— `purpose:"compaction"`
 *    一律按原模型走(压缩模型改由 DSH `compaction-basic` 配置控制),即使设置
 *    表里残留 `route.compact` 也不影响重路由(as-one 压缩增强仍读它)。
 */

import { describe, expect, it } from "vitest";
import type {
  ChatCompletion,
  ChatCompletionChunk,
  Upstream,
  UpstreamRequest,
} from "@as-one/core/src/gateway/types.js";
import type { AsOneRuntime } from "../src/setup.js";
import { AsOneLlmAdapter, AsOneLlmError, CAPACITY_CODE } from "../src/llm-adapter.js";
import {
  normalizeReroutes,
  rerouteCount,
  rerouteModel,
  rerouteSettingsFrom,
  type RerouteSettings,
} from "../src/reroute.js";
import type { DshGenerateOptions, DshStreamChunk } from "../src/llm-types.js";

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function chunkOf(text: string): ChatCompletionChunk {
  return {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
  } as unknown as ChatCompletionChunk;
}

function completionOf(text: string): ChatCompletion {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  } as unknown as ChatCompletion;
}

type Captured = { stream: UpstreamRequest[]; complete: UpstreamRequest[] };

function fakeUpstream(captured: Captured): Upstream {
  return {
    stream(req) {
      captured.stream.push(req);
      return (async function* () {
        yield chunkOf("ok");
      })();
    },
    complete: async (req) => {
      captured.complete.push(req);
      return completionOf("SUMMARY");
    },
  };
}

function fixture() {
  const captured: Captured = { stream: [], complete: [] };
  const upstream = fakeUpstream(captured);
  const rt = {
    listModels: async () => [],
    resolveUpstream: (model: string) => (model === "auto" || model === "free" ? upstream : undefined),
    // 重路由单测固定走进程内：本机 4000 网关可能在跑，别让真实端口顶掉假上游。
    // 2026-12-25 三值网关：external = 端口监听但 DSH 请求直连。
    getSetting: (key: string) => (key === "gateway.mode" ? "external" : null),
    onRequestDone: () => {},
  } as unknown as AsOneRuntime;
  const adapter = (routes?: RerouteSettings) =>
    new AsOneLlmAdapter(rt, routes ? { reroutes: () => routes } : undefined);
  return { adapter, captured };
}

async function drain(source: AsyncIterable<DshStreamChunk>): Promise<DshStreamChunk[]> {
  const out: DshStreamChunk[] = [];
  for await (const chunk of source) out.push(chunk);
  return out;
}

/** 一条带图、带工具、带会话号的请求 —— 三个维度都可被重路由改掉。 */
function options(purpose?: string): DshGenerateOptions {
  return {
    provider: "as-one",
    model: "auto",
    sessionId: "s1",
    purpose,
    tools: [{ name: "read_image" }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "这是什么" },
          { type: "image", attachment: { attachmentId: "att-1", name: "a.png" } },
        ],
      },
    ],
  } as unknown as DshGenerateOptions;
}

// ---------------------------------------------------------------------------
// 设置本身
// ---------------------------------------------------------------------------

describe("normalizeReroutes", () => {
  it("未配置 / 类型不对 → 空设置(没有重路由机制)", () => {
    expect(normalizeReroutes(undefined)).toEqual({});
    expect(normalizeReroutes(null)).toEqual({});
    expect(normalizeReroutes("free")).toEqual({});
    expect(normalizeReroutes(["free"])).toEqual({});
    expect(normalizeReroutes({ compact: 123, vision: null })).toEqual({});
  });

  it("去空白、忽略空串、接受 kebab / snake 别名", () => {
    expect(
      normalizeReroutes({
        vision: "  vision-a  ",
        "image-parse": "vision-b",
      }),
    ).toEqual({ vision: "vision-a" });
    expect(normalizeReroutes({ "image-parse": "vision-a" })).toEqual({ vision: "vision-a" });
    // 2026-12-31:compact 不再重路由(改为写 DSH compaction-basic),normalize 不认。
    expect(normalizeReroutes({ compact: "free" })).toEqual({});
    // 2026-12-29:session-title 键不再被 normalizeReroutes 接受(自然忽略)。
    expect(
      normalizeReroutes({ "session-title": "cheap", session_title: "cheap2" }),
    ).toEqual({});
    expect(normalizeReroutes({ vision: "   " })).toEqual({});
  });

  it("rerouteCount 只数非空项", () => {
    expect(rerouteCount({})).toBe(0);
    expect(rerouteCount({ vision: "vis" })).toBe(1);
    expect(rerouteCount({ vision: "" })).toBe(0);
  });
});

describe("rerouteSettingsFrom", () => {
  it("键名与设置页一致,空串 = 不重路由;旧 route.compact 自然失效", () => {
    const table: Record<string, string | null> = {
      "route.compact": " free ",
      "route.vision": " vis ",
      // 2026-12-29:旧库值仍在表里也不读(自然失效) —— 断言它**不影响**结果。
      "route.session_title": "cheap",
    };
    // 2026-12-31:route.compact 不再读入重路由(改为写 DSH compaction-basic,
    // 仍供 as-one 压缩增强用);旧库值不删、自然失效。
    expect(rerouteSettingsFrom((k) => table[k] ?? null)).toEqual({ vision: "vis" });
  });

  it("没有读口 / 全空 → 空设置", () => {
    expect(rerouteSettingsFrom(undefined)).toEqual({});
    expect(rerouteSettingsFrom(() => null)).toEqual({});
  });
});

describe("rerouteModel", () => {
  const routes = { vision: "vis" };

  it("按 purpose 取对应的设置项", () => {
    expect(rerouteModel(routes, "vision")).toBe("vis");
  });

  it("没配 / 认不出的 purpose → 不重路由", () => {
    expect(rerouteModel(undefined, "vision")).toBeUndefined();
    expect(rerouteModel({}, "vision")).toBeUndefined();
    expect(rerouteModel(routes, undefined)).toBeUndefined();
    // 宿主以后新增的用途:不认就是不换模型。
    expect(rerouteModel(routes, "some-future-purpose")).toBeUndefined();
    // 2026-12-29 定案:会话标题**永远不重路由**(DSH 自带「辅助模型」)。
    expect(rerouteModel(routes, "session-title")).toBeUndefined();
    expect(rerouteModel({ sessionTitle: "cheap" } as unknown as RerouteSettings, "session-title")).toBeUndefined();
    // 2026-12-31 定案:压缩摘要**永远不重路由**(改为写 DSH compaction-basic)。
    expect(rerouteModel(routes, "compaction")).toBeUndefined();
    expect(rerouteModel({ compact: "free" } as unknown as RerouteSettings, "compaction")).toBeUndefined();
    expect(rerouteModel({ vision: "  " }, "vision")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// adapter 行为
// ---------------------------------------------------------------------------

describe("AsOneLlmAdapter 重路由", () => {
  it("设置改了不用重载:下一个请求就换车道", async () => {
    const { captured } = fixture();
    let current: RerouteSettings = {};
    const live = new AsOneLlmAdapter(
      {
        listModels: async () => [],
        resolveUpstream: (m: string) => (m === "auto" || m === "free" ? fakeUpstream(captured) : undefined),
        getSetting: (key: string) => (key === "gateway.mode" ? "external" : null),
        onRequestDone: () => {},
      } as unknown as AsOneRuntime,
      { reroutes: () => current },
    );
    await drain(live.stream(options("vision")));
    expect(captured.stream[0]?.model).toBe("auto");
    current = { vision: "free" };
    await drain(live.stream(options("vision")));
    // 图像解析重路由走普通 stream —— 断言切到 free 车道。
    expect(captured.stream[1]?.model).toBe("free");
  });

  it("默认(未配置):purpose 不改变任何东西", async () => {
    const { adapter, captured } = fixture();
    await drain(adapter().stream(options("vision")));
    const req = captured.stream[0];
    expect(req?.model).toBe("auto");
    // 会话号 = 客户端给的,不加后缀
    expect(req?.extra?.session_id).toBe("s1");
    expect(req?.prompt_cache_key).toBe("s1");
    // 工具照旧
    expect(req?.tools?.length).toBe(1);
    // 而且没有走分块压缩(complete 一次都没调)
    expect(captured.complete).toHaveLength(0);
  });

  it("配了 vision:purpose=vision 切车道 + 隔离会话号 + 丢工具 + 图占位", async () => {
    const { adapter, captured } = fixture();
    await drain(adapter({ vision: "free" }).stream(options("vision")));
    expect(captured.complete).toHaveLength(0);
    const req = captured.stream[0];
    expect(req?.model).toBe("free");
    // 会话号 = 客户端号 + 车道后缀(与用户会话的亲和 pin 隔离)。
    expect(req?.extra?.session_id).toBe("s1:vision");
    expect(req?.tools).toBeUndefined();
    // 图片没有被读成 base64,而是留下了可寻址占位
    const body = JSON.stringify(req?.messages ?? []);
    expect(body).toContain("att-1");
    expect(body).not.toContain("base64");
  });

  it("会话标题不再重路由:即便注入 sessionTitle 设置也按原模型走(2026-12-29 定案)", async () => {
    const { adapter, captured } = fixture();
    // 注入的是旧形状(含 sessionTitle)—— adapter 侧不认,请求逐字按原模型走。
    await drain(adapter({ sessionTitle: "free" } as unknown as RerouteSettings).stream(options("session-title")));
    const req = captured.stream[0];
    expect(req?.model).toBe("auto");
    expect(req?.extra?.session_id).toBe("s1");
    expect(req?.tools?.length).toBe(1);
    expect(captured.complete).toHaveLength(0);
  });

  it("压缩摘要不再重路由:即便注入旧 compact 设置也按原模型走(2026-12-31 定案)", async () => {
    const { adapter, captured } = fixture();
    // 旧形状(含 compact)—— adapter 侧不认,请求逐字按原模型走、不做分块。
    // 压缩模型现在由 DSH compaction-basic 的 summarizationModel 决定。
    await drain(adapter({ compact: "free" } as unknown as RerouteSettings).stream(options("compaction")));
    const req = captured.stream[0];
    expect(req?.model).toBe("auto");
    expect(req?.extra?.session_id).toBe("s1");
    expect(req?.tools?.length).toBe(1);
    expect(captured.complete).toHaveLength(0);
  });

  it("配了但模型不存在:整体回落原模型(不产生半个重路由)", async () => {
    const { adapter, captured } = fixture();
    await drain(adapter({ vision: "ghost" }).stream(options("vision")));
    const req = captured.stream[0];
    expect(req?.model).toBe("auto");
    expect(req?.extra?.session_id).toBe("s1");
    expect(req?.tools?.length).toBe(1);
    expect(captured.complete).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 子代理请求期并发兜底（2026-11-25 用户定案）
//
// 只在**已创建的子代理会话**里生效；创建期的并发拦截（ABORTED）不在这里，
// 语义不变。触发条件是「首帧前 CAPACITY」，且只换一次模型。
// ---------------------------------------------------------------------------
