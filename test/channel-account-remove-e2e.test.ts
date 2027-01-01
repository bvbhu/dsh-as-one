/**
 * 删除渠道账号 removeChannelAccount 的**端到端**接线（2027-01-01 用户需求
 * 「建议在面板上添加删除按钮」）。
 *
 * 单元测试（panel/channels-account-remove.test.ts）验的是「方法体做了���么」；
 * 这里验的是**整条链真的通**：
 *   面板 HTTP 路由（buildPanelRoutes）→ 共享分派器（dispatchPanel）→ 渠道方法域
 *   → 真实 vault / db / health / scheduler（真运行时，tmp 目录建库）。
 *
 * 重点断言：
 * - 路由面真的有 `/as-one/api/removeChannelAccount`（漏登记 = 点删除 404）；
 * - 走 dispatchPanel 真的把凭据行删了；
 * - 该账号的端点冷却被清（端点 id 形如 `workbuddy/m@workbuddy/1118`）；
 * - `account.enabled` 覆盖行（setting 表）被删；
 * - 账号不存在 → ok:false（不是假装删成功）。
 *
 * 纪律：tmp 目录建库 + dummy secret，零网络；不碰用户真实库。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupAsOne } from "../src/setup.js";
import type { AsOneRuntime } from "../src/setup.js";
import { buildPanelRoutes, createPanelMethods } from "../src/panel-routes.js";
import { dispatchPanel } from "@as-one/panel/src/index.js";
import type { ApiResult } from "@as-one/panel/src/types.js";

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "as-one-remove-"));
}

/**
 * 环境隔离：面板路由会遍历调用所有面板方法（saveBotBindings 会写绑定表文件）。
 * 真源是 ~/.as-one/bot-bindings.json —— 不隔离就会清空用户真实绑定。
 */
const REAL_AS_ONE_HOME = process.env.AS_ONE_HOME;
const REAL_AS_ONE_BINDINGS = process.env.AS_ONE_BOT_BINDINGS;

beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "as-one-home-"));
  process.env.AS_ONE_HOME = home;
  process.env.AS_ONE_BOT_BINDINGS = join(home, "bot-bindings.json");
});

afterAll(() => {
  if (REAL_AS_ONE_HOME === undefined) delete process.env.AS_ONE_HOME;
  else process.env.AS_ONE_HOME = REAL_AS_ONE_HOME;
  if (REAL_AS_ONE_BINDINGS === undefined) delete process.env.AS_ONE_BOT_BINDINGS;
  else process.env.AS_ONE_BOT_BINDINGS = REAL_AS_ONE_BINDINGS;
});

async function makeRuntime(): Promise<AsOneRuntime> {
  const dir = makeTmpDir();
  return setupAsOne({ dbPath: join(dir, "as-one.db"), env: {} });
}

/**
 * 种一个 provider 行 —— credential 表对 provider(id) 有外键,
 * 没有 provider 行就写不进凭据(测试库里 provider 表是空的)。
 */
async function seedProvider(rt: AsOneRuntime, id: string): Promise<void> {
  rt.db.provider.insert({
    id,
    base_url: "http://127.0.0.1:9",
    protocol: "openai",
    env_prefix: null,
  });
}

describe("removeChannelAccount 端到端（路由 → 分派 → 真运行时）", () => {
  it("路由面有 /as-one/api/removeChannelAccount", async () => {
    const rt = await makeRuntime();
    const routes = buildPanelRoutes(rt, { gatewayPort: 4000 });
    const paths = routes.map((r) => r.path);
    expect(paths).toContain("/as-one/api/removeChannelAccount");
    rt.dispose();
  });

  it("走 dispatchPanel：凭据真删、端点冷却被清、account.enabled 覆盖行被删", async () => {
    const rt = await makeRuntime();
    await seedProvider(rt, "workbuddy");
    await rt.vault.put({
      provider: "workbuddy",
      username: "1118",
      secret: "dummy-secret",
      raw: { region: "cn" },
    });
    // 停用覆盖（走真实写口，落到 setting 表逐键行）。
    rt.setAccountEnabled("workbuddy/1118", false);
    expect(rt.db.setting.get("account.enabled.workbuddy/1118")?.v).toBe("0");
    // 给这个账号的端点造一条冷却记录（端点 id = `provider/model@provider/username`）。
    const endpointId = "workbuddy/hy4.1-flash@workbuddy/1118";
    rt.health.note(endpointId, { ok: false, kind: "upstream", error: "boom" });
    expect(rt.health.get(endpointId).cooldownUntil).toBeGreaterThan(0);

    const panel = createPanelMethods(rt, { gatewayPort: 4000 });
    const r = (await dispatchPanel(panel, "removeChannelAccount", [
      "workbuddy",
      "1118",
    ])) as ApiResult;

    expect(r.ok).toBe(true);
    expect(r.removed).toBe(true);
    expect(r.count).toBe(0);
    // 凭据真没了。
    expect(await rt.vault.get("workbuddy", "1118")).toBeNull();
    // 端点冷却被清（该账号所有模型的端点都不再有冷却）。
    expect(rt.health.get(endpointId).cooldownUntil).toBe(0);
    // 持久化的冷却行也删了（health.clearWhere → storeRemove；否则重启后冷却复活）。
    const cooldownRows = rt.db.raw
      .prepare("SELECT endpoint_id FROM endpoint_cooldown WHERE endpoint_id = ?")
      .all(endpointId) as Array<{ endpoint_id: string }>;
    expect(cooldownRows).toEqual([]);
    // account.enabled 覆盖行被删。
    expect(rt.db.setting.get("account.enabled.workbuddy/1118")).toBeUndefined();

    rt.dispose();
  });

  it("账号不存在 → ok:false（如实说没删，不动别的账号）", async () => {
    const rt = await makeRuntime();
    await seedProvider(rt, "workbuddy");
    await rt.vault.put({
      provider: "workbuddy",
      username: "2222",
      secret: "dummy-secret",
    });
    const panel = createPanelMethods(rt, { gatewayPort: 4000 });

    const r = (await dispatchPanel(panel, "removeChannelAccount", [
      "workbuddy",
      "no-such",
    ])) as ApiResult;

    expect(r.ok).toBe(false);
    expect(String(r.message)).toContain("不存在");
    // 别的账号不受影响。
    expect((await rt.vault.list("workbuddy")).map((c) => c.username)).toEqual(["2222"]);

    rt.dispose();
  });
});
