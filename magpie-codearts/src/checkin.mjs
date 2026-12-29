import { CODEARTS_BASE_CN, codeartsIdentityHeaders, signCodeartsRequest } from "./auth.mjs"

const DAY_MS = 86_400_000

export class CodeartsError extends Error {
  constructor(message, status = 0, code = "") {
    super(message)
    this.name = "CodeartsError"
    this.status = status
    this.code = code
  }
}

function secondsOf(value) {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isFinite(n) ? n : null
}
function isoSeconds(value) {
  if (typeof value !== "string" || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

/** `YYYY-MM-DD` → 该日 UTC 23:59:59 的 epoch 秒。 */
export function periodEndSecondsOf(value) {
  if (typeof value !== "string") return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (m === null) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

/** 从 raw 读签到记录（存进 raw_json.checkin）；无/坏 → null。 */
export function readCodeartsCheckin(raw) {
  const checkin = raw && typeof raw === "object" ? raw.checkin : null
  if (!checkin || typeof checkin !== "object") return null
  const claimedRaw = secondsOf(checkin.claimed_at_ms)
  if (claimedRaw === null || claimedRaw <= 0) return null
  const claimedMs = claimedRaw < 1e11 ? Math.round(claimedRaw * 1000) : Math.round(claimedRaw)
  const expireRaw = secondsOf(checkin.expire_at_ms)
  const expireMs = expireRaw === null ? claimedMs + DAY_MS : (expireRaw < 1e11 ? Math.round(expireRaw * 1000) : Math.round(expireRaw))
  const safeExpireMs = expireMs > claimedMs ? expireMs : claimedMs + DAY_MS
  return { claimed_at_ms: claimedMs, expire_at_ms: safeExpireMs, credit: Number(checkin.credit) || 0, day: typeof checkin.day === "string" ? checkin.day : "" }
}

/** 解析 CodeArts 积分总览 —— 纯函数。 */
export function parseCodeartsCredits(payload) {
  const record = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : null)
  const num = (v) => {
    const n = typeof v === "number" ? v : Number(v)
    return Number.isFinite(n) ? n : null
  }
  const total = record(payload["all_credit_package"])
  if (total !== null) {
    const remain = num(total["package_credit_remain"])
    const amount = num(total["package_credit_amount"])
    if (remain === null || amount === null) throw new CodeartsError("codearts 积分总览缺少 package_credit_remain / package_credit_amount")
    return { remaining: remain, limit: amount, used: num(total["package_credit_used"]) ?? Math.max(0, amount - remain), expiring: num(total["expiring_credit_amount"]) ?? 0 }
  }
  let remain = 0, amount = 0, used = 0, expiring = 0, found = 0
  for (const key of ["basic_package", "bonus_credit_package", "ondemand_credit_package"]) {
    const pkg = record(payload[key])
    if (pkg === null) continue
    const r = num(pkg["package_credit_remain"])
    const a = num(pkg["package_credit_amount"])
    if (r === null || a === null) continue
    remain += r
    amount += a
    used += num(pkg["package_credit_used"]) ?? Math.max(0, a - r)
    expiring += num(pkg["expiring_credit_amount"]) ?? 0
    found += 1
  }
  if (found === 0) throw new CodeartsError("codearts 积分总览缺少 all_credit_package（上游应答形态变了）")
  return { remaining: remain, limit: amount, used, expiring }
}

const PACKAGE_OVERVIEW_PATH = "/snap-manager/v1/package/overview"
const STATISTICS_PLUGIN_PATH = "/snap-manager/v1/statistics/plugin"

/** 只读的签名 GET（额度探针用）。 */
async function signedGet(path, account, fetchFn, timeoutMs) {
  const base = (account.baseUrl || CODEARTS_BASE_CN).replace(/\/+$/, "")
  const url = `${base}${path}`
  const signed = signCodeartsRequest({
    accessKey: account.accessKey,
    secretKey: account.secretKey,
    method: "GET",
    url,
    headers: { ...codeartsIdentityHeaders({ accessKey: account.accessKey, domainId: account.domainId }), "Agent-Type": "PromptCenter" },
    ...("securityToken" in account && account.securityToken ? { securityToken: account.securityToken } : {}),
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchFn(url, { method: "GET", headers: signed.headers, signal: controller.signal })
  } catch (error) {
    throw new CodeartsError(`codearts 额度查询连接失败: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text()
  if (!response.ok) throw new CodeartsError(`codearts ${path} HTTP ${response.status}: ${text.slice(0, 300)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new CodeartsError(`codearts ${path} 响应不是 JSON(HTTP ${response.status})`)
  }
}

/**
 * CodeArts 单账号额度探针（B 族 AK/SK），只读、不烧额度。
 *
 * ## 到期估算（用户 2026-11-16 定案「设法估算」）
 * - 积分总览只给数量（expiring_credit_amount），没有绝对时间；
 * - 规则 1：`expiring_credit_amount > 0` → 有积分马上作废 → 明天此刻（优先用签到落库记录 +24h）；
 * - 规则 2：否则 → end_date 的前一天 23:59:59（end_date 是周期结束的次日起始日），
 *   end_date 读不到时按「下一个自然月起始日的前一天」兜底。
 * 拿不到时 expires_at 留 null，**绝不虚报**。
 */
export async function probeCodeartsQuota({ account, fetchFn = fetch, timeoutMs = 20_000, baseUrl }) {
  const acc = { ...account, ...(baseUrl ? { baseUrl } : {}) }
  const payload = await signedGet(PACKAGE_OVERVIEW_PATH, acc, fetchFn, timeoutMs)
  const credits = parseCodeartsCredits(payload)
  const fetchedAt = Math.floor(Date.now() / 1000)

  let expiresAt = null
  let expiryBasis = "unknown"
  if (credits.expiring > 0) {
    let fromCheckin = null
    try {
      const rec = readCodeartsCheckin(account.raw)
      if (rec !== null) {
        const sec = Math.floor(rec.expire_at_ms / 1000)
        if (sec > fetchedAt) fromCheckin = sec
      }
    } catch {
      /* 坏记录 → 退回粗估 */
    }
    expiresAt = fromCheckin ?? fetchedAt + 86_400
    expiryBasis = fromCheckin !== null ? "checkin-record" : "expiring-tomorrow"
  } else {
    try {
      const stats = await signedGet(STATISTICS_PLUGIN_PATH, acc, fetchFn, timeoutMs)
      const endDate = typeof stats["end_date"] === "string" ? stats["end_date"] : ""
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endDate.trim())
      if (m !== null) {
        const dayStart = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000
        const prevDay = periodEndSecondsOf(new Date((dayStart - 86_400) * 1000).toISOString().slice(0, 10))
        if (prevDay !== null && prevDay > fetchedAt) {
          expiresAt = prevDay
          expiryBasis = "period-end"
        }
      }
    } catch {
      /* end_date 读不到 → 走写死兜底 */
    }
    if (expiresAt === null) {
      const now = new Date(fetchedAt * 1000)
      const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
      expiresAt = periodEndSecondsOf(new Date(nextMonthStart.getTime() - 86_400 * 1000).toISOString().slice(0, 10))
      expiryBasis = "period-end-fallback"
    }
  }
  if (expiresAt === null || expiresAt <= fetchedAt) {
    expiresAt = null
    expiryBasis = "unknown"
  }
  return { credentialKey: "", remaining: credits.remaining, limit: credits.limit, expires_at: expiresAt, fetchedAt, basis: expiryBasis }
}

const IDE_DELIVERY_PATH = "/v1/ops/delivery?channel=IDE"
const IDE_CLAIM_PATH = "/v1/ops/claim"
const IDE_CONFIRM_PATH = "/v1/ops/confirm"
const IDE_CHECKIN_TYPE = "USER_LOGIN"
const IDE_CONFLICT_CODE = 40001
const IDE_SIGNED_STATUSES = new Set(["CONFIRMED", "CONSUMED"])
const IDE_TIMEOUT_MS = 20_000

/** 签名并请求（签到用）；返回 JSON，业务/网络失败抛 CodeartsError。 */
async function signedRequest(path, { method = "GET", account, body, fetchFn = fetch, signal }) {
  const base = (account.baseUrl || CODEARTS_BASE_CN).replace(/\/+$/, "")
  const url = `${base}${path}`
  const bodyText = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body)
  const signed = signCodeartsRequest({
    accessKey: account.accessKey,
    secretKey: account.secretKey,
    method,
    url,
    headers: { ...codeartsIdentityHeaders({ accessKey: account.accessKey, domainId: account.domainId }), "Agent-Type": "PromptCenter" },
    body: bodyText,
    ...("securityToken" in account && account.securityToken ? { securityToken: account.securityToken } : {}),
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), IDE_TIMEOUT_MS)
  let response
  try {
    response = await fetchFn(url, { method, headers: signed.headers, body: bodyText, signal: signal || controller.signal })
  } catch (error) {
    throw new CodeartsError(`CodeArts 请求失败: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text()
  if (!response.ok) throw new CodeartsError(`CodeArts 请求 HTTP ${response.status}: ${text.slice(0, 300)}`, response.status)
  try {
    return JSON.parse(text)
  } catch {
    throw new CodeartsError(`CodeArts 响应不是 JSON: ${text.slice(0, 120)}`, response.status)
  }
}

function pickIdeCheckinCampaign(items) {
  return items.find((item) => String(item.type).toUpperCase() === IDE_CHECKIN_TYPE) ?? items.find((item) => String(item.title).includes("签到"))
}

/**
 * CodeArts IDE 每日签到：delivery → 挑签到活动 → claim → confirm。
 *
 * - 干跑（confirm:false）：只查活动列表，零写请求；
 * - 已签（CONFIRMED/CONSUMED）或 claim 回 40001 并发冲突 → done；
 * - claim 后**必须 confirm**（漏 confirm 积分不入账）。
 */
export async function codeartsIdeCheckin({ account, fetchFn = fetch, signal, confirm = true }) {
  const delivery = await signedRequest(IDE_DELIVERY_PATH, { method: "GET", account, fetchFn, signal })
  const bizCode = typeof delivery?.code === "number" ? delivery.code : Number(delivery?.code)
  if (Number.isFinite(bizCode) && bizCode !== 0) {
    return { outcome: "failed", credit: 0, message: `活动列表业务失败(code ${bizCode})${delivery?.message ? `:${delivery.message}` : ""}` }
  }
  const items = Array.isArray(delivery?.data?.items) ? delivery.data.items : []
  const campaign = pickIdeCheckinCampaign(items)
  if (!campaign) return { outcome: "failed", credit: 0, message: "没有签到活动(USER_LOGIN)" }
  const today = typeof campaign.status === "string" ? campaign.status.toUpperCase() : ""
  if (IDE_SIGNED_STATUSES.has(today)) {
    return { outcome: "done", credit: Number(campaign.benefitAmount ?? 0), message: "今日已签到(已确认入账)" }
  }
  if (today === "CLAIMED") {
    // 已领未确认：补 confirm（漏了积分不入账）；干跑视为 already。
    if (!confirm) return { outcome: "done", credit: 0, message: "干跑:已领取但未确认" }
    const ack = await signedRequest(IDE_CONFIRM_PATH, { method: "POST", account, fetchFn, signal, body: { campaignId: campaign.campaignId } })
    const code = typeof ack["code"] === "number" ? ack["code"] : -1
    if (code !== 0) return { outcome: "done", credit: 0, message: `补确认被拒(code ${code})${ack?.message ? `:${ack.message}` : ""} —— 积分未入账` }
    const data = ack["data"] ?? {}
    return { outcome: "claimed", credit: Number(data["totalAmount"]) || Number(campaign.benefitAmount) || 0, message: "补确认成功,积分应已入账" }
  }
  if (!confirm) {
    return { outcome: "claimed", credit: Number(campaign.benefitAmount ?? 0), message: `可领取 ${campaign.benefitAmount} 积分(干跑,未写)` }
  }
  const claim = await signedRequest(IDE_CLAIM_PATH, { method: "POST", account, fetchFn, signal, body: { campaignId: campaign.campaignId, channel: "IDE" } })
  const claimCode = typeof claim["code"] === "number" ? claim["code"] : -1
  if (claimCode === IDE_CONFLICT_CODE) {
    return { outcome: "done", credit: 0, message: "今日已签(上游回报并发冲突/重复领取)" }
  }
  if (claimCode !== 0) {
    return { outcome: "failed", credit: 0, message: `claim 被拒(code ${claimCode})${claim?.message ? `:${claim.message}` : ""}` }
  }
  const claimData = claim["data"] ?? {}
  const credit = Number(claimData["totalAmount"]) || Number(campaign.benefitAmount) || 0
  const ack = await signedRequest(IDE_CONFIRM_PATH, { method: "POST", account, fetchFn, signal, body: { campaignId: campaign.campaignId } })
  const confirmCode = typeof ack["code"] === "number" ? ack["code"] : -1
  if (confirmCode !== 0) {
    return { outcome: "failed", credit, message: `claim 成功但 confirm 被拒(code ${confirmCode})${ack?.message ? `:${ack.message}` : ""} —— 积分未入账` }
  }
  const confirmData = ack["data"] ?? {}
  const expireAt = isoSeconds(confirmData["expireAt"]) ?? isoSeconds(claimData["expireAt"])
  const message = expireAt !== null ? `获得 ${credit} 积分，${expireAt} 过期（签到积分只有24小时）` : `签到成功，获得 ${credit} 积分`
  return { outcome: "claimed", credit, message }
}
