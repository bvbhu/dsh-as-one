import test from "node:test";
import assert from "node:assert/strict";
import plugin, { server } from "../index.mjs";
import { build_astudio_model_headers, MODEL_GATEWAY_BASE } from "../src/auth.mjs";

const billingAuth = {
  type: "api",
  key: "model-secret",
  username: "tester",
  ssoSessionId: "sso-1",
  accountId: "account-1",
  cookie_token: "cookie-1",
};

function response(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("entry exports the requested provider id and server", () => {
  assert.equal(plugin.id, "astudio");
  assert.equal(typeof plugin.server, "function");
  assert.equal(server, plugin.server);
});

test("config declares the OpenAI Responses SDK and preserves an explicit config", () => {
  const hooks = server();
  const cfg = {};
  hooks.config(cfg);
  assert.equal(cfg.provider.astudio.npm, "@ai-sdk/openai");
  assert.equal(cfg.provider.astudio.api, MODEL_GATEWAY_BASE);
  assert.equal(cfg.provider.astudio.name, "AStudio");

  const custom = { provider: { astudio: { npm: "@ai-sdk/openai", api: "https://custom.invalid/v1" } } };
  hooks.config(custom);
  assert.equal(custom.provider.astudio.api, "https://custom.invalid/v1");
});

test("loader uses Responses base URL and injects AStudio identity headers", async () => {
  let seen;
  const hooks = server({}, {
    fetch: async (input, init) => {
      seen = { input: String(input), init };
      return response({ ok: true });
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ key: "model-secret" }));
  assert.equal(loaded.baseURL, MODEL_GATEWAY_BASE);
  assert.equal(loaded.apiKey, "model-secret");
  assert.equal(loaded.headers.clientType, "21");
  assert.equal(loaded.headers.studioVersion, "3.7.3");
  assert.equal(loaded.headers["X-Client-Type"], "8");
  assert.match(loaded.headers["User-Agent"], /AStudio\/3\.7\.3/);

  await loaded.fetch("https://example.invalid/responses", {
    method: "POST",
    headers: { Authorization: "Bearer model-secret", Accept: "text/event-stream" },
    body: "{}",
  });
  assert.equal(seen.input, "https://example.invalid/responses");
  assert.equal(seen.init.headers.get("clientType"), "21");
  assert.equal(seen.init.headers.get("authorization"), "Bearer model-secret");
  assert.equal(seen.init.headers.get("accept"), "text/event-stream");

  const allModelHeaders = build_astudio_model_headers("model-secret", true);
  assert.equal(allModelHeaders.Authorization, "Bearer model-secret");
  assert.equal(allModelHeaders.Accept, "text/event-stream");
});

test("usage probes balance and membership with fake fetch and emits balance window", async () => {
  const calls = [];
  const hooks = server({}, {
    fetch: async (input, init) => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith("/points/balance")) {
        return response({ data: {
          activityBalance: 120,
          activityNextExpireTime: "2030-01-02T03:04:05",
          memberBalance: 80,
          memberNextExpireTime: "2030-01-05T03:04:05",
          buyBalance: 0,
          sparkTotalBalance: 999,
        } });
      }
      if (String(input).endsWith("/membership/me")) return response({ data: { planName: "Pro", active: true } });
      throw new Error(`unexpected URL: ${input}`);
    },
  });
  const usage = await hooks.auth.usage(async () => billingAuth);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ init }) => init.method === "GET"));
  assert.ok(calls.every(({ init }) => init.headers.Cookie.includes("ssoSessionId=sso-1")));
  assert.ok(calls.every(({ init }) => init.headers.Cookie.includes("account_id=account-1")));
  assert.ok(calls.every(({ init }) => init.headers.Cookie.includes("token=cookie-1")));
  assert.equal(usage.signIn, "kept");
  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].name, "额度");
  assert.equal(usage.windows[0].amount, 200);
  assert.equal(usage.windows[0].used, null);
  assert.equal(typeof usage.windows[0].resetsAt, "number");
});

test("checkin recognizes existing daily grant without writes", async () => {
  const calls = [];
  const hooks = server({}, {
    fetch: async (input, init) => {
      calls.push({ url: String(input), init });
      return response({ data: { items: [{
        operation: "GRANT",
        reason: "每日登录赠送",
        createTime: new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) + "T00:10:00",
      }] } });
    },
  });
  const result = await hooks.auth.checkin(async () => billingAuth);
  assert.equal(result.outcome, "done");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/points/details?direction=CREDIT"));
});

test("checkin claims pending daily reward using fake fetch", async () => {
  const calls = [];
  const hooks = server({}, {
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/points/details?direction=CREDIT")) return response({ data: { items: [] } });
      if (url.endsWith("/client-popups/pending")) return response({ data: [{
        popupId: 42,
        instanceKey: "daily-instance",
        componentType: "DAILY_REWARD_DIALOG",
      }] });
      if (url.endsWith("/client-popups/complete")) return response({ code: 0, message: "领取成功" });
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  const result = await hooks.auth.checkin(async () => ({
    ...billingAuth,
    metadata: { session: { ssoSessionId: "sso-1", accountId: "account-1", token: "cookie-1" } },
  }));
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 100);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[2].init.body), { popupId: 42, instanceKey: "daily-instance" });
});

test("usage/checkin return safe status when billing cookies are absent", async () => {
  const hooks = server({}, { fetch: async () => { throw new Error("unexpected network request"); } });
  const usage = await hooks.auth.usage(async () => ({ key: "model-secret" }));
  const checkin = await hooks.auth.checkin(async () => ({ key: "model-secret" }));
  assert.equal(usage.windows.length, 0);
  assert.match(usage.error, /没有完整网页会话/);
  assert.equal(checkin.outcome, "ineligible");
});
