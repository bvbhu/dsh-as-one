/**
 * 输入框模型徽标的**状态词**纯函数(2026-12-29 定案)。
 *
 * 是否压缩不再由 ChatSnapshot 判定,而是由服务端在途租约的 `purpose`
 * (来自 DSH 辅助调用的 options.purpose / 等价请求头)决定。
 * 辅助请求显示用途状态词;正常请求「正在使用」;空闲「预计使用」。
 */

const PURPOSE_WORDS: Readonly<Record<string, string>> = {
  compaction: "正在压缩",
  "session-title": "正在生成会话标题",
  "auto-review": "正在自动审查",
  translation: "正在翻译",
  "timeline-report": "正在生成时间线报告",
};

export function statusWordOf(
  route: { in_flight?: boolean; purpose?: string | null } | null | undefined,
): string {
  if (!route?.in_flight) return "预计使用";
  const purpose = typeof route.purpose === "string" ? route.purpose.trim() : "";
  return PURPOSE_WORDS[purpose] ?? "正在使用";
}
