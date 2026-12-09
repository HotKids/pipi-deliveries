/**
 * Owner 2026-12-09 (option `重新拼路径，再显示原因`, on 「ios 换个设备就这样 可以独立使用吗」): the 本地数据暂不可用
 * page names which kind of local read failed, so a screenshot is enough to tell the kinds apart. The reason is one
 * fixed line per kind and never carries file paths, error text or shipment data.
 */
export function startupFailureReason(error: unknown, failure: "read_failed" | "migration_failed" | null): string {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (name === "SharedCommitConflict") return "原因：小组件或快捷指令正在同时写入本地数据。";
  if (/^(Invalid shared |Shared journal )/.test(message)) return "原因：本地数据的索引对不上。";
  if (failure === "migration_failed") return "原因：本地数据升级没有完成。";
  if (failure === "read_failed") return "原因：本地快递数据读不出，或校验没有通过。";
  return "原因：读取本地文件时出错。";
}
