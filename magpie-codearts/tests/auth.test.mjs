import test from "node:test"
import assert from "node:assert/strict"

import {
  CODEARTS_BASE_CN,
  CODEARTS_CHAT_PATH,
  canonicalQuery,
  canonicalUri,
  codeartsIdentityHeaders,
  encodeRfc3986,
  hmacSha256Hex,
  sdkDateOf,
  sha256Hex,
  signCodeartsRequest,
} from "../src/auth.mjs"

const BODY = '{"model":"glm-5.3","stream":true}'

test("encodeRfc3986 / canonicalUri / canonicalQuery 严格编码", () => {
  assert.equal(encodeRfc3986("a b/c"), "a%20b%2Fc")
  assert.equal(encodeRfc3986("!*'()"), "%21%2A%27%28%29")
  assert.equal(canonicalUri("/api/v2/chat/completions"), "/api/v2/chat/completions/")
  assert.equal(canonicalQuery("?b=2&a=1&a=0"), "a=0&a=1&b=2")
  assert.equal(canonicalQuery("?q=a%20b"), "q=a%20b")
})

test("摘要与 sdkDate 口径", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  assert.equal(hmacSha256Hex("Jefe", "what do ya want for nothing?"), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843")
  assert.equal(sdkDateOf(Date.UTC(2026, 10, 16, 0, 0, 0)), "20261116T000000Z")
})

test("CanonicalRequest 两处怪癖：尾斜杠 + 空行", () => {
  const signed = signCodeartsRequest({
    accessKey: "AKID",
    secretKey: "SKID",
    method: "POST",
    url: `${CODEARTS_BASE_CN}${CODEARTS_CHAT_PATH}`,
    headers: { "content-type": "application/json", "X-Sdk-Date": "20261116T000000Z" },
    body: BODY,
    sdkDate: "20261116T000000Z",
  })
  const canonical = signed.canonicalRequest
  assert.ok(canonical.startsWith("POST\n/api/v2/chat/completions/\n"))
  assert.ok(canonical.includes("\n\nhost;x-sdk-date\n"))
  assert.ok(canonical.endsWith(sha256Hex(BODY)))
  assert.deepEqual(signed.signedHeaders, ["host", "x-sdk-date"])
  assert.match(signed.headers.Authorization, /^SDK-HMAC-SHA256 Access=AKID, SignedHeaders=host;x-sdk-date, /)
})

test("带 securityToken 时签 x-security-token", () => {
  const signed = signCodeartsRequest({
    accessKey: "AKID",
    secretKey: "SKID",
    securityToken: "STS-TOKEN",
    method: "GET",
    url: `${CODEARTS_BASE_CN}/v1/ops/delivery?channel=IDE`,
    headers: { "X-Sdk-Date": "20261116T000000Z" },
    sdkDate: "20261116T000000Z",
  })
  assert.deepEqual(signed.signedHeaders, ["host", "x-sdk-date", "x-security-token"])
  assert.equal(signed.headers["X-Security-Token"], "STS-TOKEN")
})

test("identity 头带 model-id / model-name，逐字不 trim", () => {
  const headers = codeartsIdentityHeaders({ accessKey: "AKID", model: "glm-5.3 ", domainId: "bv" })
  assert.equal(headers["model-id"], "glm-5.3 ")
  assert.equal(headers["model-name"], "glm-5.3 ")
  assert.match(headers["x-ot-session-id"], /^ses_[0-9a-f]{8}akid$/)
})
