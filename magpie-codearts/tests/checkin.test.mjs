import test from "node:test"
import assert from "node:assert/strict"

import { parseCodeartsCredits, periodEndSecondsOf, probeCodeartsQuota, readCodeartsCheckin } from "../src/checkin.mjs"
import { CREDENTIALS, makeFakeFetch } from "./fake-fetch.mjs"

test("parseCodeartsCredits：合计节点优先，逐包兜底", () => {
  const total = parseCodeartsCredits({ all_credit_package: { package_credit_amount: 4500, package_credit_remain: 4000, package_credit_used: 500, expiring_credit_amount: 100 } })
  assert.deepEqual(total, { remaining: 4000, limit: 4500, used: 500, expiring: 100 })
  const packed = parseCodeartsCredits({
    basic_package: { package_credit_amount: 100, package_credit_remain: 90 },
    bonus_credit_package: { package_credit_amount: 50, package_credit_remain: 40 },
  })
  assert.equal(packed.remaining, 130)
  assert.equal(packed.limit, 150)
})

test("periodEndSecondsOf：YYYY-MM-DD → 当天 23:59:59", () => {
  assert.equal(periodEndSecondsOf("2026-12-31"), Math.floor(Date.UTC(2026, 11, 31, 23, 59, 59) / 1000))
  assert.equal(periodEndSecondsOf("bad"), null)
})

test("readCodeartsCheckin：坏记录/过去时刻回退", () => {
  assert.equal(readCodeartsCheckin({}), null)
  const now = Math.floor(Date.now() / 1000)
  const rec = readCodeartsCheckin({ checkin: { claimed_at_ms: now * 1000, expire_at_ms: (now - 100) * 1000, credit: 100 } })
  assert.equal(rec.expire_at_ms, (now + 86_400) * 1000)
})

test("probeCodeartsQuota：有即将过期积分 → 用签到记录里的 expireAt", async () => {
  const future = Math.floor(Date.now() / 1000) + 3600
  const { fetchFn } = makeFakeFetch({
    "/snap-manager/v1/package/overview": () => ({ body: { all_credit_package: { package_credit_amount: 4500, package_credit_remain: 4000, expiring_credit_amount: 100 } } }),
  })
  const result = await probeCodeartsQuota({
    account: { ...CREDENTIALS, raw: { checkin: { claimed_at_ms: (future - 3600) * 1000, expire_at_ms: future * 1000, credit: 100 } } },
    fetchFn,
  })
  assert.equal(result.expires_at, future)
  assert.equal(result.basis, "checkin-record")
})

test("probeCodeartsQuota：无 expiring → 读 statistics/plugin 的 end_date", async () => {
  const { fetchFn } = makeFakeFetch({
    "/snap-manager/v1/package/overview": () => ({ body: { all_credit_package: { package_credit_amount: 4500, package_credit_remain: 4000, expiring_credit_amount: 0 } } }),
    "/snap-manager/v1/statistics/plugin": () => ({ body: { end_date: "2999-01-01" } }),
  })
  const result = await probeCodeartsQuota({ account: CREDENTIALS, fetchFn })
  assert.equal(result.expires_at, periodEndSecondsOf("2998-12-31"))
  assert.equal(result.basis, "period-end")
})
