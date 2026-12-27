/**
 * `getUsageHistory(..., group="provider")` 单测 —— 「按供应商」分组维度
 * (2026-12-27 用户定案:统计维度控件第三档)。
 *
 * 必须钉死的口径:
 * 1. seriesKey = row.provider:同供应商多模型**合并成一条**序列,展开行
 *    (models)是该供应商下的模型明细,percent 分母是序列总量;
 * 2. seriesMeta:name 即供应商名、provider/logical_model 置空 —— 前端
 *    seriesLabel/rowSub 不重复显示「供应商/供应商」;
 * 3. 与 model 同口径:**外部行与无逻辑名的直连行都参与** provider 分组
 *    (与 logical 的 skipRow 规则相对);
 * 4. 耗时只按网关行(与 usage-latency.test.ts 同口径);
 * 5. TOP 截断 / 「其他」folded / buckets / providers 段结构保持不变;
 * 6. 未知 group 值回退 model;响应 group 字段如实回显归一化结果。
 */

import { describe, expect, it, vi } from "vitest";
import { createOverviewDomain } from "./overview.js";
import type { PanelContext } from "./context.js";
import type { StatsDailyRow, StatsExternalRow } from "../core/db/types.js";

function ctxWith(gateway: StatsDailyRow[], external: StatsExternalRow[]): PanelContext {
	const fake = {
		db: {
			statsDaily: {
				range: (from: string, to: string) => gateway.filter((r) => r.day >= from && r.day <= to),
			},
			statsExternalDaily: {
				range: (from: string, to: string) => external.filter((r) => r.day >= from && r.day <= to),
			},
			logicalModel: { get: () => undefined },
			// getUsageHistory 读取侧归并要读 external_usage.provider_renames(缺键 = 用内置表)。
			setting: { get: () => undefined },
		},
	};
	return fake as unknown as PanelContext;
}

function domainOf(gateway: StatsDailyRow[], external: StatsExternalRow[]) {
	return createOverviewDomain(ctxWith(gateway, external), { realModelMap: () => new Map() });
}

function gw(over: Partial<StatsDailyRow>): StatsDailyRow {
	return {
		day: "2026-12-20",
		logical_model: null,
		provider: "sensenova",
		model: "deepseek-flash",
		requests: 1,
		fails: 0,
		prompt_tokens: 100,
		cached_tokens: 80,
		completion_tokens: 10,
		latency_sum_ms: 500,
		ttft_sum_ms: 100,
		ttft_requests: 1,
		...over,
	};
}

function ext(over: Partial<StatsExternalRow>): StatsExternalRow {
	return {
		day: "2026-12-20",
		provider: "yn",
		model: "deepseek-v4.1-flash",
		calls: 1,
		prompt_tokens: 100,
		cached_tokens: 80,
		completion_tokens: 10,
		last_seen: 1_000,
		...over,
	};
}

