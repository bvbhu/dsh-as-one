# As One（@bvbhu/as-one）

一个跑在 DeepSeek Harness（DSH）里的「多合一」模型网关插件：把多个渠道、多个账号的模型聚合进 DSH 原生模型选择器，并提供渠道面板、签到、额度与用量统计。

> 自用插件，按作者自己的使用习惯配置；不承诺通用分发与开箱即用。渠道登录态、凭据和额度都留在本机。

## 它能做什么

- **聚合路由**：多个渠道 / 账号 → 一个逻辑模型；按额度、到期时间、冷却、时段自动选路，失败自动换档重试。
- **原生接入**：注册为 DSH LLM adapter，聚合模型直接出现在 DSH 模型选择器里，不需要额外客户端。
- **渠道面板**：Trae、WorkBuddy 国内版 / 国际版、MiniMax、CodeArts、AStudio、SenseNova 等渠道的账号、剩余额度、到期时间与每日签到。
- **签到与额度**：一键签到、积分 / 额度查看、到期提醒、签到后清理端点冷却。
- **用量统计**：按模型、供应商、逻辑模型统计请求数、token、缓存命中与耗时；另含「网关外用量」采集。
- **对外兼容 API**（可选）：本地 OpenAI 兼容端点（默认 `127.0.0.1:4000`），供其他工具复用同一批模型。
- **其他**：账号启停 / 重命名、请求日志、QQ Bot 接入（可选）。

## 支持的渠道

| 渠道 | 接入方式 | 说明 |
|---|---|---|
| Trae / WorkBuddy 国内 / WorkBuddy 国际 / MiniMax / CodeArts / AStudio / SenseNova | 渠道插件 | 需在面板登录对应账号；插件代码在本仓库的独立分支 |
| OpenAI 兼容 / Anthropic / Responses 协议供应商 | 原生协议 | 在面板手动配置 Base URL 与 Key |

## 安装

```sh
dsh plugin --profile <name> add github:bvbhu/dsh-as-one#main
```

安装后在 DSH 中重载插件即可。数据目录固定为 `~/.as-one`，数据库为 `~/.as-one/as-one.db`。

## 渠道插件分支

本仓库同时以独立分支保存各渠道插件源码（每个分支根目录为 `magpie-<插件>/`）：

`magpie-trae-v2`、`magpie-workbuddy`、`magpie-workbuddy-ai`、`magpie-minimax`、`magpie-codearts`、`magpie-sensenova`、`magpie-astudio`

需要时克隆对应分支，把 `magpie-*/` 复制到 `~/.as-one/plugins/`，再到面板注册即可。

## 边界与安全

- 所有凭据只存本机 `~/.as-one/as-one.db`；插件不采集、不上传任何账号信息。
- 不伪造客户端、不复刻上游私有加密协议；只使用各渠道公开 API 与本地登录态。
- 上游服务条款、账号风控与封禁风险由使用者自行承担。
- 自用项目，接口、默认值与行为可能按作者需要调整，不保证向后兼容。

## 文档

- 存储、调度、网关、统计、Bot 等细节见 [DETAILS.md](DETAILS.md)。

## License

MIT
