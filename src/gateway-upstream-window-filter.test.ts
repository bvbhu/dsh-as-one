/**
 * 上下文窗口选路 —— 2027-01-01 用户定案「扩展到所有请求」。
 *
 * ## 为什么有这个文件
 *
 * 此前只有压缩分块会填 `minInputTokens`,普通对话/聚合选路完全不看 prompt 有多大。
 * 线上 `compact` 逻辑模型 254 次请求里 150 次 400,全部落在 262k 窗口的
 * `sensenova-6.8-flash-lite` 上 —— 长 prompt 被选到装不下它的成员,上游只能回 400。
 *
 * 修法:网关入口(`gateway-upstream` 的 `stream`/`complete`,所有请求的唯一选路口)
 * 按**实际报文**估算 prompt 量并传入门槛,Router 据此排除装不下的成员。
 *
 * 这里锁四件事:
 *   1) 普通请求(不显式传 `minInputTokens`)也会排除窗口不够的成员;
 *   2) 显式门槛优先于估算(压缩分块按自己的预算算,不能被更保守的估值挡掉);
 *   3) 显式 0 = 放宽(压缩分块「放宽窗口重试」那一步),估算不得再补上;
 *   4) 未声明窗口的端点保留,全部被滤光时不过滤(既有兜底语义)。
 */

import { describe, expect, it, vi } from "vitest";
import { InMemoryRouterDeps, Router, seededRandom } from "@as-one/core/src/router/router.js";
import { Scheduler } from "@as-one/core/src/scheduler/engine.js";
import { CredentialVault } from "@as-one/core/src/config/credentials.js";
import { buildResolveUpstream, type UpstreamRuntime } from "./gateway-upstream.js";

const DEAD_HOST = "http://127.0.0.1:9";

function memoryVault(): CredentialVault {
  return new CredentialVault({
    name: "memory",
    writable: true,
    list: async () => [],
    get: async () => null,
    put: async () => {},
    remove: async () => false,
  });
}

/** 一个端点行:窗口由 `max_input_tokens` 声明(不写 = 未声明)。 */
function endpointRow(
  provider: string,
  model: string,
  username: string,
  window?: number,
) {
  return {
    endpoint: {
      provider,
      model,
      credential_key: [provider, username],
      protocol: "openai",
      base_url: DEAD_HOST,
      concurrency: 4,
      supports_vision: false,
      ...(window === undefined ? {} : { max_input_tokens: window }),
    },
    strategy: "ordered",
  };
}

function makeRuntime(rows: unknown[]) {
  const scheduler = new Scheduler({
    getSetting: () => null,
    setSetting: () => {},
    logicalModelRow: () => null,
    membersOf: () => [],
    endpointChain: () => rows as never,
    directChain: () => [],
    quotas: () => ({}),
    settings: () => ({}),
    ttftHistoryOf: () => new Map(),
  });
  const router = new Router(new InMemoryRouterDeps(), {
    clock: { wallNow: () => 0, monoNow: () => 0 },
    rng: seededRandom(1),
  });
  const runtime: UpstreamRuntime = {
    scheduler,
    router,
    vault: memoryVault(),
    registry: {} as UpstreamRuntime["registry"],
    retryPolicy: () => ({
      maxAttempts: 1,
      cooldownFloorS: 0,
      baseS: 0,
      factor: 2,
      capS: 0,
      jitterRatio: 0,
      codes: new Set(["429"]),
    } as never),
  };
  return runtime;
}

const OK_JSON = JSON.stringify({
  id: "c1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

/** 抓「这一发到底打给了哪个成员」:响应体里回显 model 名。 */
function okFor(model: string): Response {
  const body = JSON.parse(OK_JSON) as Record<string, unknown>;
  body.model = model;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * 发一次请求,返回被选中的成员名。
 *
 * 两个端点 base_url 相同 → 用请求体里的 `model` 区分是哪一个(网关按成员名
 * 改写报文,所以出站 body 里的 model 就是成员模型 id)。
 */
async function selectedMember(
  rows: unknown[],
  messages: Array<{ role: "user"; content: string }>,
  opts: { minInputTokens?: number } = {},
): Promise<string> {
  const seen: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { body?: string }) => {
      const parsed = JSON.parse(init?.body ?? "{}") as { model?: string };
      seen.push(String(parsed.model ?? ""));
      return okFor(String(parsed.model ?? ""));
    }),
  );
  const resolve = buildResolveUpstream(makeRuntime(rows));
  await resolve("logical-model")!.complete({
    model: "logical-model",
    stream: false,
    messages,
    ...(opts.minInputTokens === undefined ? {} : { minInputTokens: opts.minInputTokens }),
  });
  return seen[0] ?? "";
}

/** 一段足够长的文本:字符加权估算下 ≈ 58.8k token。 */
const LONG_TEXT = "a".repeat(200_000);
const LONG_MESSAGES = [{ role: "user" as const, content: LONG_TEXT }];
const SHORT_MESSAGES = [{ role: "user" as const, content: "hi" }];

describe("上下文窗口选路:普通请求也按报文估算", () => {
  it("长 prompt 不会落到小窗口成员上(估算 58.8k > 8k)", async () => {
    const rows = [
      endpointRow("small", "small-m", "acc-a", 8_000),
      endpointRow("big", "big-m", "acc-b", 128_000),
    ];
    expect(await selectedMember(rows, LONG_MESSAGES)).toBe("big-m");
  });

  it("短 prompt 仍可落到小窗口成员(窗口够用就不排除)", async () => {
    const rows = [
      endpointRow("small", "small-m", "acc-a", 8_000),
      endpointRow("big", "big-m", "acc-b", 128_000),
    ];
    expect(await selectedMember(rows, SHORT_MESSAGES)).toBe("small-m");
  });

  it("显式门槛优先于估算:传了 200000 就只选装得下它的成员", async () => {
    const rows = [
      endpointRow("mid", "mid-m", "acc-a", 128_000),
      endpointRow("huge", "huge-m", "acc-b", 1_000_000),
    ];
    // 短报文本身估算很小,但调用方显式要求 200k 的门槛。
    expect(await selectedMember(rows, SHORT_MESSAGES, { minInputTokens: 200_000 })).toBe("huge-m");
  });

  it("显式 0 = 放宽(压缩分块放宽重试那一步),估算不得再补上门槛", async () => {
    const rows = [
      endpointRow("small", "small-m", "acc-a", 8_000),
      endpointRow("big", "big-m", "acc-b", 128_000),
    ];
    expect(await selectedMember(rows, LONG_MESSAGES, { minInputTokens: 0 })).toBe("small-m");
  });

  it("未声明窗口的端点保留(不能凭未知就排除它)", async () => {
    const rows = [endpointRow("unknown", "unknown-m", "acc-a")];
    expect(await selectedMember(rows, LONG_MESSAGES)).toBe("unknown-m");
  });

  it("全部被滤光时不过滤(既有兜底:交给调用方按失败重切)", async () => {
    const rows = [
      endpointRow("tiny-a", "tiny-a", "acc-a", 1_000),
      endpointRow("tiny-b", "tiny-b", "acc-b", 2_000),
    ];
    // 两个都装不下 58.8k → 不过滤 → 仍按链序选第一台。
    expect(await selectedMember(rows, LONG_MESSAGES)).toBe("tiny-a");
  });
});
