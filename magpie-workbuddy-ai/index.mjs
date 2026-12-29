/**
 * WorkBuddy 国际版（workbuddy-ai）独立 magpie 插件入口。
 *
 * 薄包装：默认导出 vendor 的 WorkBuddyAIAuthPlugin（provider id=workbuddy-ai），
 * 并包一层「每日签到」钩子（见下方 withWorkbuddyAiCheckin）。
 *
 * 为什么这样做：
 * - 2026-12-20：as-one 的 resolveHooks 会把入口里每个具名导出函数都当插件工厂
 *   调用，直接装 vendor 包会让国内 workbuddy 被第三方实现接管 —— 用户明确要求
 *   「至少保证国内版功能没有问题」，故用一个只暴露国际版的入口隔离。
 *   ⚠️ 所以本文件**只**具名导出 `WorkBuddyAIAuthPlugin`；`withWorkbuddyAiCheckin`
 *   刻意**不**具名导出，避免被当成另一个插件工厂。
 * - 2026-12-23：vendor 0.1.4 的 `auth.checkin` 在 AI 站点上被 `...(site.ai ? {} : {...})`
 *   关掉了（sites.mjs 里 `checkin:false`，理由是「AI build has no check-in」）——
 *   但官方网页 https://www.workbuddy.ai 现在**确实有**「签到领积分」（用户截图：
 *   今日可领 75）。vendor 是第三方代码不动，故在入口这层补一个 `auth.checkin`：
 *   直接打同域计费接口（/v2/billing/meter/checkin-activity-status 与
 *   /v2/billing/meter/daily-checkin），国内 workbuddy 不受影响。
 *
 * TODO(2027)：签到接口若要跟 vendor 的 header 口径（X-IDE-Version / X-Agent-Purpose
 * 等）完全对齐，再按 runtime.mjs 的 meterAsked 补齐；目前最小集合已够用。
 *
 * vendor 是随本目录一起放置的第三方包（magpie-workbuddy v0.1.4），不作为
 * plugin.providers 条目加载，只当依赖 import。
 */
import { WorkBuddyAIAuthPlugin } from "../magpie-workbuddy-ai-vendor/index.mjs";

const WB_AI_ENDPOINT = "https://www.workbuddy.ai";
const STATUS_PATH = "/v2/billing/meter/checkin-activity-status";
const CLAIM_PATH = "/v2/billing/meter/daily-checkin";

/** 把 vendor auth 的 getAuth 结果归一成请求所需的 access / uid。 */
function credentialsOf(auth) {
  const a = auth ?? {};
  const access = a.access || a.accessToken || a.token || "";
  const uid = a.uid || a.userId || a.accountId || "";
  const source = a.type === "api" ? "api" : "oauth";
  return { type: source, access, uid };
}

async function postJson(path, { access, uid }, timeoutMs = 20_000) {
  const res = await fetch(WB_AI_ENDPOINT + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "WorkBuddy/5.9.3 workbuddy-ai/5.9.3 CLI/2.165.0",
      Authorization: "Bearer " + access,
      "X-User-Id": uid,
      "X-Domain": "www.workbuddy.ai",
      "X-Product": "SaaS",
      "X-IDE-Type": "WorkBuddy",
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 应答：下面按状态码分类 */
  }
  return { status: res.status, json, text };
}

function envOf(r) {
  const env = r.json ?? {};
  const code = typeof env.code === "number" ? env.code : null;
  const message =
    typeof env.message === "string" && env.message
      ? env.message
      : typeof env.msg === "string"
        ? env.msg
        : "";
  const data = env.data && typeof env.data === "object" ? env.data : {};
  const httpOk = r.status >= 200 && r.status < 300;
  return { httpOk, code, message, data };
}

/**
 * 给 WorkBuddyAIAuthPlugin 的返回值补上 `auth.checkin`。
 *
 * vendor 的工厂是 `async ({ client, magpie }) => ({ config, provider, chat, auth, ... })`；
 * 这里等它完成再改返回对象上的 `auth`，其余钩子原样保留。
 *
 * 返回遵循 as-one 宿主的插件签到契约：
 *   { outcome: "claimed"|"done"|"ineligible"|"inactive"|"failed", credit?, streak?, message? }
 */
async function withWorkbuddyAiCheckin(input) {
  const plugin = await WorkBuddyAIAuthPlugin(input);
  if (plugin?.auth && typeof plugin.auth.checkin === "function") return plugin; // vendor 哪天自带了就直接用
  if (!plugin?.auth) return plugin;
  plugin.auth = {
    ...plugin.auth,
    async checkin(getAuth) {
      const cred = credentialsOf(await getAuth());
      if (cred.type === "api" || !cred.access) {
        return { outcome: "ineligible", message: "签到需要网页登录账号（API Key 无法签到）" };
      }
      try {
        const st = envOf(await postJson(STATUS_PATH, cred));
        if (!st.httpOk) {
          if (st.code === 10001) return { outcome: "done" };
          return { outcome: "failed", message: st.message || `签到状态查询 HTTP 失败（code=${st.code}）` };
        }
        if (st.code !== null && st.code !== 0) {
          if (st.code === 10001) return { outcome: "done" };
          return { outcome: "failed", message: st.message || `签到状态异常（code=${st.code}）` };
        }
        const d = st.data;
        const active = d.active === true || d.is_active === true || d.activity_active === true;
        const done = d.today_checked_in === true || d.todayCheckedIn === true;
        const credit = Number(d.today_credit ?? d.daily_credit ?? d.credit ?? 0);
        if (done) return { outcome: "done", ...(credit > 0 ? { credit } : {}) };
        if (!active) return { outcome: "inactive", message: "今日签到活动未进行" };
        // 可签到 → 领取
        const c = envOf(await postJson(CLAIM_PATH, cred));
        if (c.httpOk && (c.code === null || c.code === 0)) {
          const got = c.data;
          const claimedCredit = Number(got.credit ?? got.credits ?? got.today_credit ?? 0);
          const streak = Number(got.streak_days ?? got.streak ?? 0);
          return {
            outcome: "claimed",
            ...(claimedCredit > 0 ? { credit: claimedCredit } : {}),
            ...(streak > 0 ? { streak } : {}),
            ...(c.message ? { message: c.message } : {}),
          };
        }
        if (c.code === 10001) return { outcome: "done" };
        return { outcome: "failed", message: c.message || `签到领取失败（code=${c.code}）` };
      } catch (e) {
        return { outcome: "failed", message: `签到请求异常: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  };
  return plugin;
}

// 默认导出：带签到钩子的 AI 插件工厂；具名导出只保留 vendor 的原始工厂。
export { WorkBuddyAIAuthPlugin };
export default withWorkbuddyAiCheckin;
