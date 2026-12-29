import test from "node:test";
import assert from "node:assert/strict";

import plugin, { SENSENOVA_RESET_AT_HEADER } from "../index.mjs";

const TEST_BASE = "https://token.sensenova.cn/v1";
const KEY = "sk-test-sensenova-key";

/** 假 fetch：记录请求，可编程响应；不发真实网络。 */
function makeRecorder(respond) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return respond ? respond(new Request(url, init)) : new Response("{}", { status: 200 });
  };
  fetch.calls = calls;
  return fetch;
}

function jwt(expOffsetSec) {
  const exp = Math.floor(Date.now() / 1000) + expOffsetSec;
  return `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
}

function hooks(options = {}) {
  return plugin.server({}, options);
}

test("默认导出 id = sensenova，server 是函数", () => {
  assert.equal(plugin.id, "sensenova");
  assert.equal(typeof plugin.server, "function");
});

test("config 声明 provider（npm/api/name 供桥推导方言）", () => {
  const h = hooks();
  const cfg = {};
  h.config(cfg);
  assert.equal(cfg.provider.sensenova.npm, "@ai-sdk/openai-compatible");
  assert.equal(cfg.provider.sensenova.api, TEST_BASE);
  assert.equal(cfg.provider.sensenova.name, "SenseNova");
});

test("auth.loader 改写 URL + Bearer，content-type 不重复", async () => {
  const fetch = makeRecorder();
  const h = hooks({ fetch });
  const loaded = await h.auth.loader(async () => ({ type: "api", key: KEY }));
  assert.equal(loaded.baseURL, TEST_BASE);
  assert.equal(typeof loaded.fetch, "function");
  await loaded.fetch(`${TEST_BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [] }),
  });
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, `${TEST_BASE}/chat/completions`);
  const headers = new Headers(fetch.calls[0].init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal([...headers.keys()].filter((k) => k.toLowerCase() === "content-type").length, 1);
});

test("凭据缺失时 loader fail-fast", async () => {
  const h = hooks({ fetch: makeRecorder() });
  await assert.rejects(h.auth.loader(async () => ({ type: "api", key: "" })));
});

test("provider.models 回空清单（无目录能力，不编假模型）", async () => {
  const h = hooks();
  assert.deepEqual(await h.provider.models({}, { auth: { key: KEY } }), { models: [] });
});

