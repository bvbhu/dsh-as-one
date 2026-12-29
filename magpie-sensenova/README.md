# magpie-sensenova

SenseNova 的 magpie 插件 —— 从 as-one 内置 `plugin-builtin-sensenova` 迁移而来（2026-12-20）。

复用 as-one 已验证可用的原生 wire：`token.sensenova.cn/v1/chat/completions` + Bearer `api_key`，
上游看到的就是它认识的客户端。方言为 chat 族（`@ai-sdk/openai-compatible`），请求体由桥原样透传。

provider id 保持 `sensenova`，沿用原凭据（secret 槽 = api_key，控制台 JWT 在 `raw.console_jwt`）。

## 宿主注入（options）

本插件不 import `@as-one/core`，以下宿主能力经工厂第二参 `options` 注入：

| 字段 | 类型 | 用途 | 缺省 |
| --- | --- | --- | --- |
| `fetch` | `(input, init) => Promise<Response>` | 出站代理 fetch（登录链/额度查询/推理全走它） | 全局 fetch |
| `sensenovaLoginFrozen` | `boolean` | 冻结登录/续期尝试（原 `SENSENOVA_LOGIN_STATE.frozen`） | `false`（不冻结） |
| `resetAtOf` | `(provider, username) => number \| null` | 限流恢复时刻（epoch 秒；原 quotaHub 查询） | 不附恢复时刻 header |

## 测试

```sh
node --test tests/*.test.mjs
```

全部使用假 fetch，零真实网络；覆盖 config / loader / usage / JWT 续期 / 冻结行为 / 429 退避 / 恢复时刻 header。
