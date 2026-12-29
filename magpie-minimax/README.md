# magpie-minimax

MiniMax 的独立 magpie 插件，从 as-one 内置 minimax 插件迁移而来。零 `@as-one/core` 依赖，所有签名/登录/额度代码都内联在本目录 `src/` 下。

- **provider id**：`minimax`（保持不变，复用已有凭据 `minimax/<username>`）
- **聊天端点**：`POST https://agent.minimaxi.com/mavis/api/v1/llm/v1/messages`（Anthropic Messages 形态，不签名）
- **登录**：设备码登录 / 重新授权（RFC 8628 + PKCE S256）
- **额度 / 签到**：复用原生签名接口（`/minimax-cloud/api/v1/*`、`/matrix/api/v1/*`）
- **续期**：401/403 时通过 `options.renewCredential(username)` 换新 token 重试一次

## 安装

把本目录作为 magpie 插件加载（入口 `index.mjs`，导出 `default { id, server }`）。

## 测试

```bash
node --test tests/plugin.test.mjs
```

测试全部使用假 fetch，零真实网络请求。
