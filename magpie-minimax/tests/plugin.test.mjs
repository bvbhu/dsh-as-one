/**
 * magpie-minimax 插件测试 —— 全部假 fetch，零真实网络。
 *
 * 覆盖要求：
 * 1. config 正确写入 provider id / npm
 * 2. loader 返回正确的 baseURL 和 headers
 * 3. usage 返回窗口含 resetsAt
 * 4. 登录方法存在且形状正确
 */

import test from "node:test";
import assert from "node:assert/strict";

import plugin from "../index.mjs";

/** 造一个假的 Response（够用即可）。 */
function fakeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body ?? {})),
  };
}

/** 带齐签名接口所需字段的账号快照（raw 展开在最顶层）。 */
function snapshot(overrides = {}) {
  return {
    type: "oauth",
    access: "mmoat_test_token",
    username: "u1",
    region: "cn",
    kind: "oauth",
    uuid: "uuid-1234",
    device_id: "12345678",
    user_id: "123456789",
    ...overrides,
  };
}

/** 额度路径两发请求：credit（membership）+ credit/details。 */
const CREDIT_BODY = {
  data: {
    plan_name: "test",
    op_credit_summary: {
      total_remaining_amount: "42.5",
      free_remaining_amount: "2.5",
      purchased_remaining_amount: "40",
    },
    op_group_id: "group-xyz",
  },
};
const GRANTS_BODY = {
  data: {
    details: [
      {
        granted_amount: "40",
        remaining_amount: "42.5",
        granted_at_ms: 1_700_000_000_000,
        expire_at_ms: 1_800_000_000_000,
      },
    ],
  },
};

test("入口导出符合 magpie 规范：default { id, server }，无顶层具名 server", async (t) => {
  const mod = await import("../index.mjs");
  assert.equal(plugin.id, "minimax");
  assert.equal(typeof plugin.server, "function");
  assert.equal(mod.default, plugin);
  assert.equal(mod.server, undefined, "顶层具名 server 必须不存在（否则 resolveHooks 会跳过）");

  await t.test("default.server(input, options) 返回标准 hooks", () => {
    const hooks = plugin.server({}, { fetch: () => {} });
    assert.ok(hooks.config && typeof hooks.config === "function");
    assert.ok(hooks.auth && typeof hooks.auth === "object");
    assert.ok(hooks.provider && typeof hooks.provider === "function" || hooks.provider);
    assert.equal(typeof hooks.provider.models, "function");
    assert.equal(typeof hooks["chat.headers"], "function");
  });
});

test("config 正确写入 provider id / npm", () => {
  const hooks = plugin.server({}, { fetch: () => {} });
  const cfg = {};
  hooks.config(cfg);
  assert.equal(cfg.provider.minimax.name, "MiniMax");
  assert.equal(cfg.provider.minimax.npm, "@ai-sdk/anthropic");
  assert.equal(cfg.provider.minimax.api, "https://agent.minimaxi.com");
  // 不覆盖其它 provider
  cfg.provider.other = { name: "Other" };
  hooks.config(cfg);
  assert.equal(cfg.provider.other.name, "Other");
});

test("loader 返回正确的 baseURL 和 headers", async () => {
  const captured = [];
  const fakeFetch = async (url, init) => {
    captured.push({ url, init });
    return fakeResponse(200, { ok: true });
  };
  const hooks = plugin.server({}, { fetch: fakeFetch });
  const loaderResult = await hooks.auth.loader(async () => snapshot());

  assert.equal(loaderResult.baseURL, "https://agent.minimaxi.com");
  assert.equal(typeof loaderResult.fetch, "function");

  // headers 必须是 Anthropic Messages 形态：Bearer + anthropic-version，无签名头。
  assert.equal(loaderResult.headers.Authorization, "Bearer mmoat_test_token");
  assert.equal(loaderResult.headers["anthropic-version"], "2023-06-01");
  assert.ok(!("x-signature" in loaderResult.headers));
  assert.ok(!("yy" in loaderResult.headers));

  // 调 loader 返回的 fetch：URL 必须改写到 Anthropic 端点，头带当前 token。
  await loaderResult.fetch("ignored", { body: "{}" });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "https://agent.minimaxi.com/mavis/api/v1/llm/v1/messages");
  assert.equal(captured[0].init.method, "POST");
  const sentHeaders = captured[0].init.headers;
  assert.equal(sentHeaders.Authorization, "Bearer mmoat_test_token");
  assert.equal(sentHeaders["anthropic-version"], "2023-06-01");
});

test("loader 按 region=global 切换 baseURL", async () => {
  const hooks = plugin.server({}, { fetch: async () => fakeResponse(200, {}) });
  const result = await hooks.auth.loader(async () => snapshot({ region: "global" }));
  assert.equal(result.baseURL, "https://agent.minimax.io");
});

test("loader 无 access token 时抛错", async () => {
  const hooks = plugin.server({}, { fetch: async () => fakeResponse(200, {}) });
  await assert.rejects(
    () => hooks.auth.loader(async () => ({ region: "cn", username: "u1" })),
    /没有 access token/,
  );
});

