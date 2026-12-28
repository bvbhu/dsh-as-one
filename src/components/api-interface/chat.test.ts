/**
 * chat 半纯函数单测（不起网络）。
 *
 * 钉的是 `usageToTokens` 的**缓存别名回落**（2026-12-28 用户报
 * trae/workbuddy 缓存用量恒 0）：请求日志的 cached_tokens 此前只认
 * `prompt_tokens_details.cached_tokens`，顶层 Anthropic/DeepSeek 字段
 * 与「显式 0 压过有效值」两种形态都会静默变 0。
 */

import { describe, expect, it } from "vitest";

import { usageToTokens } from "./chat.js";

describe("usageToTokens：缓存读统一取有效值", () => {
  it("workbuddy 形状：顶层 cache_read_input_tokens:0 不压过嵌套 details 的 768", () => {
    expect(
      usageToTokens({
        prompt_tokens: 776,
        completion_tokens: 5,
        cached_tokens: 0,
        cache_read_input_tokens: 0,
        prompt_cache_hit_tokens: 768,
        prompt_tokens_details: { cached_tokens: 768 },
      }),
    ).toEqual({ prompt_tokens: 776, cached_tokens: 768, completion_tokens: 5 });
  });

  it("trae 顶层 Anthropic 字段 → cached_tokens", () => {
    expect(
      usageToTokens({
        prompt_tokens: 1000,
        completion_tokens: 20,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 120,
      }),
    ).toEqual({ prompt_tokens: 1000, cached_tokens: 800, completion_tokens: 20 });
  });

  it("DeepSeek 风格 prompt_cache_hit_tokens → cached_tokens", () => {
    expect(
      usageToTokens({ prompt_tokens: 900, completion_tokens: 5, prompt_cache_hit_tokens: 700 }),
    ).toEqual({ prompt_tokens: 900, cached_tokens: 700, completion_tokens: 5 });
  });

  it("OpenAI 顶层 cached_tokens → cached_tokens", () => {
    expect(
      usageToTokens({ prompt_tokens: 500, completion_tokens: 5, cached_tokens: 400 }),
    ).toEqual({ prompt_tokens: 500, cached_tokens: 400, completion_tokens: 5 });
  });

  it("无缓存字段 → cached_tokens 0(不伪造)", () => {
    expect(usageToTokens({ prompt_tokens: 10, completion_tokens: 2 })).toEqual({
      prompt_tokens: 10,
      cached_tokens: 0,
      completion_tokens: 2,
    });
  });

  it("usage 缺失 → null(逐 token 字段不捏造 0)", () => {
    expect(usageToTokens(null)).toBeNull();
    expect(usageToTokens(undefined)).toBeNull();
    expect(usageToTokens("x")).toBeNull();
  });
});
