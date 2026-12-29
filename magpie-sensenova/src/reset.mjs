/**
 * 限流/额度耗尽 ⇒ 恢复时刻（2026-12-15 用户报「sensenova 额度耗尽的信息有没有附带重置时间」）。
 *
 * ⚠️ 迁移变更（2026-12-20）：原插件读 as-one 进程的 `quotaHub`（运行期额度中心），
 * 独立插件拿不到那个单例，改由宿主经 `options.resetAtOf(provider, username)` 注入。
 * 宿主已按原 `rate_limit_reset_at` 口径算好 epoch 秒（含「两侧见底取较晚 reset_at /
 * 回落 expires_at / 已过期给 null」），本模块只负责取用 + 防御性校验。
 *
 * 上游 429 body 必须原样交回（用户 m36329），恢复时刻走自定义 header，且不改 body。
 * 只有「额度耗尽」(ATTR_ENTITLEMENT) 才附窗口时刻 —— 繁忙限流不附（2026-12-16 定案）。
 */

/**
 * 限流恢复时刻携带的响应头（x-as-one- 前缀 = as-one 自己加的，上游没这字段；
 * -at 后缀 = 绝对时刻 epoch 秒，不是时长）。
 */
export const SENSENOVA_RESET_AT_HEADER = "x-as-one-reset-at";

/** 从宿主 options 取 resetAtOf 注入（缺省 = 宿主没接，错误路径查不到时刻）。 */
export function resetAtOfFromOptions(options) {
  const fn = options?.resetAtOf;
  return typeof fn === "function" ? fn : null;
}

/**
 * 取某账号的限流恢复时刻（epoch 秒）；给不出 ⇒ null。
 *
 * @param resetFn 宿主注入的 `(provider, username) => epoch秒 | null`。
 * @param username 裸用户名（不带 sensenova/ 前缀）。
 * @param nowEpochS 「现在」（epoch 秒）—— 只用于防御性剔除已过去的时刻。
 */
export async function resetAtOf(resetFn, username, nowEpochS) {
  if (typeof resetFn !== "function" || username === "") return null;
  let at;
  try {
    at = await resetFn("sensenova", username);
  } catch {
    // 查重置时刻失败绝不能影响请求本身——网关照旧用自己的冷却口径。
    return null;
  }
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  // 已过去的时刻没有意义（宿主侧也会剔除，这里再闸一次防注入实现漂移）。
  return at > nowEpochS ? at : null;
}

/** 给 429 响应附上恢复时刻 header 用；body 逐字不变。 */
export function resetAtHeaders(at) {
  return at === null ? {} : { [SENSENOVA_RESET_AT_HEADER]: String(at) };
}
