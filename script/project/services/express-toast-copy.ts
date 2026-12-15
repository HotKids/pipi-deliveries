/**
 * Express toast copy shared by the three clients (AGENTS §11, 2026-09-03: 快递相关 toast 三端统一；
 * 2026-09-05 扩成整张表：每个场景一行，页面只能按 key 取，不许写自由文案).
 * The same strings live in Pipi `express/ExpressToastCopy.java` (+ Dart mirror
 * `lib/express/express_toast_copy.dart`) and Lite `feature/express/ExpressToastCopy.java`; change
 * them all together and update the table in docs/EXPRESS_THREE_CLIENT_PARITY_20260901.md.
 * 只有用户手势才弹：后台轮询、推送落库永远静默。
 */
export const EXPRESS_TOAST_COPY = Object.freeze({
  /** 手动查件已提交，短 toast 一次。 */
  manualQuerying: "正在查询，请稍候",
  /** 手动查件拿到带时间的轨迹。 */
  manualQuerySucceeded: "轨迹加载成功",
  /** 手动查件各级都跑完但没有可用轨迹。 */
  manualQueryNoTrack: "暂未查询到或未揽收",
  /** 手动查件失败（非校验、非超时）；上游文案不外露。 */
  manualQueryFailed: "查询失败，请稍后重试",
  /** 手动查件超时。 */
  manualQueryTimeout: "请求超时，请稍后重试",
  /** A visible manual query still needs a valid parcel phone suffix after available candidates. */
  manualPhoneTailRequired: "该快递需要验证手机号后 4 位，请重新添加并填写",
  /** A manual query was submitted for a waybill the list already tracks; no provider runs. */
  alreadyInList: "该快递已在列表中",
  /** 列表下拉：全部成功。 */
  refreshDone: "刷新完成",
  /** 列表下拉：没有需要刷新的行。 */
  refreshUpToDate: "当前已是最新",
  /** A list refresh completed with both successful and failed updates. */
  listUpdated: "列表已更新",
  /** 列表下拉：账号部分已完成，逐票更新仍在后台继续（E1，四端同一文案）。 */
  refreshContinuing: "列表已更新",
  /** 列表下拉：全部失败或整轮抛错。 */
  refreshFailed: "刷新失败，请稍后重试",
  /** 详情下拉：拉到了新轨迹。 */
  detailRefreshed: "轨迹加载成功",
  /** 详情下拉：跑完了但没有更新，已有可用轨迹。 */
  detailUpToDate: "当前轨迹已是最新",
  productTitleSummarized: "商品名已提炼",
  /** 详情下拉：跑完了仍没有可用轨迹。 */
  detailNoTrack: "暂未查询到或未揽收",
  /** 详情下拉抛错且页面上没有任何轨迹可看；有缓存可看时静默。 */
  detailRefreshFailed: "轨迹更新失败，请稍后重试",
  /** JD union page answered with risk control (HTTP 403 / "刷新几遍还不行"); the order rests 60 min. */
  jdRiskControl: "操作过于频繁，请稍后重试",
  /** 物流 H5 页（菜鸟半屏、K100 页）打不开。 */
  h5Unavailable: "暂时无法加载详情",
  /** An explicit note edit cannot load its current persisted owner or note. */
  userNoteUnavailable: "暂时无法编辑，请稍后重试",
  /** Shared copy only; this does not add Pipi note recovery to iOS. */
  userNoteRecoveryFailed: "处理失败，请稍后重试",
  userNoteChanged: "快递信息已变更，请重新打开备注",
  userNoteSaved: "备注已保存",
  userNoteDeleted: "备注已删除",
  pickupRecordDeleted: "该取件码已删除",
  /** 删除成功。 */
  deleted: "该快递已删除",
  /** 删除失败。 */
  deleteFailed: "删除失败，请稍后重试",
  /** 右滑签收成功（当前只有 iOS 列表行有这个手势）。 */
  signed: "已标记为签收",
  /** 右滑签收失败。 */
  signFailed: "标记失败，请稍后重试",
  /** 复制运单号成功。 */
  waybillCopied: "运单号已复制",
  /** An explicit copy request could not write to the clipboard. */
  copyFailed: "复制失败，请稍后重试",
  /** 官方电话打不开拨号界面。 */
  dialUnavailable: "无法打开拨号界面",
  /** 账号类（2026-09-05 补）：验证码已发出。 */
  codeSent: "验证码已发送",
  /** 账号类：验证码发送失败的兜底文案；上游给了原因就显示原因。 */
  codeSendFailed: "验证码发送失败，请稍后重试",
  /** Legacy bindings without server ownership use the existing rebind flow. */
  phoneVerificationRequired: "绑定失效",
  phoneVerificationRequiredMessage: "绑定失效，请重新绑定手机号",

  reauthorize: "重新授权",
  recoverBasic: "恢复基础模式",
  recoveringBasic: "正在恢复…",
  deviceReauthorizationRequiredMessage: "设备授权已过期，请重新授权，现有记录将保留",

  phoneBound: "手机号已绑定",
  /** 账号类：绑定失败的兜底文案；上游给了原因就显示原因。 */
  bindFailed: "绑定失败，请稍后重试",
  /** 账号类：解绑成功。 */
  phoneUnbound: "手机号已解绑",
  /** 账号类：解绑失败。 */
  unbindFailed: "解绑失败，请稍后重试",
  /** 存储类：本地状态每个副本都无法迁移时的提示，不当成空列表（2026-09-06）。 */
  stateLoadFailed: "本地快递数据读取失败，请稍后重试",

  // The pickup-card actions exist on iOS and Pipi.
  pickupCodeCopied: "取件码已复制",
  handoffCodeCopied: "寄件码已复制",
  handoffCompleted: "已寄件",
  handoffExpired: "寄件码已失效",
  pickupRecordActionFailed: "操作失败，请稍后重试",

  // 平台账号同步与独立收件码保存文案（6.1 #9，Pipi 与 Deliveries iOS 统一）。
  savedPickupCode: "已保存取件码",
  platformSyncDone: "同步完成",
  platformSyncPartialPrefix: "部分同步完成",
  platformSyncFailed: "同步失败，请稍后重试",
  platformSyncNoAccounts: "没有可同步的平台账号",
  pddSyncEmpty: "拼多多暂无可同步快递",
  pddOrdersUnread: "未读到拼多多订单，请稍后重试",
  pddLoginExpired: "拼多多登录已失效，请重新登录",
  cainiaoRecipientSynced: "菜鸟取件信息已同步",
  cainiaoRecipientPartial: "菜鸟部分收件信息未同步，请稍后重试",
  cainiaoSenderSynced: "菜鸟寄件信息已同步",
  cainiaoSenderPartial: "部分寄件预约暂不可用",
  cainiaoSenderUnavailable: "寄件预约查询暂不可用",
  cainiaoLoginExpired: "登录已失效，请重新登录",
  jdSyncDone: "京东同步完成",
  jdSyncPartial: "京东部分物流信息未同步，请稍后重试",
  jdLoginExpired: "京东登录已失效，请重新登录",
  jdVerifyRequired: "京东需要验证，请在网页登录后重试",
  jdReadLimited: "京东暂时限制读取，请稍后重试",
  jdOrderReadFailed: "京东订单读取失败，请稍后重试",
  jdSyncFailed: "京东同步失败，请稍后重试",
  fengchaoSynced: "丰巢待取件已同步",
  fengchaoReverifyRequired: "丰巢登录已失效，请重新验证",
  fengchaoLoginExpired: "丰巢登录已失效，请重新登录",
});

