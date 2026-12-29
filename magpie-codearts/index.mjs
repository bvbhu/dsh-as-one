import { CODEARTS_BASE_CN, CODEARTS_CHAT_PATH, codeartsIdentityHeaders, signCodeartsRequest } from "./src/auth.mjs"
import { codeartsIdeCheckin, probeCodeartsQuota } from "./src/checkin.mjs"

export const PLUGIN_ID = "codearts"

/** 宿主注入的代理 fetch：`options.fetch` 由 as-one 的 withProxyFetchOptions 提供。 */
function hostFetchOf(options) {
  return typeof options?.fetch === "function" ? options.fetch.bind(options) : fetch
}

/** 账号快照：raw 字段摊在顶层（accountSnapshotOf 形状），也兼容 `raw` 子对象。 */
function viewOf(snapshot) {
  const raw = snapshot && typeof snapshot.raw === "object" && snapshot.raw !== null ? snapshot.raw : snapshot
  const accessKey = typeof raw?.accessKey === "string" ? raw.accessKey : typeof snapshot?.accessKey === "string" ? snapshot.accessKey : ""
  const secretKey = typeof raw?.secretKey === "string" ? raw.secretKey : typeof snapshot?.secretKey === "string" ? snapshot.secretKey : ""
  if (!accessKey || !secretKey) throw new Error("[codearts-plugin] 凭据缺 accessKey/secretKey")
  return {
    accessKey,
    secretKey,
    ...(typeof raw?.securityToken === "string" && raw.securityToken !== "" ? { securityToken: raw.securityToken } : {}),
    ...(typeof raw?.domainId === "string" ? { domainId: raw.domainId } : {}),
    raw,
  }
}

function resetsAtOf(snapshot) {
  const at = snapshot?.expires_at
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined
}

/**
 * 手写 server（非工厂）：返回标准 magpie hooks。
 *
 * 方言：chat 族（`@ai-sdk/openai-compatible`）—— 推理端点 OpenAI 兼容，
 * body 原样透传；插件只改写 URL + 现算签名头（签名覆盖 URL + body 哈希，
 * 必须在 fetch 里现算）。
 */
export function server(_input, options = {}) {
  const hostFetch = hostFetchOf(options)

  return {
    config(cfg) {
      const providers = cfg.provider ?? {}
      providers[PLUGIN_ID] = {
        name: "CodeArts",
        npm: "@ai-sdk/openai-compatible",
        api: CODEARTS_BASE_CN,
      }
      cfg.provider = providers
    },

    auth: {
      /** loader 加载时就取凭据并校验（fail-fast，缺 AK/SK 在这里抛）。 */
      async loader(getAuth) {
        const view = viewOf(await getAuth())
        const realUrl = `${CODEARTS_BASE_CN.replace(/\/+$/, "")}${CODEARTS_CHAT_PATH}`
        const fetchFn = async (input, init = {}) => {
          const bodyText = typeof init.body === "string" ? init.body : "{}"
          let body = {}
          try {
            body = JSON.parse(bodyText)
          } catch {
            body = {}
          }
          // ⚠️ model-id/model-name 必须与 body.model 逐字一致（尾随空格都报 406）。
          const model = typeof body?.model === "string" ? body.model : ""
          const identity = codeartsIdentityHeaders({
            accessKey: view.accessKey,
            ...(model !== "" ? { model } : {}),
            ...(view.domainId ? { domainId: view.domainId } : {}),
          })
          const signed = signCodeartsRequest({
            accessKey: view.accessKey,
            secretKey: view.secretKey,
            ...(view.securityToken ? { securityToken: view.securityToken } : {}),
            method: "POST",
            url: realUrl,
            headers: identity,
            body: bodyText,
          })
          return hostFetch(realUrl, {
            method: "POST",
            headers: signed.headers,
            body: bodyText,
            ...(init.signal ? { signal: init.signal } : {}),
          })
        }
        return { baseURL: realUrl, fetch: fetchFn }
      },

      /** 面板「额度」：复用 codearts 积分总览探针（AK/SK 签名，只读）。 */
      async usage(getAuth) {
        const snapshot = await getAuth()
        const view = viewOf(snapshot)
        const username = typeof snapshot?.username === "string" ? snapshot.username : ""
        const result = await probeCodeartsQuota({
          account: { ...view, raw: view.raw },
          fetchFn: hostFetch,
        })
        const limit = result.limit
        const remaining = result.remaining
        const used = limit > 0 && remaining !== null ? Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100))) : null
        // ⚠️ 必须带 resetsAt（task-28）：不带 → 面板 expires_at 恒 null → 判负。
        const resetsAt = resetsAtOf(result)
        return {
          windows: [
            {
              name: "额度",
              used,
              amount: remaining ?? undefined,
              limit: limit ?? undefined,
              ...(resetsAt !== undefined ? { resetsAt } : {}),
            },
          ],
          signIn: "kept",
        }
      },

      /** 面板「签到」：CodeArts IDE 每日签到（delivery → claim → confirm）。 */
      async checkin(getAuth) {
        try {
          const view = viewOf(await getAuth())
          return await codeartsIdeCheckin({ account: view, fetchFn: hostFetch, confirm: true })
        } catch (error) {
          // 宿主 pluginCheckin 只认 { outcome, credit, message }，不接抛错：
          // 真打过上游的失败必须把原文带回（用户 2026-12-19 定案）。
          return { outcome: "failed", message: error instanceof Error ? error.message : String(error) }
        }
      },
    },

    provider: {
      id: PLUGIN_ID,
      // ⚠️ 故意不实现 provider.models（2026-12-15 用户报「CodeArts 无法刷新模型列表」）：
      // codearts 有真上游目录能力（GET /v1/model/builtin，实测 200 / 9 个模型），
      // 原生路径 core/collector/catalog.ts 的 fetch_codearts_catalog 一直在、能拉全部模型。
      // 插件里硬编码名单是假数据源，会遮住原生那条能拉 9 个模型的路径。
      // 没有 provider.models ⇒ 宿主如实报「无目录能力」⇒ 回落原生目录。
    },
  }
}

export default { id: PLUGIN_ID, server }
