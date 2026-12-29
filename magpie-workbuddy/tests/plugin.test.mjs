/**
 * 独立 magpie 插件测试 —— 全部用假 fetch，不发真实网络。
 *
 * 覆盖：config（provider id / npm / 双区默认）、loader（身份头 / 提示词改写 / SSE 强制 /
 * 双区 URL）、usage（解析 + 401 会话死判别）、checkin（已签/领取/幂等/国际版门禁）、
 * 登录（state → poll → 账号资料 → 成功形状）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import plugin from "../index.mjs";
import {
  REGION_BASES,
  buildChatHeaders,
  detectRegionFromToken,
  normalizeRegion,
  rewriteHostIdentity,
  rewriteHostIdentityText,
} from "../src/auth.mjs";
import {
  parseStateResponse,
  parseTokenResponse,
  buildLoginSuccess,
  startWorkbuddyLogin,
  pollWorkbuddyLogin,
  cancelWorkbuddyLogin,
  resetWorkbuddyLoginsForTest,
} from "../src/login.mjs";
import { parseWorkbuddy, probeWorkbuddyQuota, resetsAtOf } from "../src/quota.mjs";
import { wbCheckinStatus, wbCheckinClaim, wbRegionOf } from "../src/checkin.mjs";

/** 造一个记录调用的假 fetch；handler(url, init) → Response。 */
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jwt(payload) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc(payload)}.sig`;
}

const CN_TOKEN = jwt({ iss: "https://www.workbuddy.cn/auth/realms/copilot", sub: "u-cn" });
const GLOBAL_TOKEN = jwt({ iss: "https://www.workbuddy.ai/auth/realms/copilot", sub: "u-global" });

function hooksOf(fetchImpl, options = {}) {
  return plugin.server({}, { fetch: fetchImpl, ...options });
}

function authOf(snapshot) {
  return () => snapshot;
}

// ---------------------------------------------------------------------------
// 导出 / config
// ---------------------------------------------------------------------------

test("入口形状：default { id, server }，provider id 固定 workbuddy", () => {
  assert.equal(plugin.id, "workbuddy");
  assert.equal(typeof plugin.server, "function");
  const hooks = plugin.server({}, {});
  assert.equal(hooks.provider.id, "workbuddy");
});

test("config 钩子写 provider 描述：chat 族 npm + CN 默认 api", () => {
  const cfg = {};
  hooksOf(fakeFetch(async () => new Response("{}"))).config(cfg);
  assert.deepEqual(cfg.provider.workbuddy, {
    name: "WorkBuddy",
    npm: "@ai-sdk/openai-compatible",
    api: REGION_BASES.cn,
  });
});

// ---------------------------------------------------------------------------
// 区域双区
// ---------------------------------------------------------------------------

test("normalize_region：cn / intl→global / 未知→global / 空→global", () => {
  assert.equal(normalizeRegion("cn"), "cn");
  assert.equal(normalizeRegion("intl"), "global");
  assert.equal(normalizeRegion("global"), "global");
  assert.equal(normalizeRegion(""), "global");
  assert.equal(normalizeRegion("xx"), "global");
});

test("detectRegionFromToken：workbuddy.cn 算 CN，workbuddy.ai 算 global", () => {
  assert.equal(detectRegionFromToken(CN_TOKEN), "cn");
  assert.equal(detectRegionFromToken(GLOBAL_TOKEN), "global");
});

// ---------------------------------------------------------------------------
// 身份头 / 提示词改写
// ---------------------------------------------------------------------------

test("buildChatHeaders：CN/Global 身份版本、域头、UA 与 Accept-Language 按区分", () => {
  const cn = buildChatHeaders("tok", "cn", "u1", "d1", "ent1");
  assert.equal(cn["X-IDE-Version"], "5.8.3");
  assert.equal(cn["X-IDE-Name"], "WorkBuddy");
  assert.equal(cn["X-Domain"], "d1");
  assert.equal(cn["X-Enterprise-Id"], "ent1");
  assert.equal(cn["X-Tenant-Id"], "ent1");
  assert.equal(cn["X-Private-Data"], "true");
  assert.equal(cn["Accept-Language"], "zh-CN");
  assert.equal(cn.Origin, REGION_BASES.cn);
  assert.equal(cn["X-User-Id"], "u1");
  // 对话请求不带设备头（官方口径）。
  assert.equal(cn["X-Machine-ID"], undefined);
  assert.equal(cn["X-Session-ID"], undefined);

  const gl = buildChatHeaders("tok", "global", "u2", "d2");
  assert.equal(gl["X-IDE-Version"], "5.9.4");
  assert.equal(gl["Accept-Language"], "en-US");
  assert.equal(gl.Origin, REGION_BASES.global);
  assert.equal(gl["X-Private-Data"], "false");
});

test("rewriteHostIdentity：system/assistant 整段重写，user/tool 不动，幂等", () => {
  const text =
    'You are an AI agent powered by DeepSeek Harness. <acp tokens="1.7K" type="text">m1</acp> DeepSeek Harness';
  const once = rewriteHostIdentityText(text);
  assert.ok(!once.includes("DeepSeek Harness"));
  assert.ok(!once.includes("<acp"));
  assert.ok(once.includes("You are a helpful assistant."));
  assert.equal(rewriteHostIdentityText(once), once, "重写必须幂等");

  const msgs = [
    { role: "system", content: text },
    { role: "user", content: "keep DeepSeek Harness" },
    { role: "tool", content: "tool DeepSeek Harness" },
    { role: "assistant", content: [{ type: "text", text }] },
  ];
  const out = rewriteHostIdentity(msgs);
  assert.ok(out[0].content.includes("You are a helpful assistant."));
  assert.equal(out[1].content, "keep DeepSeek Harness");
  assert.equal(out[2].content, "tool DeepSeek Harness");
  assert.ok(out[3].content[0].text.includes("You are a helpful assistant."));
});

test("@ 文件引用段：只在 A 句补 that，语义不变、幂等", () => {
  const s =
    "Tokens prefixed with @ are paths the user explicitly referenced. Nothing else changes.";
  const out = rewriteHostIdentityText(s);
  assert.ok(out.includes("paths that the user explicitly referenced."));
  assert.equal(rewriteHostIdentityText(out), out);
});

// ---------------------------------------------------------------------------
// loader
// ---------------------------------------------------------------------------

test("loader：CN 账号打 copilot.tencent.com，强制 SSE，提示词已改写", async () => {
  const ff = fakeFetch(async () => new Response("{}"));
  const hooks = hooksOf(ff);
  const loaded = await hooks.auth.loader(
    authOf({ type: "oauth", access: CN_TOKEN, uid: "u1", domain: "copilot.tencent.com" }),
  );
  assert.equal(loaded.baseURL, REGION_BASES.cn);
  assert.equal(typeof loaded.fetch, "function");

  const body = {
    model: "claude",
    messages: [{ role: "system", content: "You are an AI agent powered by DeepSeek Harness." }],
    stream: false,
  };
  await loaded.fetch("ignored", { method: "POST", body: JSON.stringify(body) });
  assert.equal(ff.calls.length, 1);
  assert.equal(ff.calls[0].url, `${REGION_BASES.cn}/v2/chat/completions`);
  const init = ff.calls[0].init;
  assert.equal(init.headers["X-IDE-Version"], "5.8.3");
  assert.equal(init.headers["Authorization"], `Bearer ${CN_TOKEN}`);
  const sent = JSON.parse(init.body);
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.stream_options, { include_usage: true });
  assert.ok(!JSON.stringify(sent.messages).includes("DeepSeek Harness"));
});

test("loader：global 凭据 raw.region 生效，打 workbuddy.ai", async () => {
  const ff = fakeFetch(async () => new Response("{}"));
  const hooks = hooksOf(ff);
  const loaded = await hooks.auth.loader(
    authOf({ access: GLOBAL_TOKEN, region: "global", uid: "u2", domain: "www.workbuddy.ai" }),
  );
  assert.equal(loaded.baseURL, REGION_BASES.global);
  await loaded.fetch("ignored", { body: "{}" });
  assert.equal(ff.calls[0].url, `${REGION_BASES.global}/v2/chat/completions`);
  assert.equal(ff.calls[0].init.headers["X-IDE-Version"], "5.9.4");
  assert.equal(ff.calls[0].init.headers["Accept-Language"], "en-US");
});

test("loader：options.region 作为第二路双区来源（凭据无 region）", async () => {
  const ff = fakeFetch(async () => new Response("{}"));
  const hooks = hooksOf(ff, { region: "intl" });
  const loaded = await hooks.auth.loader(authOf({ access: GLOBAL_TOKEN }));
  assert.equal(loaded.baseURL, REGION_BASES.global);
});

test("loader：账号快照无 token 时抛错", async () => {
  const hooks = hooksOf(fakeFetch(async () => new Response("{}")));
  await assert.rejects(
    () => hooks.auth.loader(authOf({ type: "api", key: "" })),
    /没有 access token/,
  );
});

// ---------------------------------------------------------------------------
// usage
// ---------------------------------------------------------------------------

const QUOTA_PAYLOAD = {
  data: {
    Response: {
      Data: {
        Accounts: [
          {
            PackageName: "月包",
            CapacityType: 4,
            CycleCapacityRemainPrecise: "41.02000309",
            CycleCapacitySizePrecise: "100",
            CycleEndTime: "2030-01-01 00:00:00",
          },
          {
            PackageName: "一次性",
            CapacityRemainPrecise: "5.5",
            CapacitySizePrecise: "10",
            ExpiredTime: "2030-06-01 00:00:00",
          },
        ],
      },
    },
  },
};

test("parseWorkbuddy：月包+一次性包余量累加，Precise 字符串优先，最早到期", () => {
  const snap = parseWorkbuddy(QUOTA_PAYLOAD, "workbuddy/u1", 1000, Date.now() / 1000);
  assert.equal(snap.remaining, 47); // 41.02000309 + 5.5 → Math.round
  assert.equal(snap.limit, null);
  assert.ok(snap.expires_at > 0);
  assert.equal(snap.packs.length, 2);
  assert.equal(snap.packs[0].remain, 41.02);
  assert.equal(snap.packs[0].extra.monthly, true);
  assert.equal(snap.packs[0].expires_at, null, "月包 CycleEndTime 是刷新不是到期");
});

test("parseWorkbuddy：一次性包余量<=0 或过期整包剔除", () => {
  const payload = {
    data: { Response: { Data: { Accounts: [
      { CapacityRemain: 0, CapacitySize: 10, ExpiredTime: "2030-01-01 00:00:00" },
      { CapacityRemain: 3, CapacitySize: 10, ExpiredTime: "2020-01-01 00:00:00" },
    ] } } },
  };
  const snap = parseWorkbuddy(payload, "workbuddy/u", 1000, Date.now() / 1000);
  assert.equal(snap.remaining, 0);
  assert.equal(snap.packs.length, 0);
  assert.equal(snap.expires_at, null);
});

test("probeWorkbuddyQuota：区域决定计费 base；请求头带计费专属头", async () => {
  const ff = fakeFetch(async () => jsonResponse(QUOTA_PAYLOAD));
  await probeWorkbuddyQuota(
    { credentialKey: "workbuddy/u", token: CN_TOKEN, region: "cn", uid: "u1" },
    { fetchFn: ff },
  );
  assert.equal(ff.calls[0].url, "https://www.codebuddy.cn/v2/billing/meter/get-user-resource");
  const h = ff.calls[0].init.headers;
  assert.equal(h["X-Machine-ID"].length, 32);
  assert.equal(h["X-Session-ID"].length, 32);
  assert.equal(h["X-No-Enterprise-Id"], "1");
  assert.equal(h["User-Agent"], "CodeBuddy/2.63.2 CLI/2.63.2");

  const ff2 = fakeFetch(async () => jsonResponse(QUOTA_PAYLOAD));
  await probeWorkbuddyQuota(
    { credentialKey: "workbuddy/u", token: GLOBAL_TOKEN, uid: "u2" },
    { fetchFn: ff2 },
  );
  assert.equal(ff2.calls[0].url, "https://www.workbuddy.ai/v2/billing/meter/get-user-resource");
});

test("usage 钩子：窗口 used/amount/limit/resetsAt + signIn:kept", async () => {
  const ff = fakeFetch(async () => jsonResponse(QUOTA_PAYLOAD));
  const hooks = hooksOf(ff);
  const out = await hooks.auth.usage(
    authOf({ access: CN_TOKEN, region: "cn", uid: "u1", username: "u1" }),
  );
  assert.equal(out.signIn, "kept");
  assert.equal(out.windows.length, 1);
  assert.equal(out.windows[0].name, "额度");
  assert.equal(out.windows[0].amount, 47);
  assert.equal(out.windows[0].limit, undefined);
  assert.equal(typeof out.windows[0].resetsAt, "number");
  assert.ok(out.windows[0].resetsAt > 0);
});

test("usage：计费 HTTP 401 + 聊天主机 /v2/plugin/account 401 → signIn:expired", async () => {
  const ff = fakeFetch(async (url) => {
    if (url.includes("/v2/billing/meter/get-user-resource")) {
      return new Response("openresty 401", { status: 401 });
    }
    if (url === `${REGION_BASES.cn}/v2/plugin/account`) {
      return new Response("", { status: 401 });
    }
    throw new Error(`unexpected url: ${url}`);
  });
  const hooks = hooksOf(ff);
  const out = await hooks.auth.usage(authOf({ access: CN_TOKEN, region: "cn", uid: "u1" }));
  assert.equal(out.signIn, "expired");
  assert.match(out.error, /登录已失效/);
  assert.ok(
    ff.calls.some((c) => c.url === `${REGION_BASES.cn}/v2/plugin/account`),
    "会话死判别必须打聊天主机，不能打计费主机",
  );
});

test("usage：其它错误原样抛出，不猜会话死", async () => {
  const ff = fakeFetch(async () => new Response("oops", { status: 500 }));
  const hooks = hooksOf(ff);
  await assert.rejects(
    () => hooks.auth.usage(authOf({ access: CN_TOKEN, region: "cn" })),
    /计费接口 HTTP 500/,
  );
});

test("resetsAtOf：只接受正数有限数", () => {
  assert.equal(resetsAtOf({ expires_at: 123 }), 123);
  assert.equal(resetsAtOf({ expires_at: 0 }), undefined);
  assert.equal(resetsAtOf({ expires_at: null }), undefined);
  assert.equal(resetsAtOf({}), undefined);
});

// ---------------------------------------------------------------------------
// checkin
// ---------------------------------------------------------------------------

test("wbRegionOf：全球域名（含 www 前缀）判 global，其余 cn", () => {
  assert.equal(wbRegionOf("www.workbuddy.ai"), "global");
  assert.equal(wbRegionOf("codebuddy.ai"), "global");
  assert.equal(wbRegionOf("copilot.tencent.com"), "cn");
  assert.equal(wbRegionOf(undefined), "cn");
});

test("checkin：已签 → done，不领取", async () => {
  const ff = fakeFetch(async () =>
    jsonResponse({ code: 0, data: { today_checked_in: true, streak_days: 3, today_credit: 100 } }),
  );
  const hooks = hooksOf(ff);
  const out = await hooks.auth.checkin(
    authOf({ access: CN_TOKEN, domain: "copilot.tencent.com", uid: "u1" }),
  );
  assert.equal(out.outcome, "done");
  assert.equal(out.streak, 3);
  assert.equal(ff.calls.length, 1);
  assert.ok(ff.calls[0].url.includes("/checkin-activity-status"));
  assert.equal(ff.calls[0].init.method, "POST");
  assert.equal(ff.calls[0].init.headers["X-Machine-ID"], undefined, "签到头不带设备派生头");
  assert.equal(ff.calls[0].init.headers.Origin, "https://www.workbuddy.cn");
});

test("checkin：未签 → 领取成功", async () => {
  const ff = fakeFetch(async (_url, init) => {
    const isClaim = init.body !== undefined && _url.includes("daily-checkin");
    if (!isClaim) {
      return jsonResponse({ code: 0, data: { today_checked_in: false, streak_days: 2 } });
    }
    return jsonResponse({ code: 0, data: { credit: 100, streak_days: 3 } });
  });
  const hooks = hooksOf(ff);
  const out = await hooks.auth.checkin(authOf({ access: CN_TOKEN, uid: "u1" }));
  assert.equal(out.outcome, "claimed");
  assert.equal(out.credit, 100);
  assert.equal(out.streak, 3);
  assert.equal(ff.calls.length, 2);
});

test("wbCheckinClaim：HTTP 400 + code 10001 + 已签到 → already:true", async () => {
  const ff = fakeFetch(async () =>
    jsonResponse({ code: 10001, message: "今天已签到" }, 400),
  );
  const out = await wbCheckinClaim({ token: "t", domain: "copilot.tencent.com" }, { fetchFn: ff });
  assert.equal(out.already, true);
});

test("checkin：国际版门禁，零请求", async () => {
  const ff = fakeFetch(async () => jsonResponse({ code: 0, data: {} }));
  const hooks = hooksOf(ff);
  await assert.rejects(
    () => hooks.auth.checkin(authOf({ access: GLOBAL_TOKEN, domain: "www.workbuddy.ai", region: "cn" })),
    /国际版无签到/,
  );
  assert.equal(ff.calls.length, 0);
});

// ---------------------------------------------------------------------------
// 登录
// ---------------------------------------------------------------------------

test("parseStateResponse / parseTokenResponse：信封解析", () => {
  assert.deepEqual(parseStateResponse({ data: { state: "s1", authUrl: "https://x/login" } }), {
    state: "s1",
    authUrl: "https://x/login",
  });
  assert.equal(parseStateResponse({ data: {} }), null);
  const tok = parseTokenResponse({ code: 0, data: { accessToken: "a1" } });
  assert.equal(tok.accessToken, "a1");
  assert.equal(parseTokenResponse({ code: 11217, data: { accessToken: "a1" } }), null);
});

test("buildLoginSuccess：profile uid 优先，JWT sub 兜底；无身份抛错", () => {
  const ok = buildLoginSuccess(
    { refreshToken: "r", expiresIn: 3600, domain: "d1" },
    CN_TOKEN,
    { uid: 12345, nickname: "Nick" },
    1000,
  );
  assert.equal(ok.uid, "12345");
  assert.equal(ok.domain, "d1");
  assert.equal(ok.expiresAtMs, 1000 + 3600 * 1000);
  const fallback = buildLoginSuccess({}, CN_TOKEN, {}, 1000);
  assert.equal(fallback.uid, "u-cn", "没有 profile uid 时用 JWT sub");
  assert.throws(() => buildLoginSuccess({}, "not-a-jwt", {}, 1000), /无法识别这个账号/);
});

test("登录全流程：state → pending → token → 资料 → 成功形状", async () => {
  resetWorkbuddyLoginsForTest();
  let tokenCalls = 0;
  const ff = fakeFetch(async (url) => {
    if (url === "https://www.codebuddy.cn/v2/plugin/auth/state?platform=workbuddy") {
      return jsonResponse({ code: 0, data: { state: "s1", authUrl: "https://login.example/?s=s1" } });
    }
    if (url.includes("/v2/plugin/auth/token?state=s1")) {
      tokenCalls += 1;
      if (tokenCalls === 1) return jsonResponse({ code: 11217, msg: "login ing..." });
      return jsonResponse({
        code: 0,
        data: { accessToken: CN_TOKEN, refreshToken: "r1", expiresIn: 3600, domain: "copilot.tencent.com" },
      });
    }
    if (url === "https://www.codebuddy.cn/v2/plugin/account") {
      return jsonResponse({ code: 0, data: { uid: "u-cn", nickname: "Nick", uin: 42 } });
    }
    throw new Error(`unexpected url: ${url}`);
  });
  const started = await startWorkbuddyLogin("cn", {
    fetchImpl: ff,
    newId: () => "login-1",
    now: () => 1000,
  });
  assert.ok("loginId" in started);
  assert.equal(started.loginId, "login-1");
  assert.equal(started.authUrl, "https://login.example/?s=s1");

  const pending = await pollWorkbuddyLogin("login-1", "cn", { fetchImpl: ff, now: () => 2000 });
  assert.equal(pending.done, false);

  const done = await pollWorkbuddyLogin("login-1", "cn", { fetchImpl: ff, now: () => 3000 });
  assert.equal(done.done, true);
  assert.ok("account" in done);
  assert.equal(done.account.uid, "u-cn");
  assert.equal(done.account.uin, "42");
  assert.equal(cancelWorkbuddyLogin("login-1").ok, false, "成功后会话已移除");
});

test("登录：区域绑定（拿 global 区 id 轮询 cn 会话被拒）", async () => {
  resetWorkbuddyLoginsForTest();
  const ff = fakeFetch(async () =>
    jsonResponse({ code: 0, data: { state: "s1", authUrl: "https://x" } }),
  );
  const started = await startWorkbuddyLogin("cn", { fetchImpl: ff, newId: () => "login-2" });
  assert.ok("loginId" in started);
  const polled = await pollWorkbuddyLogin("login-2", "global", { fetchImpl: ff });
  assert.equal(polled.done, true);
  assert.match(polled.error, /另一个区域/);
  assert.equal(ff.calls.length, 1, "区域不符不发轮询请求");
});

test("登录：authorize 的 callback 形状（success metadata）", async () => {
  resetWorkbuddyLoginsForTest();
  let tokenCalls = 0;
  const ff = fakeFetch(async (url) => {
    if (url.includes("/auth/state")) return jsonResponse({ code: 0, data: { state: "s", authUrl: "https://x" } });
    if (url.includes("/auth/token")) {
      tokenCalls += 1;
      return tokenCalls === 1
        ? jsonResponse({ code: 11217 })
        : jsonResponse({ code: 0, data: { accessToken: CN_TOKEN, refreshToken: "r", expiresIn: 3600, domain: "copilot.tencent.com" } });
    }
    if (url.includes("/v2/plugin/account")) return jsonResponse({ code: 0, data: { uid: "u-cn" } });
    throw new Error(`unexpected url: ${url}`);
  });
  const hooks = hooksOf(ff);
  const method = hooks.auth.methods[0];
  assert.equal(method.type, "oauth");
  assert.equal(method.keyless, true);
  const started = await method.authorize();
  assert.equal(started.method, "auto");
  assert.equal(started.opened, false);
  // 直接调 callback 会走 3s 轮询间隔；这里用足够长的 deadline + 一次 pending 验证它能推进。
  const originalTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => {
    fn();
    return 0;
  };
  try {
    const result = await started.callback();
    assert.equal(result.type, "success");
    assert.equal(result.access, CN_TOKEN);
    assert.equal(result.metadata.region, "cn");
    assert.equal(result.metadata.source, "workbuddy-qr-login");
  } finally {
    globalThis.setTimeout = originalTimeout;
  }
});

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

test("provider.models：空清单，不回传凭据 raw", async () => {
  const hooks = hooksOf(fakeFetch(async () => new Response("{}")));
  const out = await hooks.provider.models({}, {});
  assert.deepEqual(out, { models: [] });
});