export function platformSyncAddedToast(count: number): string {
  return `已新增 ${count} 件快递`;
}

export function platformSyncIncompleteAddedToast(count: number): string {
  return `同步未完成，已新增 ${count} 件快递`;
}

export function platformSyncReloginRequiredToast(names: string): string {
  return `${names}需重新登录`;
}

export function platformSyncIncompleteToast(names: string): string {
  return `${names}同步未完成，请稍后重试`;
}

export function platformSyncUnsuccessfulToast(names: string): string {
  return `${names}同步失败，请稍后重试`;
}

/**
 * Pickup-tab and identity-code copy (G-LOW-04, 2026-11-20 review). These actions exist on iOS and Pipi only (Lite has
 * no pickup tab), so they sit beside the three-client table instead of in it; the handoff-window words are Pipi's
 * pickup card's (lib/cards/express_pickup_card.dart). A failed save reads SAVE_FAILED_TOAST (ui-feedback.ts).
 */
export const PICKUP_TOAST_COPY = Object.freeze({
  handoffWindowInvalid: "请输入有效的上门时间",
  handoffWindowExpired: "上门时间已过期，请重新输入",
  handoffWindowSaved: "已保存",
  /** The record changed after the prompt opened (ShipmentLifecycleChangedError). */
  pickupCardChanged: "卡片已更新，请重试",
  handoffRecordDeleted: "该寄件码已删除",
  previewStopFailed: "结束预览失败，请稍后重试",
  identityCodeCopied: "身份码已复制",
  identityCodeOpening: "正在打开身份码",
  identityCodeWebUnavailable: "无法打开网页身份码，请稍后重试",
  identityCodeLoading: "正在获取身份码…",
});

export const MEAL_TOAST_COPY = Object.freeze({
  completed: "已标记取餐",
  completeFailed: "标记失败，请稍后重试",
  deleted: "该取餐码已删除",
  deleteFailed: "删除失败，请稍后重试",
  codeCopied: "取餐码已复制",
  copyFailed: "取餐码复制失败，请稍后重试",
});

/** A refresh reports a unified toast by key; pages render it through the table, never free text. */
export type ExpressToastKey = keyof typeof EXPRESS_TOAST_COPY;

/** An explicit JD pull reports the persisted risk-control window rather than suggesting an immediate retry. */
export function jdRiskControlRetryText(remainingMs: number): string {
  return `京东风控中，请在 ${Math.max(1, Math.ceil(remainingMs / 60_000))} 分钟后重试`;
}
