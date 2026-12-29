import test from "node:test"
import assert from "node:assert/strict"

import plugin, { PLUGIN_ID, server } from "../index.mjs"
import { CODEARTS_BASE_CN, CODEARTS_CHAT_PATH } from "../src/auth.mjs"
import { CREDENTIALS, makeFakeFetch } from "./fake-fetch.mjs"

const REAL_URL = `${CODEARTS_BASE_CN}${CODEARTS_CHAT_PATH}`

test("默认导出 { id, server }，id 保持 codearts", () => {
  assert.equal(plugin.id, "codearts")
  assert.equal(PLUGIN_ID, "codearts")
  assert.equal(typeof plugin.server, "function")
  assert.equal(server, plugin.server)
})

test("server 返回标准 hooks：config/auth.loader/auth.usage/auth.checkin/provider", () => {
  const hooks = plugin.server()
  assert.equal(typeof hooks.config, "function")
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.auth.checkin, "function")
  assert.equal(hooks.provider.id, "codearts")
})

test("provider.models 留空（依赖宿主原生 catalog 兜底）", () => {
  const hooks = plugin.server()
  assert.equal("models" in hooks.provider, false)
})

test("config 写入 provider.codearts（name/npm/api）", () => {
  const hooks = plugin.server()
  const cfg = {}
  hooks.config(cfg)
  assert.deepEqual(cfg.provider.codearts, {
    name: "CodeArts",
    npm: "@ai-sdk/openai-compatible",
    api: CODEARTS_BASE_CN,
  })
})

test("auth.loader fail-fast：缺 AK/SK 时抛错", async () => {
  const hooks = plugin.server()
  await assert.rejects(() => hooks.auth.loader(async () => ({})), /缺 accessKey\/secretKey/)
})

test("loader 返回的 fetch 改写 URL、现算签名头、body 原样透传", async () => {
  const { fetchFn, calls } = makeFakeFetch({ [CODEARTS_CHAT_PATH]: () => ({ body: { ok: true } }) })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const loaded = await hooks.auth.loader(async () => CREDENTIALS)
  assert.equal(loaded.baseURL, REAL_URL)
  assert.equal(typeof loaded.fetch, "function")

  const body = JSON.stringify({ model: "glm-5.3", stream: true, messages: [] })
  const response = await loaded.fetch("http://localhost:55357/v1/chat/completions", { method: "POST", body })
  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, REAL_URL)
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].body, body)
  const h = calls[0].headers
  assert.match(h.Authorization, /^SDK-HMAC-SHA256 Access=AKID, SignedHeaders=host;x-sdk-date;x-security-token, /)
  assert.equal(h["X-Security-Token"], "STS-TOKEN")
  assert.equal(h["model-id"], "glm-5.3")
  assert.equal(h["model-name"], "glm-5.3")
  assert.equal(h["Agent-Type"] === undefined, true)
})

test("loader fetch 的 model-id 与 body.model 逐字一致（不 trim）", async () => {
  const { fetchFn, calls } = makeFakeFetch({ [CODEARTS_CHAT_PATH]: () => ({ body: {} }) })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const loaded = await hooks.auth.loader(async () => CREDENTIALS)
  await loaded.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "glm-5.3 " }) })
  assert.equal(calls[0].headers["model-id"], "glm-5.3 ")
})

test("checkin：已签（CONSUMED）→ done，零写请求", async () => {
  const { fetchFn, calls } = makeFakeFetch({
    "/v1/ops/delivery": () => ({ body: { code: 0, data: { items: [{ campaignId: 34, type: "USER_LOGIN", benefitAmount: 100, status: "CONSUMED" }] } } }),
  })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const result = await hooks.auth.checkin(async () => CREDENTIALS)
  assert.equal(result.outcome, "done")
  assert.equal(result.credit, 100)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.includes("/v1/ops/delivery"))
})

