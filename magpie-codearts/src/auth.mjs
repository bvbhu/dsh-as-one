import { createHash, createHmac } from "node:crypto"

export const CODEARTS_BASE_CN = "https://snap-access.cn-north-4.myhuaweicloud.com"
export const CODEARTS_CHAT_PATH = "/api/v2/chat/completions"

export function encodeRfc3986(value) {
  let out = ""
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte)
    out += /[A-Za-z0-9\-._~]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }
  return out
}

export function canonicalUri(pathname) {
  const raw = pathname || "/"
  const encoded = raw.split("/").map(encodeRfc3986).join("/")
  return encoded.endsWith("/") ? encoded : `${encoded}/`
}

export function canonicalQuery(search) {
  if (!search || search === "?") return ""
  const pairs = []
  for (const part of search.replace(/^\?/, "").split("&")) {
    if (!part) continue
    const eq = part.indexOf("=")
    pairs.push([decodeURIComponent(eq < 0 ? part : part.slice(0, eq)), decodeURIComponent(eq < 0 ? "" : part.slice(eq + 1))])
  }
  pairs.sort((a, b) => a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1))
  return pairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&")
}

export function sha256Hex(data) {
  return createHash("sha256").update(data, "utf8").digest("hex")
}
export function hmacSha256Hex(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest("hex")
}
export function sdkDateOf(now = Date.now()) {
  const d = new Date(now)
  const p = (n, w = 2) => String(n).padStart(w, "0")
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

function defaultSignedHeaderNames(securityToken) {
  const names = ["host", "x-sdk-date"]
  if (securityToken) names.push("x-security-token")
  return names
}

export function buildCanonicalRequest({ method, url, headers, body, signedNames }) {
  const u = new URL(url)
  const lowerHeaders = {}
  for (const [key, value] of Object.entries(headers)) lowerHeaders[key.toLowerCase()] = value
  if (!("host" in lowerHeaders)) lowerHeaders.host = u.host
  const names = (signedNames ?? defaultSignedHeaderNames(lowerHeaders["x-security-token"])).map((n) => n.toLowerCase()).sort()
  const canonicalHeaders = names.map((n) => `${n}:${(lowerHeaders[n] ?? "").trim()}\n`).join("")
  const verb = method.toUpperCase()
  const signedBody = ["PUT", "PATCH", "POST"].includes(verb) ? body : ""
  return `${verb}\n${canonicalUri(u.pathname)}\n${canonicalQuery(u.search)}\n${canonicalHeaders}\n${names.join(";")}\n${sha256Hex(signedBody || "")}`
}
export function buildStringToSign(sdkDate, canonicalRequest) {
  return `SDK-HMAC-SHA256\n${sdkDate}\n${sha256Hex(canonicalRequest)}`
}

export function signCodeartsRequest(opts) {
  const sdkDate = opts.sdkDate ?? sdkDateOf(opts.now)
  const headers = { ...opts.headers, "X-Sdk-Date": sdkDate }
  if (opts.securityToken) headers["X-Security-Token"] = opts.securityToken
  const canonicalRequest = buildCanonicalRequest({ ...opts, headers, body: opts.body ?? null })
  const signature = hmacSha256Hex(opts.secretKey, buildStringToSign(sdkDate, canonicalRequest))
  const signedHeaders = (opts.signedNames ?? defaultSignedHeaderNames(opts.securityToken)).map((n) => n.toLowerCase()).sort()
  headers.Authorization = `SDK-HMAC-SHA256 Access=${opts.accessKey}, SignedHeaders=${signedHeaders.join(";")}, Signature=${signature}`
  return { headers, signedHeaders, canonicalRequest }
}

export function codeartsSessionId(accessKey, domainId) {
  const seed = `${domainId ?? ""}|${accessKey}`
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `ses_${h.toString(16).padStart(8, "0")}${accessKey.slice(-4).toLowerCase()}`
}

const IDENTITY = {
  pluginName: "codemate_vscode", pluginVersion: "26.9.902", ideName: "VSCode", ideVersion: "26.9.902",
  appId: "CodeAgent3.0", language: "zh-cn", clientType: "IDE", functionName: "agent-general",
}
function hexOf(bytes) {
  const buf = new Uint8Array(bytes)
  for (let i = 0; i < bytes; i++) buf[i] = Math.floor(Math.random() * 256)
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")
}
export function codeartsIdentityHeaders({ accessKey, model, domainId, now = Date.now() }) {
  const session = codeartsSessionId(accessKey, domainId)
  const headers = {
    "content-type": "application/json", accept: "application/json",
    "plugin-name": IDENTITY.pluginName, "plugin-version": IDENTITY.pluginVersion,
    "ide-name": IDENTITY.ideName, "ide-version": IDENTITY.ideVersion,
    "app-id": IDENTITY.appId, "X-Language": IDENTITY.language,
    "X-Requested-With": "XMLHttpRequest", "x-ot-client-type": IDENTITY.clientType,
    "x-ot-function": IDENTITY.functionName, "x-ot-session-id": session,
    "user-session-id": session, "x-ot-trace-id": hexOf(16), "x-ot-span-id": hexOf(8),
    "x-snap-traceid": hexOf(16), "user-msg-id": `msg_${hexOf(8)}`,
    "created-time": new Date(now).toISOString(),
  }
  if (model !== undefined && model !== "") {
    headers["model-id"] = model
    headers["model-name"] = model
  }
  return headers
}
