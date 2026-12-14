export type RefreshResultCounts = Readonly<{
  platformMessage?: string;
  attempted: number;
  succeeded: number;
  failed: number;
}>;

export function refreshIntentMessage(summary: RefreshResultCounts): string {
  const primary = primaryRefreshMessage(summary);
  if (!summary.platformMessage) return primary;
  return summary.attempted > 0 ? [primary, summary.platformMessage].join(" · ") : summary.platformMessage;
}

function primaryRefreshMessage(summary: RefreshResultCounts): string {
  if (summary.attempted <= 0) return "暂无需要更新的快递。";
  if (summary.succeeded <= 0) return "快递更新失败，请稍后重试。";
  if (summary.failed > 0) {
    return `已更新 ${summary.succeeded} 票，${summary.failed} 票更新失败。`;
  }
  return `已更新 ${summary.succeeded} 票快递。`;
}
