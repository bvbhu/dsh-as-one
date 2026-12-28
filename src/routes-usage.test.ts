/**
 * 4000 端口路由的 usage 三键统计（2026-12-28）。
 *
 * trae / workbuddy 的缓存字段口径不同：trae 插件会报顶层
 * `cache_read_input_tokens`，workbuddy 同报显式 0 与嵌套 details。
 * `usageOf` 必须与 gateway-upstream 账本共用 cacheReadTokensOf 口径。
 */
import { describe, expect, it } from "vitest";
import { usageOf } from "./routes.js";

describe("routes usageOf 缓存字段", () => {
  it("显式 cache_read_input_tokens:0 不压过 prompt_tokens_details.cached_tokens", () => {
    const u = usageOf({
      prompt_tokens: 776,
      completion_tokens: 2,
      total_tokens: 778,
      cache_read_input_tokens: 0,
      prompt_tokens_details: { cached_tokens: 768 },
    });
    expect(u).toEqual({ prompt_tokens: 776, cached_tokens: 768, completion_tokens: 2 });
  });

  it("顶层 Anthropic cache_read_input_tokens 被识别", () => {
    const u = usageOf({
      prompt_tokens: 1000,
      completion_tokens: 20,
      total_tokens: 1020,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 100,
    });
    expect(u?.cached_tokens).toBe(800);
  });

  it("DeepSeek prompt_cache_hit_tokens 被识别", () => {
    const u = usageOf({ prompt_tokens: 900, completion_tokens: 1, prompt_cache_hit_tokens: 700 });
    expect(u?.cached_tokens).toBe(700);
  });
});
