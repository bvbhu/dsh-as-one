/**
 * 渠道页账号行「删除」按钮的静态哨兵（2027-01-01 用户需求「建议在面板上添加删除按钮」）。
 *
 * 为什么只能静态钉：panel-ui 没有前端渲染测试基建（无 jsdom / React 测试环境），
 * 仓库既有做法就是静态读源码（见 test/settings-layout-classes.test.ts 的说明）。
 * 判定逻辑本身（真删凭据、清派生状态）在 panel/channels-account-remove.test.ts
 * 里有**真实单测**；这里只钉「接线没漏」：
 *   ① 账号行组件有「删除」按钮 + 二次确认文案（不可恢复提示）；
 *   ② ChannelPage / SenseNovaPage 都把 onRemove 接到 `removeChannelAccount`；
 *   ③ 前端 API 有 `removeChannelAccount` 方法；
 *   ④ 后端方法在面板方法集合 / dispatch / 路由白名单里都登记了
 *      （漏一处 = 页面点了没反应或路由 404）。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const accountRowsTs = readFileSync(
  join(here, "..", "panel-ui", "components", "AccountRows.tsx"),
  "utf8",
);
const channelPageTs = readFileSync(
  join(here, "..", "panel-ui", "pages", "models", "ChannelPage.tsx"),
  "utf8",
);
const senseNovaPageTs = readFileSync(
  join(here, "..", "panel-ui", "pages", "models", "SenseNovaPage.tsx"),
  "utf8",
);
const apiTs = readFileSync(join(here, "..", "panel-ui", "api.ts"), "utf8");
const panelTypesTs = readFileSync(join(here, "..", "panel", "types.ts"), "utf8");
const panelPanelTs = readFileSync(join(here, "..", "panel", "panel.ts"), "utf8");
const panelRoutesTs = readFileSync(join(here, "..", "src", "panel-routes.ts"), "utf8");
const channelsMethodsTs = readFileSync(join(here, "..", "panel", "channels-methods.ts"), "utf8");
const css = readFileSync(join(here, "..", "panel-ui", "styles.css"), "utf8");

describe("渠道页账号行删除按钮（2027-01-01）", () => {
  it("账号行组件：可插 onRemove + 「删除」按钮 + 二次确认（不可恢复提示）", () => {
    expect(accountRowsTs).toContain("onRemove?: () => Promise<void> | void;");
    // ⚠️ 2027-01-01：按钮同时挂宿主通用 `btn` 类 —— 只挂自有类的按钮在桌面端
    // 被宿主渲染成浏览器默认外观（用户报「删除按钮没样式」）。哨兵要盯住这点。
    expect(accountRowsTs).toContain('className="btn btn-sm acct-remove-btn"');
    expect(accountRowsTs).toContain('className="btn btn-sm acct-rename-btn"');
    expect(accountRowsTs).toContain("window.confirm(");
    // 确认文案必须说清后果：凭据被移除、需重新登录、不可恢复。
    expect(accountRowsTs).toContain("凭据会被移除，需要重新登录，不可恢复。");
  });

  it("样式：`.acct-remove-btn` 用危险色（与「改名」同款小号按钮）", () => {
    expect(css).toContain(".acct-remove-btn");
    const block = css.slice(css.indexOf(".acct-remove-btn"));
    // 危险色写死（不走 var()/color-mix()）：桌面端 Chromium 对未定义变量的整条声明
    // 会整条丢弃，退化成浏览器默认按钮 —— 这是 2027-01-01 实际踩到的坑。
    expect(block.slice(0, 600)).toContain("#3a1f1e");
    expect(block.slice(0, 600)).toContain("#f0a09a");
    // 宿主通用按钮的重置（appearance/font）必须留着，否则桌面端又变默认外观。
    expect(block.slice(0, 600)).toContain("appearance: none");
    expect(block.slice(0, 600)).toContain("font: inherit");
  });

  it("ChannelPage：账号行接 onRemove → rendererApi.removeChannelAccount(provider, username)", () => {
    expect(channelPageTs).toContain("rendererApi.removeChannelAccount(provider, username)");
    expect(channelPageTs).toContain("onRemove: () => removeAccount(row.id)");
  });

  it("SenseNovaPage：同样接通用删除口（后端会重灌 sensenova 池）", () => {
    expect(senseNovaPageTs).toContain('rendererApi.removeChannelAccount("sensenova", username)');
    expect(senseNovaPageTs).toContain("onRemove: () => removeAccount(row.id)");
  });

  it("前端 API：removeChannelAccount(provider, username)", () => {
    expect(apiTs).toContain('call<ApiResult>("removeChannelAccount", provider, username)');
  });

  it("后端：面板方法集合 + dispatch + 路由白名单都登记了 removeChannelAccount", () => {
    expect(panelTypesTs).toContain("removeChannelAccount(provider: string, username: string): Promise<ApiResult>;");
    expect(panelPanelTs).toContain('case "removeChannelAccount":');
    expect(panelRoutesTs).toContain('"removeChannelAccount",');
    // 旧对象式 body 的参数映射（对象式 body 走这条）。
    expect(panelRoutesTs).toContain(
      "removeChannelAccount: (b) => [String(b.provider ?? \"\"), String(b.username ?? \"\")]",
    );
    // 实现落在渠道方法域（真删凭据 + 清派生状态）。
    expect(channelsMethodsTs).toContain("async removeChannelAccount(provider: string, username: string)");
  });
});
