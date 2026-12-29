# magpie-workbuddy

WorkBuddy 的**独立 magpie 插件**，从 as-one 内置 workbuddy 插件（`src/plugin-builtin-workbuddy.ts`）迁移而来。

- provider id 固定为 `workbuddy`（不变，凭据按这个 id 归属）。
- **零 `@as-one/core` 依赖**：身份头、区域、提示词改写、扫码登录、额度探针、签到全部内联到 `src/*.mjs`，小工具就地实现。
- 手写 `server` 返回标准 magpie hooks（`config` / `auth.methods` / `auth.loader` / `auth.usage` / `auth.checkin` / `provider.models`），不用通用工厂 —— workbuddy 要在出站 fetch 里做提示词改写。
- 双区：`cn` / `global`（别名 `intl`）。区域来源：`options.region` / `options.defaultRegion` → 凭据 `raw.region` → 缺省 `cn`。
- 入口：`export default { id: "workbuddy", server }`。

## 目录

```
magpie-workbuddy/
├── package.json
├── index.mjs           # export default { id, server }
├── src/
│   ├── auth.mjs        # 身份头 / region / rewriteHostIdentity
│   ├── login.mjs       # 扫码登录流程
│   ├── quota.mjs       # probe quota + 401 会话死判别 + usage 窗口
│   └── checkin.mjs     # 签到
├── tests/
│   └── plugin.test.mjs  # 假 fetch 单测
└── README.md
```

## 安装 / 使用

以 as-one 的 `plugin.providers` 配置为例（spec 指向本目录）：

```json
{
  "workbuddy": {
    "spec": "C:\\Users\\Administrator\\.as-one\\plugins\\magpie-workbuddy",
    "runtime": "node"
  }
}
```

工厂第二参 `options.fetch` 是宿主注入的代理 fetch；所有出站请求都走它。`options.region` / `options.defaultRegion` 可作为双区缺省值。

## 测试

```bash
node --test tests/
```

全部用假 fetch，不发真实网络，覆盖 config / loader / usage / 登录 / 双区 / 签到 / 提示词改写。

## 行为要点

- **11128 内容指纹**：出站前把 `system` / `assistant`（含 `developer`）里的宿主身份句整段重写成中性文本、剥掉 ACP 记账标记；`user` / `tool` 消息不改写。chat 请求恒走 `stream: true` + `stream_options.include_usage: true`。
- **额度**：走计费站（cn=www.codebuddy.cn / global=www.workbuddy.ai），不是聊天主机；余额优先读 `*Precise` 字符串字段，`resetsAt` 取「还有余额的包里最早到期」。计费 HTTP 401 时用聊天主机只读端点 `/v2/plugin/account` 二次确认会话是否真的死了（绝不碰 refresh 端点，它是单次轮换的）。
- **签到**：只有国内版有（国际版订阅制）；`HTTP 400 + code 10001 + 已签到` 收敛成幂等成功。签到头与额度头不同，不可混用。
- **登录**：`POST /v2/plugin/auth/state` → 用户确认 → 轮询 `GET /v2/plugin/auth/token` → `GET /v2/plugin/account` 取身份；拿不到身份就拒绝入库，避免账号互相覆盖。