test("usage：5h/7d 取较小窗口 + 它自己的 resetsAt", async () => {
  const W5 = { limit: "120000", used: "88499", remaining: "31501", reset_at: "1797335140" };
  const W7 = { limit: "1200000", used: "88499", remaining: "1111501", reset_at: "1797907540" };
  const fetch = makeRecorder(() =>
    new Response(
      JSON.stringify({
        plan: { name: "Free Plan" },
        pools: [{ name: "通用积分池", pool_type: "default", grant_balance: "0", window_5h: W5, window_7d: W7 }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  const h = hooks({ fetch });
  const res = await h.auth.usage(async () => ({
    type: "api", key: KEY, username: "buhhuv", console_jwt: jwt(3600),
  }));
  assert.equal(res.windows.length, 1);
  assert.equal(res.windows[0].amount, 31501);
  assert.equal(res.windows[0].limit, 120000);
  assert.equal(res.windows[0].resetsAt, 1797335140);
  assert.equal(res.signIn, "kept");
  assert.equal(res.renewed, undefined);
  assert.equal(fetch.calls.length, 1);
});

test("usage：JWT 过期 → refresh_token 续期成功 → signIn renewed + 新令牌（供宿主落库）", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const fetch = makeRecorder((req) => {
    if (req.url.includes("/oauth2/token")) {
      return new Response(
        JSON.stringify({ access_token: `jwt-new-${nowSec + 3600}`, refresh_token: "rt-rotated-new" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ pools: [{ pool_type: "default", window_5h: { limit: "120000", used: "88499", remaining: "31501", reset_at: "1797335140" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  // 解冻（options.sensenovaLoginFrozen = false）
  const h = hooks({ fetch, sensenovaLoginFrozen: false });
  const res = await h.auth.usage(async () => ({
    type: "api", key: KEY, username: "buhhuv", console_jwt: jwt(-10), console_refresh_token: "rt-old",
  }));
  assert.equal(res.signIn, "renewed");
  assert.equal(res.renewed.consoleJwt, `jwt-new-${nowSec + 3600}`);
  assert.equal(res.renewed.consoleRefreshToken, "rt-rotated-new");
  assert.equal(res.windows[0].amount, 31501);
  assert.equal(fetch.calls.length, 2); // token 续期 + pool-usage
});

test("usage：未保存密码 → 提示补存密码，零上游请求（解冻态）", async () => {
  const fetch = makeRecorder();
  const h = hooks({ fetch, sensenovaLoginFrozen: false });
  const res = await h.auth.usage(async () => ({
    type: "api", key: KEY, username: "buhhuv", console_jwt: jwt(-10),
  }));
  assert.match(res.error, /未保存密码/);
  assert.match(res.error, /补存密码/);
  assert.equal(fetch.calls.length, 0);
});

test("frozen：已存密码也不发登录；有 refresh_token 也不续期，零上游请求", async () => {
  const fetch = makeRecorder();
  const h = hooks({ fetch, sensenovaLoginFrozen: true });
  const res = await h.auth.usage(async () => ({
    type: "api", key: KEY, username: "buhhuv", console_jwt: jwt(-10),
    console_refresh_token: "rt-old", refresh: "s3cret",
  }));
  assert.match(res.error, /登录已冻结/);
  assert.match(res.error, /风控/);
  assert.equal(fetch.calls.length, 0);
});

test("frozen：JWT 仍有效 → 照常直读 pool-usage（冻结只拦登录尝试）", async () => {
  const fetch = makeRecorder(() =>
    new Response(
      JSON.stringify({ pools: [{ pool_type: "default", window_5h: { limit: "120000", used: "0", remaining: "120000", reset_at: "1797335140" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  const h = hooks({ fetch, sensenovaLoginFrozen: true });
  const res = await h.auth.usage(async () => ({
    type: "api", key: KEY, username: "buhhuv", console_jwt: jwt(3600),
  }));
  assert.equal(res.error, undefined);
  assert.equal(res.windows[0].amount, 120000);
  assert.equal(fetch.calls.length, 1);
});

test("usage：登录被拒 → 风控文案 + 5 分钟退避期内不再重试", async () => {
  const fetch = makeRecorder((req) => {
    if (req.url.includes("/nova/login")) {
      return new Response(JSON.stringify({ message: "risk control" }), { status: 401 });
    }
    return new Response("{}", { status: 200 });
  });
  const h = hooks({ fetch, sensenovaLoginFrozen: false });
  const snapshot = async () => ({
    type: "api", key: KEY, username: "buhhuv-login-reject", console_jwt: jwt(-10), refresh: "s3cret",
  });
  const r1 = await h.auth.usage(snapshot);
  assert.match(r1.error, /上游拒绝登录/);
  assert.match(r1.error, /风控/);
  assert.doesNotMatch(r1.error, /未保存密码/);
  const after1 = fetch.calls.length;
  const r2 = await h.auth.usage(snapshot);
  assert.match(r2.error, /上次登录刚被拒/);
  assert.equal(fetch.calls.length, after1);
});

test("429 窗口型：同号退避重试，第 3 次成功；body/头逐次一致", async (t) => {
  // 退避 5s+10s 用零延迟 setTimeout 顶替，把「等待 15s」压成即时，无需 mock timers。
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => realSetTimeout(fn, 0);
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  let calls = 0;
  const fetch = makeRecorder(() => {
    calls += 1;
    if (calls >= 3) return new Response(JSON.stringify({ choices: [] }), { status: 200 });
    return new Response(JSON.stringify({ error: { message: "rpm exhausted", code: "8" } }), { status: 429 });
  });
  const h = hooks({ fetch });
  const loaded = await h.auth.loader(async () => ({ type: "api", key: KEY }));
  const body = JSON.stringify({ model: "m", messages: [] });
  const res = await loaded.fetch(`${TEST_BASE}/chat/completions`, { method: "POST", body });
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  for (const c of fetch.calls) {
    assert.equal(new Headers(c.init.headers).get("authorization"), `Bearer ${KEY}`);
    assert.equal(c.init.body, body);
  }
});

test("429 总预算耗尽（signal abort）：交回最近一次真实 429 原文，不漏裸 AbortError", async () => {
  const realBody = JSON.stringify({ error: { message: "rpm exhausted", code: "8" } });
  const fetch = makeRecorder(() => new Response(realBody, { status: 429 }));
  const h = hooks({ fetch });
  const loaded = await h.auth.loader(async () => ({ type: "api", key: KEY }));
  const ac = new AbortController();
  const promise = loaded.fetch(`${TEST_BASE}/chat/completions`, { method: "POST", body: "{}", signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(fetch.calls.length >= 1);
  ac.abort();
  const res = await promise;
  assert.equal(res.status, 429);
  assert.equal(await res.text(), realBody);
});

test("额度耗尽 429 / 401 不重试；额度耗尽附宿主 resetAtOf 的时刻，body 逐字不变", async () => {
  const realBody = JSON.stringify({ error: { message: "token plan entitlement exhausted", type: "quota_exceeded_error", code: "8" } });
  const resetAt = Math.floor(Date.now() / 1000) + 600;
  let seen = [];
  const fetch = makeRecorder(() => new Response(realBody, { status: 429 }));
  const h = hooks({
    fetch,
    resetAtOf: (provider, username) => {
      seen = [provider, username];
      return resetAt;
    },
  });
  const loaded = await h.auth.loader(async () => ({ type: "api", key: KEY, username: "buhhuv" }));
  const res = await loaded.fetch(`${TEST_BASE}/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(res.status, 429);
  assert.equal(await res.text(), realBody);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(seen, ["sensenova", "buhhuv"]);
  assert.equal(res.headers.get(SENSENOVA_RESET_AT_HEADER), String(resetAt));

  // 401 不重试、不附时刻
  const fetch2 = makeRecorder(() => new Response("bad", { status: 401 }));
  const h2 = hooks({ fetch: fetch2 });
  const loaded2 = await h2.auth.loader(async () => ({ type: "api", key: KEY, username: "x" }));
  const res2 = await loaded2.fetch(`${TEST_BASE}/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(res2.status, 401);
  assert.equal(fetch2.calls.length, 1);
  assert.equal(res2.headers.get(SENSENOVA_RESET_AT_HEADER), null);
});

test("繁忙限流 429 不附 x-as-one-reset-at（只有额度耗尽才附）", async () => {
  const busyBody = JSON.stringify({ error: { message: "resource pool tpm rate limit reached", code: "429" } });
  const fetch = makeRecorder(() => new Response(busyBody, { status: 429 }));
  const h = hooks({
    fetch,
    resetAtOf: () => Math.floor(Date.now() / 1000) + 600,
  });
  const loaded = await h.auth.loader(async () => ({ type: "api", key: KEY, username: "buhhuv" }));
  const ac = new AbortController();
  const promise = loaded.fetch(`${TEST_BASE}/chat/completions`, { method: "POST", body: "{}", signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  const res = await promise;
  assert.equal(res.status, 429);
  assert.equal(await res.text(), busyBody);
  assert.equal(res.headers.get(SENSENOVA_RESET_AT_HEADER), null);
});

test("resetAtOf 未注入或给过期时刻 ⇒ 不附 header", async () => {
  const body = JSON.stringify({ error: { message: "token plan entitlement exhausted", code: "8" } });
  for (const options of [
    { fetch: makeRecorder(() => new Response(body, { status: 429 })) },
    {
      fetch: makeRecorder(() => new Response(body, { status: 429 })),
      resetAtOf: () => Math.floor(Date.now() / 1000) - 10,
    },
  ]) {
    const h = hooks(options);
    const loaded = await h.auth.loader(async () => ({ type: "api", key: KEY, username: "x" }));
    const res = await loaded.fetch(`${TEST_BASE}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get(SENSENOVA_RESET_AT_HEADER), null);
  }
});