test("usage 返回窗口含 resetsAt", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/credit/details")) return fakeResponse(200, GRANTS_BODY);
    if (url.includes("/get_membership_info")) return fakeResponse(200, CREDIT_BODY);
    return fakeResponse(200, {});
  };
  const hooks = plugin.server({}, { fetch: fakeFetch });
  const result = await hooks.auth.usage(async () => snapshot());

  assert.equal(result.signIn, "kept");
  assert.equal(result.windows.length, 1);
  const window = result.windows[0];
  assert.equal(window.name, "额度");
  assert.equal(window.used, null);
  assert.equal(window.amount, 42.5);
  // 源码口径：`limit: result.limit ?? undefined` —— probe 的 null limit 塌缩为 undefined。
  assert.equal(window.limit, undefined);
  assert.equal(window.resetsAt, 1_800_000_000, "expires_at 毫秒应归一化为 epoch 秒");
  assert.equal(result.opGroupId, "group-xyz");
  assert.equal(calls.length, 2, "credit + credit/details 各一发");

  // 签名头必须存在（额度路径走签名接口，与聊天端点不同）。
  const creditInit = calls.find((c) => c.url.includes("/get_membership_info")).init;
  assert.ok(creditInit.headers["x-signature"], "签名头 x-signature 必须存在");
  assert.ok(creditInit.headers.yy, "签名头 yy 必须存在");
  assert.equal(creditInit.headers.Authorization, "Bearer mmoat_test_token", "oauth 凭据走 bearer");
});

test("usage 在发放明细失败时降级：resetsAt 缺省但不崩", async () => {
  const fakeFetch = async (url) => {
    if (url.includes("/credit/details")) return fakeResponse(500, "boom");
    if (url.includes("/get_membership_info")) return fakeResponse(200, CREDIT_BODY);
    return fakeResponse(200, {});
  };
  const hooks = plugin.server({}, { fetch: fakeFetch });
  const result = await hooks.auth.usage(async () => snapshot());
  assert.equal(result.windows[0].amount, 42.5);
  assert.equal(result.windows[0].resetsAt, undefined, "无发放明细时不虚报到期时间");
});

test("登录方法存在且形状正确", async () => {
  const hooks = plugin.server({}, { fetch: async () => fakeResponse(200, {}) });
  assert.ok(Array.isArray(hooks.auth.methods));
  assert.equal(hooks.auth.methods.length, 1);
  const method = hooks.auth.methods[0];
  assert.equal(method.type, "oauth");
  assert.equal(method.label, "设备码登录 / 重新授权");
  assert.equal(method.keyless, true);
  assert.equal(typeof method.authorize, "function");

  // authorize 用假 fetch 申请设备码：返回面板要的 url + instructions + method:auto。
  const deviceBody = {
    device_code: "dc-1",
    user_code: "UC-1234",
    verification_uri_complete: "https://account.minimax.cn/oauth-authorize?user_code=UC-1234",
    expires_in: 300,
    interval: 1,
  };
  const fakeFetch = async (url, init) => {
    if (url.endsWith("/oauth2/device/code")) {
      assert.equal(init.method, "POST");
      return fakeResponse(200, deviceBody);
    }
    return fakeResponse(200, {});
  };
  const hooks2 = plugin.server({}, { fetch: fakeFetch });
  const auth = await hooks2.auth.methods[0].authorize({}, {});
  assert.equal(auth.url, deviceBody.verification_uri_complete);
  assert.equal(auth.method, "auto");
  assert.equal(auth.opened, false);
  assert.match(auth.instructions, /UC-1234/);
  assert.equal(typeof auth.callback, "function", "callback 供宿主后台轮询 token");
});

test("checkin 已签 → done，未签 → 领取（假 fetch，零网络）", async () => {
  const panelDone = {
    data: {
      scene: 1,
      days: [{ day_no: 1, points: 10, status: 3, is_today: true }],
    },
  };
  const hooksDone = plugin.server({}, { fetch: async () => fakeResponse(200, panelDone) });
  const done = await hooksDone.auth.checkin(async () => snapshot());
  assert.equal(done.outcome, "done");
  assert.equal(done.credit, 10);
  assert.equal(done.message, "今日已签到");

  let claimCalled = false;
  const panelPending = {
    data: {
      scene: 1,
      days: [{ day_no: 1, points: 10, status: 2, is_today: true }],
    },
  };
  const hooksClaim = plugin.server(
    {},
    {
      fetch: async (url) => {
        if (url.includes("/signin/claim")) {
          claimCalled = true;
          return fakeResponse(200, { data: { claim_result: 1, points: 10 } });
        }
        return fakeResponse(200, panelPending);
      },
    },
  );
  const claimed = await hooksClaim.auth.checkin(async () => snapshot());
  assert.equal(claimCalled, true);
  assert.equal(claimed.outcome, "claimed");
  assert.equal(claimed.credit, 10);
});

test("provider.models 返回空清单（不返回 extra）", async () => {
  const hooks = plugin.server({}, { fetch: () => {} });
  assert.equal(hooks.provider.id, "minimax");
  const result = await hooks.provider.models({}, {});
  assert.deepEqual(result, { models: [] });
  assert.ok(!("extra" in result));
});

test("chat.headers 返回对象（桥异常会吞掉）", async () => {
  const hooks = plugin.server({}, { fetch: () => {} });
  assert.deepEqual(hooks["chat.headers"]({ sessionID: "s1" }), {});
});
