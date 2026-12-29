/**
 * as-one 适配入口：Trae 渠道（provider id `trae`）← 社区包
 * @magpie-community/opencode-trae-auth@0.2.93（vendor/ 原样，未改一字）。
 *
 * ## 为什么要这层适配
 *
 * 社区包是 magpie/OpenCode 1.x 插件：工厂 `TraeCNAuthPlugin` 返回的 hooks 里，
 * `provider.id` / `auth.provider` / `config.provider` 的键 / `chat.headers` 判定的
 * site id 全部是它自己的 `trae-cn`（`SITES["trae-cn"]`，端点/签到都按这个 site
 * 走，内部硬编码很深，不能简单改 id）。而 as-one 的 trae 渠道：
 *
 *   - `plugin.providers` 的键 = 渠道名 `trae`（凭据作用域 `credential.provider`
 *     也是 `trae`，两个账号 bvbhu7565 / bvbhu1118 都在 `trae/<user>` 下）；
 *   - `hooksOf(provider)` 按**配置键**索引，`pluginChannelOf("trae")` →
 *     `bindingForProviderId("trae", …)` 走 direct 绑定，`credentialProviderOf`
 *     回 `trae`；
 *   - 桥的 `chat.headers` 钩子拿 `input.model.providerID = "trae"`（网关传的是
 *     渠道名），社区钩子只认 `trae-cn`，不包一层就静默不触发（会话头丢失，
 *     conversationID 退化成按首条消息推导）。
 *
 * 所以适配层只做四件事，全部是「换 id、不动逻辑」：
 *   1. `provider.id` / `auth.provider`：`trae-cn` → `trae`；
 *   2. `config` 钩子：社区写 `config.provider["trae-cn"]`，适配层把它搬到
 *      `config.provider["trae"]`（as-one 的 `providerConfigOf`/`descriptorOf`
 *      按渠道名读这一键，搬了才能推出 chat 方言与 api 基址）；
 *   3. `chat.headers`：接受 `trae`（as-one 网关口径）或 `trae-cn`（社区原口径），
 *      委托前把判定字段归一回 `trae-cn` 给原实现；
 *   4. 工厂入参：社区用 magpie 的 `client.auth.set` 落续期结果，as-one 没有
 *      注入通道 —— 给一个「内存版」client（续期只活在本进程，等价于社区插件
 *      在 client 未注入时的原行为），跨 pluginReload 会丢，作为已知风险记录
 *      （见 docs/trae-plugin-update-20261226.md）。
 *
 * ## 入口形态
 *
 * 只导出 `default { id, server }`（与迁移前的 magpie-trae/index.mjs 同形）：
 * `resolveHooks`（core/connectors/plugin-bridge.ts）候选顺序是
 * default.server 优先，且会把入口的**每个具名导出函数**都当工厂试调用 ——
 * 多导出会误调，所以本文件不导出任何具名函数。
 *
 * 社区包 0.2.93 相对旧自建 v0.1.0 的关键升级：agent-v3（`create_agent_task`
 * + AES-256-GCM 请求体，`vendor/agentv3.mjs`），trae CN 自 2026-12-21 起对
 * 部分账号的所有 llm_utils_chat 回 4011，官方客户端已改走 agent task。
 */

// vendor-patched/index.mjs = vendor/index.mjs 原样副本 + 一处补丁（task-92）：
// ownRequest 对 ug 页面（签到 status/claim）不再借用本机桌面客户端设备
// （clientDevice 命中即覆盖 x-device-id），一律按账号 ugDevice 派生 15 位
// 设备 —— 恢复旧插件 trae.checkin.derived_device_id=1 的逐账号独立设备
// 语义，消除「两号共享桌面设备、同设备每日只能签一次」。chat 路径不受影响。
import { TraeCNAuthPlugin } from "./vendor-patched/index.mjs";

/** as-one 渠道名 = 插件 provider id = 凭据作用域（必须与 credential.provider 一致）。 */
const PLUGIN_ID = "trae";
/** 社区插件内部 site.id：端点/签到/会话判定都按它走，保持原值不动。 */
const SOURCE_ID = "trae-cn";

/**
 * 内存版 magpie client（**仅兜底**）：宿主（src/plugin-host.ts 的
 * clientOf，2026-12-26 起）注入了 vault 实现的 client 时续期直接落库；
 * 只有老宿主没注入时才退到这里 —— 等价于社区插件在 client 未注入时的
 * 原行为（续期只活在本进程，重启后新 JWT 丢、旧 refresh 已消费 ⇒ 需重登）。
 */
const memoryClient = {
  auth: {
    async set() {
      /* no-op：续期结果仅进程内有效 */
    },
  },
};

/**
 * 工厂入参：社区插件从工厂第一参解构 `client`（magpie 契约），续期后调
 * `client.auth.set({ path: { id: site.id }, body })` 落库。as-one 的宿主
 * （src/plugin-host.ts）把 vault 实现的 client 注入到工厂 options.client ——
 * 适配层把它转进第一参，并把社区写的 path.id（trae-cn）改写成渠道名 trae。
 * 宿主没注入（老版本/无通道）时退回内存 client（等价于社区插件原行为）。
 */
function clientOf(options) {
  const host = options?.client;
  if (host && typeof host?.auth?.set === "function") {
    return {
      auth: {
        get: (call) => host.auth.get({ ...call, path: { id: PLUGIN_ID } }),
        set: (call) => host.auth.set({ ...call, path: { id: PLUGIN_ID } }),
      },
      app: { log: () => {} },
    };
  }
  return memoryClient;
}

export default {
  id: PLUGIN_ID,
  async server(_input, options = {}) {
    const hooks = await TraeCNAuthPlugin({ client: clientOf(options) });

    // ① config：社区写 provider["trae-cn"] → 搬到 provider["trae"]。
    const sourceConfig = hooks.config;
    const config = async (cfg) => {
      await sourceConfig(cfg);
      const providers = cfg.provider;
      if (providers && typeof providers === "object" && !Array.isArray(providers)) {
        const moved = providers[SOURCE_ID];
        if (moved && typeof moved === "object") providers[PLUGIN_ID] = moved;
      }
    };

    // ② chat.headers：接受 trae（as-one 网关口径）或 trae-cn（社区原口径），
    //    委托前把判定字段归一回 trae-cn，让原实现的 site 判定照常命中。
    const sourceChatHeaders = hooks["chat.headers"];
    const chatHeaders = async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id;
      if (!input?.sessionID) return;
      if (id !== PLUGIN_ID && id !== SOURCE_ID) return;
      await sourceChatHeaders(
        {
          sessionID: input.sessionID,
          model: { ...input.model, providerID: SOURCE_ID },
          provider: { ...input.provider, info: { ...input.provider?.info, id: SOURCE_ID } },
        },
        output,
      );
    };

    const adapted = {
      ...hooks,
      config,
      "chat.headers": chatHeaders,
    };
    if (hooks.provider && typeof hooks.provider === "object") {
      adapted.provider = { ...hooks.provider, id: PLUGIN_ID };
    }
    if (hooks.auth && typeof hooks.auth === "object") {
      adapted.auth = { ...hooks.auth, provider: PLUGIN_ID };
    }
    return adapted;
  },
};
