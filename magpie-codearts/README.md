# magpie-codearts

CodeArts（华为云码道）的独立 magpie provider 插件，从 as-one 内置插件迁移而来。

## 迁移说明

- provider id 保持 `codearts`，方言为 chat 族（`@ai-sdk/openai-compatible`）。
- 推理：把 OpenAI 兼容的 `/api/v2/chat/completions` 请求用 `SDK-HMAC-SHA256` 现算签名后发往 CodeArts 网关；body 原样透传，`model-id` / `model-name` 与 `body.model` 逐字一致。
- 额度：复用积分总览探针（AK/SK 签名，只读），到期时间按签到记录 / 套餐周期估算。
- 签到：IDE 族 `delivery → claim → confirm` 三步，已签与并发冲突视为 done。
- **不实现 `provider.models`**：CodeArts 有真上游目录能力（`GET /v1/model/builtin`），原生目录能拉到全部模型；插件硬编码名单会遮住那条路径，故留空让宿主回落原生目录。

## 依赖

仅 Node 内置模块（`node:crypto`）。不 import `@as-one/core`。

## 测试

```bat
cd C:\Users\Administrator\.as-one\plugins\magpie-codearts
npm test
```

测试用假 fetch，覆盖 config / loader（签名、URL 改写、body 透传）、额度、签到（多种分支）；不发真实网络。