describe("getUsageHistory 按供应商分组 group=provider", () => {
	it("同供应商多模型合并成一条:key/name 即供应商,provider/logical_model 置空", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[
					gw({ provider: "sensenova", model: "deepseek-flash", prompt_tokens: 100, completion_tokens: 10 }),
					gw({ provider: "sensenova", model: "qwen-plus", prompt_tokens: 50, completion_tokens: 5 }),
					gw({ provider: "trae", model: "x", prompt_tokens: 30, completion_tokens: 3 }),
				],
				[],
			);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.group).toBe("provider");
			expect(h.series.map((s) => s.key)).toEqual(["sensenova", "trae"]);
			const sen = h.series[0];
			expect(sen.name).toBe("sensenova");
			expect(sen.provider).toBeNull();
			expect(sen.logical_model).toBeNull();
			expect(sen.tokens).toBe(165); // 110 + 55
			expect(sen.requests).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("展开行 models = 该供应商下的模型明细(percent 分母 = 序列总量,按 tokens 降序)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[
					gw({ provider: "sensenova", model: "deepseek-flash", prompt_tokens: 100, completion_tokens: 10 }),
					gw({ provider: "sensenova", model: "qwen-plus", prompt_tokens: 50, completion_tokens: 5 }),
				],
				[],
			);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			const models = h.series[0].models;
			expect(models.map((m) => m.name)).toEqual(["deepseek-flash", "qwen-plus"]);
			expect(models.map((m) => m.provider)).toEqual(["sensenova", "sensenova"]);
			// pct 是 round 4 位(与全页比率同口径),用容差断言。
			expect(models[0]).toMatchObject({ tokens: 110 });
			expect(models[0].percent).toBeCloseTo(110 / 165, 3);
			expect(models[1]).toMatchObject({ tokens: 55 });
			expect(models[1].percent).toBeCloseTo(55 / 165, 3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("外部行参与 provider 分组:同供应商的网关行 + 外部行合成一条", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[gw({ provider: "sensenova", model: "deepseek-flash" })],
				[ext({ provider: "sensenova", model: "deepseek-v4.1-flash", calls: 7 })],
			);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.series).toHaveLength(1);
			expect(h.series[0]).toMatchObject({
				key: "sensenova",
				tokens: 220, // 网关 110 + 外部 110
				requests: 8, // 1 次客户端请求 + 7 次上游调用
			});
			// 展开行把两个模型都列出来(外部行没有耗时 → null)。
			expect(h.series[0].models.map((m) => m.name)).toEqual([
				"deepseek-flash",
				"deepseek-v4.1-flash",
			]);
			expect(h.series[0].models[0].avg_latency_ms).toBe(500);
			expect(h.series[0].models[1].avg_latency_ms).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("无逻辑名的直连行照常参与(与 logical 的 skipRow 规则相对)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[
					gw({ provider: "sensenova", model: "deepseek-flash", logical_model: "flash", prompt_tokens: 100, completion_tokens: 10 }),
					gw({ provider: "sensenova", model: "direct-x", logical_model: null, prompt_tokens: 40, completion_tokens: 4 }),
				],
				[],
			);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.series).toHaveLength(1);
			expect(h.series[0]).toMatchObject({ key: "sensenova", tokens: 154 });
			// 有逻辑名的行也按供应商归并不按逻辑名(provider 分组与 logical 互斥)。
			expect(h.series[0].models.map((m) => m.name)).toEqual(["deepseek-flash", "direct-x"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("供应商数 > TOP 时尾部折进「其他」:folded 给被折叠供应商明细", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			// 12 个供应商各一模型 → 前 10 成条、后 2 折进「其他」。
			const gateway = Array.from({ length: 12 }, (_, i) =>
				gw({ provider: `prov${i}`, model: `model-${i}`, requests: 1, latency_sum_ms: 300 + i }),
			);
			const d = domainOf(gateway, []);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.series).toHaveLength(11);
			const other = h.series.find((s) => s.is_other)!;
			expect(other.key).toBe("\u0000other");
			expect(other.name).toBe("其他");
			expect(other.folded).toHaveLength(2);
			// 12 个供应商 tokens 全并列(110),tie-break 是键字典序:
			// "prov10"/"prov11" 排在 "prov2".."prov9" 之前 ⇒ 前 10 是
			// prov0,prov1,prov10,prov11,prov2..prov7,尾部折进 prov8,prov9。
			expect(other.folded!.map((f) => f.key)).toEqual(["prov8", "prov9"]);
			// folded 明细是 UsageSeriesModel:provider 分组下 name 即供应商名、
			// provider 置空(与 head 序列 seriesMeta 同口径)。
			for (const f of other.folded!) {
				expect(f.name).toBe(f.key ?? "");
				expect(f.provider).toBeNull();
				expect(f.tokens).toBeGreaterThan(0);
			}
			// 头部序列的展开行同样带 models 与耗时。
			for (const s of h.series.filter((x) => !x.is_other)) {
				expect(s.models).toHaveLength(1);
				expect(s.avg_latency_ms).toBeTypeOf("number");
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("buckets 的 by_series 键是供应商键(趋势柱按供应商分段)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[
					gw({ day: "2026-12-19", provider: "sensenova", model: "a", prompt_tokens: 10, completion_tokens: 0 }),
					gw({ day: "2026-12-20", provider: "sensenova", model: "a", prompt_tokens: 100, completion_tokens: 10 }),
					gw({ day: "2026-12-20", provider: "trae", model: "b", prompt_tokens: 50, completion_tokens: 5 }),
				],
				[],
			);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.axis).toEqual(["2026-12-19", "2026-12-20"]);
			const b20 = h.buckets.find((b) => b.key === "2026-12-20")!;
			const byKey = Object.fromEntries(b20.by_series.map((e) => [e.key, e.tokens]));
			expect(byKey).toEqual({ sensenova: 110, trae: 55 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("providers 段保持原样(与分组无关的供应商排名,不受 group=provider 影响)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[
					gw({ provider: "sensenova", model: "a", prompt_tokens: 100, completion_tokens: 10 }),
					gw({ provider: "sensenova", model: "b", prompt_tokens: 50, completion_tokens: 5 }),
					gw({ provider: "trae", model: "c", prompt_tokens: 30, completion_tokens: 3 }),
				],
				[],
			);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.providers.map((p) => p.provider)).toEqual(["sensenova", "trae"]);
			expect(h.providers[0]).toMatchObject({ tokens: 165, requests: 2 });
			expect(h.providers[0].models.map((m) => m.name)).toEqual(["a", "b"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("未知 group 值回退 model;合法值原样回显", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf(
				[gw({ provider: "sensenova", model: "deepseek-flash" })],
				[],
			);
			const bogus = await d.methods.getUsageHistory("all", "day", "bogus" as never, "all");
			expect(bogus.group).toBe("model");
			expect(bogus.series.map((s) => s.key)).toEqual(["sensenova/deepseek-flash"]);

			const prov = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(prov.group).toBe("provider");
			expect(prov.series.map((s) => s.key)).toEqual(["sensenova"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("空表 → 全零、series 空、group 仍如实回显 provider", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse("2026-12-20T16:00:00Z") + 60_000);
		try {
			const d = domainOf([], []);
			const h = await d.methods.getUsageHistory("all", "day", "provider", "all");
			expect(h.group).toBe("provider");
			expect(h.series).toEqual([]);
			expect(h.providers).toEqual([]);
			expect(h.totals.tokens).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