test("checkin：ELIGIBLE → claim → confirm → claimed", async () => {
  const { fetchFn, calls } = makeFakeFetch({
    "/v1/ops/delivery": () => ({ body: { code: 0, data: { items: [{ campaignId: 34, type: "USER_LOGIN", benefitAmount: 100, status: "ELIGIBLE" }] } } }),
    "/v1/ops/claim": () => ({ body: { code: 0, data: { status: "CLAIMED", totalAmount: 100, expireAt: "2026-12-21T00:00:00Z" } } }),
    "/v1/ops/confirm": () => ({ body: { code: 0, data: { status: "CONFIRMED" } } }),
  })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const result = await hooks.auth.checkin(async () => CREDENTIALS)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 100)
  assert.deepEqual(calls.map((c) => c.url.split("/v1/ops/")[1]?.split("?")[0]), ["delivery", "claim", "confirm"])
  assert.equal(JSON.parse(calls[1].body).channel, "IDE")
  assert.deepEqual(Object.keys(JSON.parse(calls[2].body)), ["campaignId"]) // confirm 只发 campaignId
})

test("checkin：claim 并发冲突 40001 → done", async () => {
  const { fetchFn, calls } = makeFakeFetch({
    "/v1/ops/delivery": () => ({ body: { code: 0, data: { items: [{ campaignId: 34, type: "USER_LOGIN", benefitAmount: 100, status: "ELIGIBLE" }] } } }),
    "/v1/ops/claim": () => ({ body: { code: 40001, message: "并发冲突" } }),
  })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const result = await hooks.auth.checkin(async () => CREDENTIALS)
  assert.equal(result.outcome, "done")
  assert.equal(calls.length, 2)
})

test("checkin：claim 业务失败 → failed，带上游原文", async () => {
  const { fetchFn, calls } = makeFakeFetch({
    "/v1/ops/delivery": () => ({ body: { code: 0, data: { items: [{ campaignId: 34, type: "USER_LOGIN", benefitAmount: 100, status: "ELIGIBLE" }] } } }),
    "/v1/ops/claim": () => ({ body: { code: 500123, message: "上游内部错误" } }),
  })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const result = await hooks.auth.checkin(async () => CREDENTIALS)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /500123/)
  assert.match(result.message, /上游内部错误/)
  assert.equal(calls.length, 2)
})

test("checkin：网络/HTTP 错误 → failed，不抛给宿主", async () => {
  const { fetchFn } = makeFakeFetch({
    "/v1/ops/delivery": () => ({ status: 500, body: { message: "上游 500" } }),
  })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const result = await hooks.auth.checkin(async () => CREDENTIALS)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /HTTP 500/)
  assert.match(result.message, /上游 500/)
})

test("usage：积分总览 → windows[0] 带 used/limit/amount/resetsAt", async () => {
  const { fetchFn, calls } = makeFakeFetch({
    "/snap-manager/v1/package/overview": () => ({ body: { all_credit_package: { package_credit_amount: 4500, package_credit_used: 500, package_credit_remain: 4000, expiring_credit_amount: 100 } } }),
  })
  const hooks = plugin.server({}, { fetch: fetchFn })
  const result = await hooks.auth.usage(async () => CREDENTIALS)
  assert.equal(result.signIn, "kept")
  assert.equal(result.windows.length, 1)
  const w = result.windows[0]
  assert.equal(w.name, "额度")
  assert.equal(w.limit, 4500)
  assert.equal(w.amount, 4000)
  assert.equal(w.used, 11)
  assert.equal(typeof w.resetsAt, "number")
  assert.ok(w.resetsAt > Math.floor(Date.now() / 1000))
  assert.ok(calls[0].url.includes("/snap-manager/v1/package/overview"))
})

test("无 options.fetch 时仍可用（走全局 fetch 的绑定实现）", () => {
  const hooks = plugin.server()
  assert.equal(typeof hooks.auth.loader, "function")
})
