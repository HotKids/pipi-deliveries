import {
  AbortController,
  Button,
  Divider,
  HStack,
  Image,
  List,
  Rectangle,
  ScrollView,
  Section,
  Spacer,
  Text,
  VStack,
  useEffect,
  useMemo,
  useRef,
  useState,
  type VirtualNode,
} from "scripting";
import {
  clearDiagnostics,
  diagnosticCategory,
  diagnosticSummaryText,
  diagnosticText,
  diagnosticsEnabled,
  drainAppDiagnostics,
  hasLoadedDiagnosticsSnapshot,
  peekRecentDiagnostics,
  readDiagnosticsSnapshot,
  setDiagnosticsEnabled,
  writeDiagnostic,
  writeRuntimeCapabilities,
  type DiagnosticCategory,
  type DiagnosticDetails,
  type DiagnosticEntry,
} from "../services/logger";
import { copyText } from "../services/clipboard";
import { SAVE_FAILED_TOAST, transientToast } from "../services/ui-feedback";

const ACTION_FAILED_TOAST = "操作失败，请稍后重试";

const EVENT_TITLES: Record<string, string> = {
  "app.startup.carriers.failed": "启动时未更新承运商表",
  "activity.parcel.preview.read.failed": "实时活动预览状态读取失败",
  "platform.pdd.import.unavailable": "拼多多快递导入未完成",
  "platform.sync.unavailable": "平台快递同步未完成",
  "platform.login_reminder.unavailable": "平台登录失效提醒未完成",
  "platform.cainiao.profile": "菜鸟昵称读取结果",
  "platform.cainiao.sync.completed": "菜鸟同步阶段完成",
  "platform.cainiao.sync.failed": "菜鸟同步阶段失败",
  "platform.jingdong.sync.failed": "京东同步失败",
  "platform.parcel_detail.unavailable": "快递详情资料补查未完成",
  "platform.web.navigation": "官方页面跳转",
  "platform.identity.completed": "驿站身份码处理结束",
  "platform.parcel_sync.completed": "平台包裹同步结束",
  "platform.cabinet.completed": "丰巢开柜请求结束",
  "platform.jingdong.session.save_failed": "京东会话未能保存",
  "binding.code.succeeded": "验证码发送成功",
  "binding.code.failed": "验证码发送失败",
  "binding.verify.succeeded": "绑定验证成功",
  "binding.verify.failed": "绑定验证失败",
  "binding.persisted": "绑定记录已保存",
  "binding.persist.failed": "绑定记录保存失败",
  "binding.refresh.succeeded": "绑定后同步完成",
  "binding.refresh.failed": "绑定后同步失败",
  "manager.platform_status.unavailable": "平台账号状态读取失败",
  "storage.state.saved": "本地状态已保存",
  "storage.state.recovered": "本地状态已恢复",
  "storage.state.rejected": "本地状态校验失败",
  "storage.state.failed": "本地状态保存失败",
  "detail.refresh.stage_succeeded": "详情刷新阶段完成",
  "detail.refresh.stage_failed": "详情刷新阶段失败",
  "detail.refresh.stage_skipped": "已跳过详情刷新阶段",
  "detail.refresh.skipped": "详情无需刷新",
  "detail.refresh.committed": "详情已更新",
  "detail.refresh.failed": "详情刷新失败",
  "detail.refresh.ui_failed": "详情页刷新失败",
  "detail.refresh.fallback_failed": "详情兜底失败",
  "detail.refresh.primary_contest.completed": "详情主数据源查询完成",
  "detail.route_publish_failed": "详情路由保存失败",
  "account.identity.generated": "已创建本机身份",
  "account.sync.failed": "账号快递同步失败",
  "account.owner.superseded": "同一运单换了新包裹，旧件让位",
  "order.projection.extracted": "已提取运单号",
  "order.projection.committed": "运单号已保存",
  "order.projection.empty": "页面尚未返回运单号",
  "order.projection.failed": "运单号提取失败",
  "order.projection.skipped": "本次无需提取运单号",
  "manual.query.completed": "手动查询完成",
  "manual.source.succeeded": "数据源查询成功",
  "manual.source.skipped": "数据源没有有效轨迹",
  "manual.source.failed": "数据源查询失败",
  "refresh.stage.succeeded": "快递刷新阶段完成",
  "refresh.stage.failed": "快递刷新阶段失败",
  "refresh.stage.skipped": "快递刷新阶段跳过",
  "refresh.commit.skipped": "快递刷新结果未写入",
  "refresh.route_publish_failed": "快递路由保存失败",
  "refresh.succeeded": "快递同步完成",
  "refresh.failed": "快递同步失败",
  // 2026-11-12 诊断日志统一（与 Pipi 诊断日志同一套书面标题）：凡是会写入的事件都有中文标题，页面不再露出原始事件键。
  "app.session.failed": "应用会话失败",
  "app.resume.failed": "回到前台恢复失败",
  "app.shortcut.resume.failed": "快递识别结果读取失败",
  "app.activity.resume.failed": "实时活动完成后读取待取列表失败",
  "activity.parcel.reconcile.failed": "取件实时活动更新失败",
  "activity.parcel.operation.completed": "包裹实时活动处理结束",
  "pickup.action.completed": "待取操作结束",
  "pickup.tab.changed": "待取标签页显示状态已变更",
  "pickup.meal.reload.failed": "取餐卡片刷新失败",
  "pickup.parcel.complete.failed": "快递取件操作失败",
  "activity.parcel.end.observe.failed": "实时活动结束状态同步失败",
  "activity.parcel.tab_close_hint.failed": "待取页面收起状态记录失败",
  "activity.parcel.restore.failed": "快递实时活动恢复失败",
  "activity.parcel.expiry.failed": "寄件码到期状态保存失败",
  "runtime.capabilities": "运行环境能力缺失",
  "account.list.record": "账号列表记录",
  "account.external.cached": "来源 App 入口已缓存",
  "account.enhanced.cainiao_handover": "菜鸟增强交接汇总",
  "account.enhanced.completed": "增强同步完成",
  "account.enhanced.failed": "增强同步失败",
  "account.enhanced.skipped": "增强同步跳过",
  "account.enhanced.unsubscribe_failed": "增强退订失败",
  "account.enhanced.unsubscribe_skipped": "增强退订跳过",
  "carrier.authority.loaded": "承运商表已加载",
  "carrier.authority.refreshed": "承运商表已更新",
  "carrier.authority.skipped": "承运商表无需更新",
  "carrier.authority.failed": "承运商表更新失败",
  "carrier.recognition.completed": "承运商识别完成",
  "detail.refresh.carrier_repaired": "详情刷新已修正承运商",
  "detail.metadata.selected": "详情信息来源",
  "detail.timeline.selected": "详情显示轨迹",
  "detail.timeline.candidate": "详情候选轨迹",
  "detail.selection.record_failed": "详情选包记录失败",
  "detail.external.routes": "应用链接检查",
  "detail.external.request_failed": "外跳入口请求失败",
  "detail.external.cache_failed": "外跳入口缓存失败",
  "detail.pdd_source.save_failed": "拼多多来源保存失败",
  "detail.external.open": "打开外部 App",
  "detail.image.failed": "商品图加载失败",
  "detail.image.lease_release_failed": "商品图释放失败",
  "detail.image.wait_cleanup_failed": "商品图等待清理失败",
  "detail.jd_order.unavailable": "京东订单轨迹补查未完成",
  "detail.note.prompt_failed": "备注输入失败",
  "detail.note.save_failed": "备注保存失败",
  "detail.product_name.prompt_failed": "商品名输入失败",
  "detail.product_name.save_failed": "商品名保存失败",
  "settings.platform_count.unavailable": "数据源状态不可用",
  "settings.authorization.check_failed": "授权检查失败",
  "product.image.completed": "商品图处理完成",
  "product.image.cache_cleanup_failed": "商品图缓存清理失败",
  "gateway.activation.resolved": "Access Key 激活完成",
  "gateway.activation.failed": "Access Key 激活失败",
  "gateway.credential.cleanup": "旧凭据清理失败",
  "gateway.credential.saved": "Access Key 已保存",
  "gateway.credential.removed": "Access Key 已移除",
  "gateway.credential.missing": "未读取到 Access Key",
  "gateway.credential.read_failed": "Access Key 读取失败",
  "gateway.credential.save_failed": "Access Key 保存失败",
  "gateway.request.wait_ended": "Worker 请求等待结束",
  "gateway.request.late_settled": "Worker 请求超时后返回",
  "manual.kdniao.request": "快递鸟查询请求",
  "manual.meizu.response": "v6_query 回包",
  "order.projection.rejected": "运单号提取结果被拒绝",
  "order.projection.reference_failed": "订单关联读取失败",
  "ownership.split.applied": "已拆开合并的运单",
  "ownership.split.skipped": "运单拆分跳过",
  "ownership.split.completed": "运单拆分完成",
  "notification.replay.loaded": "通知补发已读取",
  "notification.replay.completed": "通知补发完成",
  "notification.replay.skipped": "通知补发跳过",
  "notification.replay.deferred": "通知补发延后",
  "notification.fengchao.reminder.failed": "丰巢取件提醒处理失败",
  "notification.replay.failed": "通知补发失败",
  "notification.schedule.failed": "通知发送失败",
  "refresh.skipped": "快递同步跳过",
  "refresh.wait.completed": "其他刷新已结束",
  "refresh.finalization.skipped": "收尾阶段跳过",
  "refresh.ownership.invalidated": "刷新所有权失效",
  "refresh.presentation.failed": "刷新结果显示失败",
  "storage.transaction.retry": "本地事务重试",
  "storage.transaction.uncertain": "本地事务结果未知",
  "shipment.complete.succeeded": "已标记为签收",
  "shipment.complete.failed": "标记签收失败",
  "shipment.delete.succeeded": "快递已删除",
  "shipment.delete.failed": "快递删除失败",
  "pickup.artwork.change.failed": "切换卡片图标失败",
  "meal.cards.refresh.failed": "取餐码刷新失败",
  "meal.cards.unavailable": "取餐码读取失败",
  "recognition.ocr.completed": "本地 OCR 结束",
  "recognition.meal.completed": "取餐码识别结束",
  "recognition.online.fallback": "在线识别回到本地",
  "recognition.online.completed": "在线识别结束",
  "recognition.online.validation": "在线识别结果不符",
  "shortcut.screen.completed": "快捷指令识别结束",
  "shortcut.query.completed": "快捷指令查件结束",
  "shortcut.phone_tail.completed": "手机尾号处理流程结束",
  "shortcut.notification.failed": "快捷指令通知发送失败",
  "shortcut.activity.unavailable": "快捷指令实时活动不可用",
  // 2026-11-24 诊断日志第 1、2、4 步（owner 2026-11-21 rulings D4–D11）的新事件。
  "diagnostic.flow.unfinished": "上次未结束的操作",
  "diagnostics.recording.started": "开始记录诊断日志",
  // Owner 2026-11-24 「Clear once after update (Recommended)」: the one clear of lines kept before the keyed handle.
  "diagnostics.log.cleared": "已清空旧版诊断日志",
  "intent.run.completed": "后台入口运行结束",
  "app.startup.completed": "应用启动结束",
  "app.session.completed": "应用会话结束",
  "app.foreground.completed": "回到前台处理结束",
  "app.resume.completed": "回到前台已读取本地数据",
  "meal.cards.loaded": "取餐码卡片已更新",
  "express.row.changed": "快递列表显示已变化",
  "express.row.mismatch": "列表与详情状态不一致",
  "notification.decision": "通知处理结果",
  "notification.fengchao.reminder.completed": "丰巢取件提醒已处理",
  "shortcut.notification.completed": "快捷指令通知已发送",
  "platform.account.changed": "平台账号状态变化",
  "platform.account.code.completed": "平台验证码请求结束",
  "platform.parcel_detail.completed": "快递详情资料补查结束",
  "account.enhanced.operation.completed": "三星增强请求结束",
  "binding.unbind.completed": "解绑手机号结束",
  "gateway.credential.checked": "Access Key 校验结果",
  "settings.changed": "设置已更改",
  "order.projection.pass": "首页运单提取结束",
  "home.query.completed": "首页查件结束",
  // 2026-11-24 诊断日志第 5–7 步：开始行并入终态（D4），阶段并入刷新终态（D158），云同步统一（D188）。
  "account.sync.completed": "账号快递同步完成",
  "alignment.completed": "状态对齐结束",
  "cloud.sync.completed": "云端同步结束",
  "cloud.sync.failed": "云端同步未完成",
  "cloud.sync.skipped": "云端同步跳过",
  "detail.product_name.completed": "商品名编辑结束",
  "note.edit.completed": "备注编辑结束",
  "storage.retention.applied": "过期快递已隐藏或清理",
  "widget.run.completed": "小组件运行结束",
};

/**
 * Events that earlier builds wrote and this build no longer writes (D4 start lines, D158–D163 noise, D188 cloud names,
 * D244 fixed names). A line stored before the update stays readable for up to seven days, so it keeps its title; this
 * table is read only for such lines and never names an event the logger accepts.
 */
const RETIRED_EVENT_TITLES: Record<string, string> = {
  "app.state.applied": "页面状态已更新",
  "cloud.international.refresh.failed": "国际物流同步未完成",
  "binding.flow.opened": "开始绑定手机号",
  "platform.identity.failed": "驿站身份码获取失败",
  "platform.identity.started": "开始处理驿站身份码",
  "platform.parcel_sync.started": "开始同步平台包裹",
  "platform.cabinet.started": "开始请求丰巢开柜",
  "cloud.pdd.started": "开始同步拼多多云记录",
  "cloud.pdd.completed": "拼多多云记录同步结束",
  "cloud.parcel.metadata.started": "开始读取云端商品信息",
  "cloud.parcel.metadata.completed": "云端商品信息读取结束",
  "meal.sync.started": "开始同步取餐码",
  "meal.sync.completed": "取餐码同步结束",
  "binding.handler.entered": "已进入绑定流程",
  "binding.code.started": "正在发送验证码",
  "binding.verify.started": "正在验证绑定",
  "manager.rendered": "手机号页面已刷新",
  "detail.refresh.started": "详情刷新开始",
  "detail.refresh.stage_started": "详情刷新阶段开始",
  "detail.refresh.alignment": "状态与头条对不上，强制刷新",
  "account.sync.parsed": "关联快递已解析",
  "order.projection.started": "正在提取运单号",
  "order.projection.succeeded": "运单号提取成功",
  "manual.source.started": "数据源查询开始",
  "refresh.started": "快递同步开始",
  "refresh.stage.started": "快递刷新阶段开始",
  "app.startup.failed": "应用启动失败",
  "app.scene.changed": "前后台状态变化",
  "activity.parcel.operation.started": "开始处理包裹实时活动",
  "pickup.action.started": "开始处理待取操作",
  "account.sync.started": "账号快递同步开始",
  "detail.external.request": "外跳入口请求开始",
  "notification.replay.started": "通知补发开始",
  "refresh.wait.started": "等待其他刷新结束",
  "refresh.preparation.started": "准备阶段开始",
  "refresh.preparation.completed": "准备阶段完成",
  "refresh.account.completed": "账号阶段完成",
  "refresh.pdd_cloud.unavailable": "拼多多跨端同步暂不可用",
  "refresh.enrichment.started": "逐票补充开始",
  "refresh.enrichment.completed": "逐票补充完成",
  "refresh.finalization.started": "收尾阶段开始",
  "refresh.finalization.completed": "收尾阶段完成",
  "meal.sync.deferred": "取餐码稍后同步",
  "meal.sync.skipped": "取餐码同步跳过",
  "recognition.online.started": "开始在线识别",
  "shortcut.screen.started": "开始快捷指令识别",
  "shortcut.query.started": "开始快捷指令查件",
  "shortcut.phone_tail.started": "开始处理手机尾号",
  "widget.run.started": "小组件开始运行",
  "widget.run.presenting": "小组件开始显示",
  "widget.refresh.completed": "小组件刷新完成",
  "widget.refresh.skipped": "小组件刷新跳过",
  "widget.refresh.failed": "小组件刷新失败",
};

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function timeText(value: string): string {
  const date = new Date(value);
  return `${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${twoDigits(
    date.getHours(),
  )}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
}

function failureText(item: DiagnosticEntry): string | null {
  const workerError = item.details.workerError;
  if (item.details.httpStatus === 401 &&
      (item.details.failureCode === "unauthorized" || workerError === "unauthorized")) {
    return "Access Key 不可用";
  }
  const code = item.details.failureCode;
  // Every failure code the logger keeps (SAFE_FAILURE_CODES and ACCOUNT_FAILURE_CODES in services/logger.ts) reads in
  // Chinese (G-MED-21): the online recognition client's codes (2026-11-21), the account-list conditions (D175, Pipi's
  // labels) and the gateway's closed error words. The page shows no raw key for them.
  const labels: Record<string, string> = {
    upstream_rejected: "服务方拒绝请求",
    invalid_response: "返回内容无效",
    body_too_large: "内容超过大小限制",
    invalid_input: "输入不符合要求",
    account_list_request_failed: "账号列表请求失败",
    account_list_rejected: "账号列表接口返回业务错误",
    account_list_invalid: "账号列表数据不完整，本轮未采用",
    phone_verification_required: "需要重新验证手机号",
    pdd_no_order_response: "未收到匹配的订单列表响应",
    pdd_order_no_controls: "订单页未显示分页或收货入口，也未收到订单响应",
    pdd_order_unexpected_page: "网页已离开订单页，未取得订单数据",
    pdd_order_pending: "订单页请求或响应正文未在时限内读完",
    pdd_order_redirect: "订单请求转到了其他地址",
    pdd_no_usable_parcel: "收到物流数据，未找到可确认的包裹",
    pdd_order_request: "订单网页请求未取得响应",
    pdd_order_http: "订单接口返回 HTTP 错误",
    pdd_order_body: "未能读取订单响应内容",
    pdd_order_shape: "未识别订单列表结构",
    pdd_capture_limit: "达到订单读取上限",
    pdd_order_navigation: "订单网页加载失败",
    pdd_capture_unavailable: "未取得订单网页读取结果",
    pdd_receipt_tab_unconfirmed: "未能确认切换到待收货",
    cancelled: "操作取消",
    attestation_rejected: "设备证明被拒绝",
    carrier_mismatch: "承运商不一致",
    carrier_unknown: "承运商未知",
    cloud_metadata_not_granted: "未获准读取云端快递信息",
    cloud_record_retention_pending: "云记录正在整理，稍后重试",
    cloud_record_storage_unavailable: "云记录存储不可用",
    cloud_snapshot_changed: "云端记录已变更",
    cloud_sync_disabled: "跨端同步未开启",
    delegation_unavailable: "委托查询不可用",
    detail_route_not_reconstructable: "详情入口无法重建",
    expired_request: "请求已过期",
    forbidden: "无权访问",
    gateway_not_configured: "服务未配置",
    invalid_cloud_record_identity: "云记录身份无效",
    invalid_company_code: "承运商代码无效",
    invalid_content_length: "内容长度无效",
    invalid_express_identity: "快递身份无效",
    invalid_express_interface: "快递接口无效",
    invalid_express_operation: "快递操作无效",
    invalid_flight_operation: "航班操作无效",
    invalid_jd_app_route: "京东 App 入口无效",
    invalid_json: "JSON 格式无效",
    invalid_movie_operation: "电影操作无效",
    invalid_order_id: "订单号无效",
    invalid_primary_routes: "主数据源入口无效",
    invalid_push_receipt: "推送回执无效",
    invalid_query: "查询参数无效",
    invalid_railway_operation: "铁路操作无效",
    invalid_route_credential: "入口凭据无效",
    invalid_timeline_query: "轨迹查询无效",
    invalid_upstream_response: "上游返回无效",
    invalid_waybill: "运单号无效",
    invalid_weather_operation: "天气操作无效",
    key_activated_elsewhere: "Access Key 已在其他设备激活",
    key_store_unavailable: "密钥存储不可用",
    method_not_allowed: "请求方法不允许",
    network: "网络连接失败",
    not_found: "未找到",
    phone_tail: "需要手机尾号",
    rate_limited: "请求过于频繁",
    rejected: "请求被拒绝",
    replay_store_unavailable: "防重放存储不可用",
    replayed_request: "重复请求",
    unauthorized: "未授权",
    upstream_business_error: "上游业务错误",
    upstream_unavailable: "上游服务不可用",
  };
  // The Worker's own code keeps its closed wire word (D175).
  const parts = [code ? `代码 ${labels[code] || code}` : null, workerError ? `Worker 代码 ${workerError}` : null];
  return parts.filter(Boolean).join(" · ") || null;
}

function stageText(value: string, event?: string): string {
  if (value === "reconcile" && event?.startsWith("activity.parcel.operation.")) return "核对实时活动";
  return ({
    // 统一用词（2026-09-05）：这一级就叫它的 level 词，不再翻成品牌词；旧日志里的名字也映过去。
    // 2026-11-12 与 Pipi 阶段表同一格式：账号列表写「vN_list 同步」，逐票查询写「<level> 查询」。
    v6_picker: "v6_query 查询",
    meizu_picker: "v6_query 查询",
    picker: "v6_query 查询",
    picker_query: "v6_query 查询",
    pending_picker: "v6_query 查询",
    v6_query: "v6_query 查询",
    v6_refresh: "v6_refresh 查询",
    account_detail: "v5_query 查询",
    v5_query: "v5_query 查询",
    account_list: "v5_list 同步",
    v5_list: "v5_list 同步",
    v3_list: "v3_list 同步",
    v6_list: "v6_list 同步",
    jd_order_history: "查询京东订单轨迹",
    jd_receiving: "查询京东物流收件列表",
    jd_staff: "查询京东快递员",
    jd_sign_photo: "查询京东签收图",
    jd_sign_download: "下载京东签收图",
    jd_sign_save: "保存京东签收图",
    cainiao: "cainiao",
    jingdong: "jingdong",
    shunfeng: "sfexpress",
    sfexpress: "sfexpress",
    douyin: "douyin",
    cainiao_h5: "cn_h5 查询",
    cn_h5: "cn_h5 查询",
    jingdong_h5: "jd_h5 查询",
    jd_sync_queue: "等待网页同步",
    jd_sync_session: "确认京东会话",
    jd_sync_viewport: "打开京东网页",
    jd_sync_orders: "读取京东订单",
    jd_sync_document: "等待京东网页提交导航",
    jd_sync_load_failed: "京东网页导航失败",
    jd_sync_script: "执行京东网页脚本",
    jd_sync_unexpected_page: "京东网页停在其他页面",
    jd_sync_order_navigation: "等待京东订单列表",
    jd_sync_order_entry: "查找京东订单入口",
    jd_sync_order_cards: "解析京东订单卡片",
    jd_sync_detail: "读取京东物流详情",
    jd_sync_save: "保存京东同步结果",
    station_identity: "身份码设置",
    station_identity_entry: "打开身份码",
    query: "查询",
    sender: "寄件",
    station_identity_request: "请求身份码",
    station_identity_response: "读取身份码结果",
    platform_parcel_sync: "同步平台包裹",
    account_read: "读取平台账号",
    periodic_read: "读取后台刷新重试记录",
    periodic_write: "保存后台刷新重试记录",
    status: "核对登录状态",
    notify: "发送登录提醒",
    cancel: "撤下登录提醒",
    reconcile: "核对登录提醒",
    cabinet_open: "请求开柜",
    cloud_pdd_pull: "拉取拼多多云记录",
    cloud_pdd_commit: "保存拼多多云记录",
    cloud_pdd_publish: "发布拼多多同步结果",
    cloud_record_sync: "跨端同步",
    start: "启动",
    end: "结束",
    update: "更新",
    action: "处理按钮操作",
    style: "切换背景样式",
    jd_h5: "jd_h5 查询",
    kdniao_fallback: "kdniao 查询",
    pending_kdniao: "kdniao 查询",
    kdniao: "kdniao 查询",
    kuaidi100: "k100_h5 查询",
    kuaidi100_query: "k100_h5 查询",
    k100_h5: "k100_h5 查询",
    jt_h5: "jt_h5 查询",
    v2_query: "v2_query 查询",
    local: "v4_query 查询",
    moto_query: "v4_query 查询",
    pending_moto: "v4_query 查询",
    v4_query: "v4_query 查询",
    route: "v6_query 查询",
    fallback: "kdniao 查询",
    classify: "承运商识别",
    carrier_detect: "承运商识别",
    k100_autoCom: "承运商识别",
    auto_com_num: "承运商识别",
    worker_classify: "承运商识别",
    manual_query: "手动查询",
    manual_fallback: "手动查询兜底",
    manual_refresh: "在线补查",
    detail_refresh: "详情刷新",
    status_alignment: "状态对齐强刷",
    activation_identity: "Access Key 激活",
    credential_storage: "凭据存储",
    cache: "本地缓存",
    metadata: "增强元数据",
    preparation: "准备阶段",
    prune: "过期清理",
    validation: "数据校验",
    lease_wait: "等待刷新租约",
    notification_read: "通知读取",
    signing_hold: "签收卡挂起检查",
    notification_event: "单条通知",
    notifications: "通知发布",
    widget_timeline: "小组件时间线",
    widget_present: "小组件显示",
    manual_sources: "手动查件数据源",
    manual_source: "手动查件",
    pending_query: "待查件查询",
    none: "无",
    route_publish: "路由保存",
    primary_contest: "主数据源查询",
    web_timeline: "k100_h5 查询",
    jd: "京东 App",
    taobao: "淘宝 App",
    alipay: "支付宝 App",
    sf: "顺丰 App",
    callback: "结果回调",
    webview: "网页提取",
    webview_commit: "网页结果写入",
    detail_webview: "详情页运单提取",
    detail_webview_commit: "详情页运单写入",
    full_refresh: "完整同步",
    previous_detail_refresh: "等待上一轮详情刷新",
    forced_projection_after_full_refresh: "同步后运单提取",
    installation_identity: "本机身份",
    keychain: "本机凭据",
    state: "本地状态",
    ui_handler: "页面操作",
    // 2026-11-24 诊断日志：新增阶段。
    watch_page: "国际物流页",
    commit: "写入结果",
    code: "发送验证码",
    bind: "验证绑定",
    unbind: "解绑",
    login: "登录",
    recognition: "智能识别",
    credential_check: "Access Key 校验",
    carrier_table: "承运商表",
    fengchao_cabinets: "丰巢柜件",
    pdd_orders: "拼多多订单",
    pdd_pickup: "拼多多待取",
    cainiao_recipient: "菜鸟收件",
    cainiao_sender: "菜鸟寄件",
    online_recognition: "在线识别",
    vision_ocr: "文字识别",
    meal_recognition: "取餐码识别",
    screenshot: "截屏",
    text: "短信正文",
    refresh: "快递刷新",
    complete_activity: "完成实时活动",
    // Online recognition stages (2026-11-21).
    prompt: "提示词下载",
    image: "图片编码",
    request: "发送请求",
    response: "读取响应",
    provider_parse: "解析服务商响应",
    result_parse: "解析识别结果",
  } as Record<string, string>)[value] || value;
}

function providerText(value: string): string {
  return ({
    v6_picker: "v6_query",
    meizu_picker: "v6_query",
    cainiao: "cainiao",
    jingdong: "jingdong",
    shunfeng: "sfexpress",
    sfexpress: "sfexpress",
    douyin: "douyin",
    // 统一用词（2026-09-05）：包名就写 level 词；旧日志里的名字映过去。
    cainiao_h5: "cn_h5",
    jingdong_h5: "jd_h5",
    account: "v5_query",
    web: "cn_h5",
    local: "v4_query",
    moto: "v4_query",
    route: "v6_query",
    meizu: "v6_query",
    fallback: "kdniao",
    kdniao: "kdniao",
    kuaidi100: "k100_h5",
    kuaidi100_h5: "k100_h5",
    interface5: "v5_query",
    interface6: "v6_list",
    v3_list: "v3_list",
    none: "无",
  } as Record<string, string>)[value] || value;
}

function timelineProviderText(item: DiagnosticEntry): string | null {
  const provider = item.details.timelineProvider;
  if (!provider) return null;
  const value = providerText(provider);
  if (item.event === "manual.query.completed") return item.details.selectionScope === "query_response"
    ? `回包数据源 ${value}` : `选中数据源 ${value}`;
  if (
    item.event.startsWith("manual.source.") ||
    item.event.startsWith("detail.refresh.stage_") ||
    item.event.startsWith("refresh.stage.")
  ) return `查询数据源 ${value}`;
  if (
    item.event === "detail.refresh.started" ||
    item.event === "detail.refresh.committed" ||
    item.event === "detail.refresh.skipped"
  ) return `刷新前数据源 ${value}`;
  return `数据源 ${value}`;
}

function executionBoundaryText(value: string): string {
  return value === "host_budget" ? "宿主总预算" : "分阶段预算";
}

/** The flows a `diagnostic.flow.unfinished` line can name, in the words of their end lines (D4). */
const UNFINISHED_TITLES: Record<string, string> = {
  refresh: "快递同步",
  "detail.refresh": "详情刷新",
  "widget.run": "小组件运行",
  "order.projection": "京东运单提取",
  "notification.replay": "通知补发",
  "binding.code": "验证码发送",
  "binding.verify": "绑定验证",
  "cloud.sync": "云端同步",
  "cloud.pdd": "拼多多云记录同步",
  "cloud.parcel.metadata": "云端商品信息读取",
  "meal.sync": "取餐码同步",
  "platform.identity": "驿站身份码处理",
  "platform.parcel_sync": "平台包裹同步",
  "platform.cabinet": "丰巢开柜请求",
  "platform.parcel_detail": "快递详情资料补查",
  "platform.account.code": "平台验证码请求",
  "shortcut.screen": "快捷指令识别",
  "shortcut.query": "快捷指令查件",
  "shortcut.phone_tail": "手机尾号处理",
  "activity.parcel.operation": "包裹实时活动处理",
  "pickup.action": "待取操作",
  "recognition.online": "在线识别",
  "account.enhanced.operation": "三星增强请求",
  "binding.unbind": "解绑手机号",
  "app.startup": "应用启动",
  "home.query": "首页查件",
};

/** cloud.sync.* (D188): one event for every synchronized domain; the title names the domain. */
const CLOUD_DOMAIN_TITLES: Record<string, Record<string, string>> = {
  pdd: { completed: "拼多多云记录同步结束", failed: "拼多多云记录同步未完成", skipped: "拼多多云记录同步跳过" },
  parcel_metadata: { completed: "云端商品信息读取结束", failed: "云端商品信息读取未完成", skipped: "云端商品信息读取跳过" },
  meal_pickup: { completed: "取餐码同步结束", failed: "取餐码同步未完成", skipped: "取餐码同步跳过" },
  international: { completed: "国际物流同步结束", failed: "国际物流同步未完成", skipped: "国际物流同步跳过" },
  parcel_cloud: { completed: "快递云记录同步结束", failed: "快递云记录同步未完成", skipped: "快递云记录同步跳过" },
};

/**
 * The line's title. Some events carry several kinds of line, so their titles follow the line (D215): an alignment end
 * by its result, a skipped source or detail refresh by its reason, a cloud line by its domain, an online recognition by
 * whether it was the connection test (D229), and an unfinished-flow line by the flow it names.
 */
function eventTitle(item: DiagnosticEntry): string {
  const details = item.details;
  if (item.event === "alignment.completed") {
    // D170: a signed-frozen row never reaches an alignment flow, so there is no frozen alignment title.
    if (details.result === "failed") return "状态对齐强刷失败";
    // A background alignment can also stop after its request, when the row changed or left (stale_target, removed,
    // ownership_lost); only no_query means no source was asked.
    if (details.result === "skipped") return details.skipReason === "no_query" ? "状态对齐未请求数据源" : "状态对齐已跳过";
    if (details.result === "interrupted") return "状态对齐已中断";
    return "状态与头条对不上，已强制刷新";
  }
  // A pull that met this row's status-alignment refresh waited for it and shows its outcome (user 2026-10-02).
  if (item.event === "detail.refresh.skipped" && details.skipReason === "coalesced_detail_refresh") {
    return "详情下拉等待正在执行的刷新";
  }
  if (item.event === "detail.refresh.skipped" && details.skipReason &&
      ["interrupted", "stale_target", "lease_held", "removed", "ownership_lost"].includes(details.skipReason)) {
    return "详情刷新未执行";
  }
  if (item.event === "manual.source.skipped") {
    if (details.result === "cooldown" || details.skipReason === "cooldown") return "数据源冷却中，未查询";
    if (details.result === "unsupported_carrier") return "数据源不支持该承运商";
    return "数据源没有有效轨迹";
  }
  if (item.event === "refresh.stage.skipped" && (details.skipReason === "cooldown" || details.skipReason === "signed_frozen")) {
    return details.skipReason === "cooldown" ? "快递刷新阶段冷却中" : "已签收冻结，跳过刷新";
  }
  if (item.event.startsWith("cloud.sync.") && details.domain) {
    const title = CLOUD_DOMAIN_TITLES[details.domain]?.[item.event.slice("cloud.sync.".length)];
    if (title) return title;
  }
  if (item.event === "recognition.online.completed" && details.trigger === "connection_test") return "连接测试结束";
  if (item.event === "diagnostic.flow.unfinished" && details.unfinishedEvent) {
    return `上次未结束：${UNFINISHED_TITLES[details.unfinishedEvent] || details.unfinishedEvent}`;
  }
  // A line stored before D183 renamed the alignment flow keeps that event's own failure title. (Its signed-frozen
  // variant has not been written since 2026-11-16, beyond the log's seven days, so it is not kept; D170.)
  if (item.event === "detail.refresh.alignment" && details.result === "failed") return "状态对齐强刷失败";
  return EVENT_TITLES[item.event] || RETIRED_EVENT_TITLES[item.event] || item.event;
}

function reasonText(value: string, event?: string): string {
  if (event?.startsWith("activity.parcel.operation.")) {
    const label = ({
      missing: "系统列表未返回此卡片", ended: "实时活动已结束", duplicate: "清理重复卡片",
      active: "仍在运行", stale: "内容已过时", retained: "保留原卡片",
      unknown: "无法确认是否已移除", unsupported: "当前版本不支持确认移除",
    } as Record<string, string>)[value];
    if (label) return label;
  }
  const issue = /^(missing|type|blank|format|masked)_([a-zA-Z]+)$/.exec(value);
  if (issue) {
    const field = ({
      brand: "品牌", brandContext: "品牌线索", pickupCode: "取餐码或取件码", productName: "商品名", merchantName: "门店名",
      productSpec: "商品规格", waitTime: "预计取餐时间", itemCount: "商品件数", totalAmount: "实付金额",
      waybill: "运单号", pickupLocation: "取件地点", parcelCodeText: "取件码原文", pageText: "页面文字",
      showName: "片名", showDate: "放映日期", showStartTime: "开场时间", showEndTime: "结束时间",
      showAddress: "影院", hallName: "影厅", seatInfo: "座位", ticketCount: "票数", ticketCode: "取票码",
      reservationNo: "订单号", price: "票价", ticketStatus: "票务状态", dateRaw: "日期", trainNo: "车次",
      depStation: "出发站", arrStation: "到达站", seat: "座位", flightNo: "航班号",
    } as Record<string, string>)[issue[2]];
    const problem = ({ missing: "缺失", type: "类型不符", blank: "为空", format: "格式不符", masked: "已脱敏" } as Record<string, string>)[issue[1]];
    if (typeof field === "string") return field + problem;
  }
  return ({
    mobile_unbound: "未绑定收件手机号",
    web_login: "登录页",
    web_identity: "驿站身份码页",
    web_verification: "安全验证页",
    web_tracking: "物流详情页",
    web_orders: "订单页",
    web_account: "账号页",
    web_other: "其他官方页面",
    web_empty: "空白页",
    web_external: "外部页面",
    web_failure: "页面加载失败",
    invalid_shape: "返回结构不符",
    malformed_json: "返回内容不是有效的 JSON",
    duplicate_field: "返回字段重复",
    unexpected_field: "包含未定义的字段",
    missing_family: "缺少凭证类别",
    multiple_families: "同时返回多类凭证",
    empty_pickup: "取餐信息为空",
    no_tracks: "没有有效时间节点",
    status_unknown: "当前状态未知",
    latest_unknown: "最新节点状态无法识别",
    status_mismatch: "最新节点与当前状态不一致",
    missing_pickup: "缺少揽收证据",
    time_mismatch: "详情与列表最新时间不一致",
    sf_active: "顺丰件尚未进入终态",
    missing_source_time: "缺少来源时间基准",
    cache_read: "读取本地缓存",
    jd_order_page: "已生成京东订单物流链接",
    jd_login_missing: "没有可用的京东登录信息",
    jd_cooldown: "京东订单查询暂缓重试",
    jd_invalid_response: "京东订单响应无法解析",
    jd_refused: "京东拒绝订单查询",
    jd_request_failed: "京东订单查询未成功",
    jd_no_usable_messages: "京东没有返回可用的订单轨迹",
    jd_transport_failed: "京东订单请求未完成",
    jd_network: "京东请求未完成",
    jd_http: "京东返回 HTTP 错误",
    jd_empty_body: "京东响应内容为空",
    jd_invalid_shape: "京东返回的字段结构不符",
    jd_error_rejected: "京东返回错误标记",
    jd_success_rejected: "京东成功标记未通过校验",
    jd_code_rejected: "京东业务码未通过校验",
    jd_image_rejected: "签收图地址未通过校验",
    jd_image_type: "签收图格式不支持",
    jd_image_size: "签收图大小或尺寸不符合要求",
    jd_image_decode: "签收图解码失败",
    jd_empty: "未查到可用资料",
    list_pull: "列表下拉",
    detail_open: "打开详情",
    handle_upgrade: "旧版订单指纹已改为本机句柄",
    detail_pull: "详情下拉",
    status_alignment: "状态对齐强刷",
    status_ahead: "状态比头条新",
    headline_ahead: "头条比状态新",
    detail_behind: "详情与列表不一致",
    status_clock_unknown: "状态时间未知",
    signing_awaits_node: "签收卡等新节点",
    signed_frozen: "已签收冻结",
    aligned_after_query: "按件查询后已对齐",
    background: "后台刷新",
    foreground: "前台同步",
    account_list_only: "账号列表同步",
    available: "缓存有轨迹",
    empty: "缓存无轨迹",
    account_record_missing: "缺少账号详情记录",
    background_host_webview_disabled: "后台宿主不允许网页提取",
    coalesced_detail_refresh: "详情刷新已在执行",
    refreshed: "已更新",
    unchanged: "没有变化",
    no_changes: "没有变化",
    input_unavailable: "无法读取截屏输入",
    deadline_exhausted: "刷新预算已用尽",
    home_projection: "首页提取运单号",
    not_foreground: "不在前台",
    confirmed_empty: "已确认空页",
    evaluation_exhausted: "已达到页面提取次数上限",
    load_failed: "页面加载失败",
    no_result: "没有可写入的新结果",
    no_timed_tracks: "没有提取到有效时间轨迹",
    not_due: "尚未到刷新时间",
    not_eligible: "当前快递不满足提取条件",
    route_missing: "没有菜鸟详情路由",
    route_pointer_missing: "快递记录没有菜鸟路由标记",
    route_unavailable: "菜鸟详情路由缺失、失效或不可读",
    route_untrusted: "菜鸟详情路由不可信",
    state_changed: "状态已被其他刷新更新",
    timed_tracks: "已提取有效轨迹",
    waybill_missing: "缺少运单号",
    // 2026-11-12 诊断日志统一：结果与原因也用书面词（与 Pipi 结果表同词），不再露出原始键。
    succeeded: "成功",
    success: "成功",
    failed: "失败",
    timeout: "超时",
    skipped: "已跳过",
    started: "已开始",
    completed: "已完成",
    pending: "等待中",
    pending_retry: "等待重试",
    partial: "部分结果",
    unavailable: "不可用",
    rejected: "已拒绝",
    expired: "已失效",
    verification: "需要完成平台验证",
    changed: "状态已变更",
    stale: "记录已变更",
    accepted: "请求已受理",
    unconfirmed: "结果未确认",
    retained: "已保留，等待重试",
    awaiting_phone_tail: "等待输入手机号尾号",
    local: "应用内展示",
    app: "已打开对应应用",
    login: "进入登录页",
    manual: "手动",
    pull: "下拉刷新",
    observe: "自动",
    station_identity_taobao: "淘宝身份码",
    station_identity_outbound: "菜鸟出库码",
    station_identity_pdd: "拼多多身份码",
    complete: "完整结果",
    committed: "已写入",
    cancelled: "已取消",
    busy: "正在处理",
    foreign_package: "属于其他包裹",
    stored: "已保存",
    omitted: "本轮未返回",
    not_retained: "未保留",
    binding_unmatched: "没有匹配的绑定",
    cached: "已缓存",
    cache_loaded: "已读取缓存",
    cache_unavailable: "缓存不可用",
    applied: "已应用",
    attempted: "已尝试",
    settled: "已结束",
    split: "已拆分",
    installed: "已安装",
    install_rejected: "安装被拒绝",
    interrupted: "已中断",
    cooldown: "冷却中",
    inactive: "不在活动状态",
    lease_held: "刷新租约被占用",
    reserved_elsewhere: "已被其他刷新占用",
    ownership_lost: "失去刷新所有权",
    nothing_due: "没有到期任务",
    not_app_host: "不在主应用中",
    carrier_pending: "承运商尚未识别",
    already_projected: "已有运单号",
    no_eligible_orders: "没有可提取的订单",
    native_pending: "等待系统处理",
    late_ignored: "迟到结果已忽略",
    invalid_url: "地址无效",
    invalid_payload: "数据无效",
    identity_unavailable: "本机身份不可用",
    generation_conflict: "版本冲突",
    ambiguous: "无法确定",
    query_failed: "查询失败",
    save_failed: "保存失败",
    cleanup_failed: "清理失败",
    recognition_reset_failed: "识别记录重置失败",
    migration_failed: "迁移失败",
    durable_write_failed: "持久化写入失败",
    durable_heal_failed: "持久化修复失败",
    durable_and_mirrors: "已写入主副本与镜像",
    durable_only: "仅写入主副本",
    probe_failed: "检测失败",
    awaiting_status_alignment: "等待状态对齐",
    awaiting_newer_node: "等待新节点",
    hold_released: "按当前头条放行",
    retired_not_signed: "已不是签收，作废",
    retired_not_shown: "接手的行不显示，作废",
    retired_signing_posted: "接手的行已发过签收卡，作废",
    event_gone: "通知已被其他进程处理",
    row_unreadable: "这一行读取失败，已跳过",
    active_notification_replay: "通知补发正在执行",
    active_cross_runtime_refresh: "其他进程正在刷新",
    acknowledgement_unknown: "确认结果未知",
    recent_state: "数据仍是最新",
    timed_out: "已超时",
    budget_exhausted: "预算已用尽",
    opened: "已打开",
    no_handler: "没有可打开的 App",
    open_failed: "打开失败",
    active: "前台",
    automatic: "自动",
    identity_projection: "运单号提取",
    product_image: "商品图",
    source_policy: "按来源规则",
    foreground_sync: "前台同步",
    deadline: "截止时间",
    removed: "已从列表移除",
    small: "小尺寸",
    medium: "中尺寸",
    unsupported: "不支持的尺寸",
    dom: "页面 DOM",
    dom_modal: "弹层 DOM",
    data_array: "页面数据",
    script: "页面脚本",
    vue: "Vue 数据",
    diagnostic: "诊断探针",
    invalid_time: "时间无效",
    none: "无",
    // Access Key 保存、读取与取餐码同步跳过（2026-11-21）。
    new_key: "此前未保存 Access Key",
    same_key: "与原 Access Key 相同",
    different_key: "替换了原 Access Key",
    absent: "本机脚本没有保存记录",
    invalid: "保存记录无法识别",
    keychain_read_failed: "钥匙串读取失败",
    legacy_record_unreadable: "旧授权记录无法读取",
    legacy_record_invalid: "旧授权记录无效",
    no_access_key: "没有可用的 Access Key",
    access_key_rejected: "Access Key 不可用于同步",
    missing_pickup_code: "在线未返回取餐码，已转本地识别",
    no_meal_rules: "没有可用的取餐规则",
    // Online recognition attempt (2026-11-21).
    connection_test: "测试连接",
    shortcut: "快捷指令识别",
    no_match: "识别结果不符",
    empty_result: "在线未返回任何业务",
    unsupported_family: "截图快捷指令不支持该业务",
    online_deadline: "已超过在线识别时限",
    capture_unavailable: "没有可用的转发凭据",
    takeout_excluded_page: "命中外卖页面排除规则",
    takeout_platform_missing: "缺少美团或淘宝标识",
    takeout_platform_conflict: "同时出现美团和淘宝标识",
    taxi_plate_missing: "未找到有效车牌",
    taxi_plate_conflict: "出现多个不同车牌",
    taxi_excluded_page: "含有其他业务的凭证或平台标识",
    taxi_trip_context_missing: "缺少行程信息和有效预计时间",
    taxi_missing_eta: "行程缺少有效预计时间",
    taxi_invalid_time: "行程时间无效",
    express_invalid_waybill: "运单号不可用",
    express_code_mismatch: "取件码原文无法核对",
    pickup_scope_unavailable: "没有可用的取餐账号",
    pickup_scope_changed: "取餐账号已变化",
    pickup_rejected: "取餐信息未通过本地规则校验",
    luckin_draft_requires_pickup: "瑞幸补扫需要取餐结果",
    luckin_draft_mismatch: "瑞幸补扫未匹配到唯一订单",
    image_unavailable: "测试图片不可用",
    configuration: "在线识别配置不可用",
    // 2026-11-24 诊断日志：新增结果与原因。
    forced: "已强制刷新",
    no_query: "未请求数据源",
    stale_target: "目标已变更",
    empty_timeline_hidden: "空轨迹已隐藏",
    not_running: "实时活动未运行",
    dismissed: "卡片已移除",
    retention_elapsed: "保留期已过",
    lookup_failed: "查询实时活动状态失败",
    survivor_unavailable: "无法确认保留卡片仍在运行",
    outdated_shortcut: "快捷指令需要更新",
    // The Shortcut screen and text recognition results (shortcut.screen, G-MED-21).
    luckin_rescan: "瑞幸二次识别",
    // Other written words the page used to show raw (G-MED-21).
    meal: "取餐码",
    aligned: "已对齐",
    lagging: "落后于当前轨迹",
    parse_failed: "解析失败",
    write_failed: "写入失败",
    enhancement_active: "增强模式进行中",
    enhancement_inactive: "增强模式未启用",
    enhanced_cainiao_fallback: "三星增强兜底轨迹",
    closed_from_activity: "从实时活动收起",
    closed_after_grace: "宽限期后收起",
    manual_rescan_required: "需手动二次识别",
    automatic_rescan_requested: "已请求自动二次识别",
    meal_saved: "已保存取餐码",
    pickup_saved: "已保存取件码",
    handoff_saved: "已保存寄件码",
    lookup_staged: "运单待确认",
    waybill_recognized: "已识别运单号",
    phone_tail_rejected: "手机尾号不正确",
    already_listed: "已在列表中",
    pickup_save_failed: "取件码保存失败",
    invalid_input: "输入无效",
    logout: "已退出登录",
    enhancement_unavailable: "增强模式远端解绑未完成",
    held: "等待承运商识别",
    notified: "已通知",
    suppressed: "未通知",
    first_seen: "首次出现",
    retention_hidden: "已隐藏",
    attached: "已挂靠其他快递",
    no_item_order: "无商品订单",
    channel_off: "通知已关闭",
    signing_superseded: "已被更新的签收卡取代",
    signing_queued: "同一签收卡已在排队",
    reloaded: "已读取其他进程的更新",
    reconciled: "已对齐实时活动",
    shortcut_lookup: "有待处理的快捷指令",
    loaded: "已读取",
    closed: "已关闭",
    throttled: "两分钟内已同步",
    shown: "已显示",
    scheduled: "已安排",
    added: "新出现",
    saved: "已保存",
    unreachable: "无法连接",
    user: "用户操作",
    superseded: "新的测试开始",
    settings_saved: "设置已保存",
    page_closed: "页面已关闭",
  } as Record<string, string>)[value] || value;
}

/** errorCategory 与 Pipi 诊断日志的错误分类表同词（2026-11-12）；iOS 独有的分类另外补上。 */
function errorText(value: string): string {
  return ({
    cancelled: "操作取消",
    timeout: "请求超时",
    authorization: "认证或权限失败",
    rate_limited: "请求频率受限",
    service: "上游服务失败",
    upstream: "上游服务失败",
    protocol: "返回协议异常",
    validation: "输入或数据校验失败",
    network: "网络连接失败",
    storage: "本地存储失败",
    no_result: "没有有效结果",
    removed: "快递已从列表移除",
    state_changed: "状态已被其他刷新更新",
    unknown: "未知错误",
  } as Record<string, string>)[value] || reasonText(value);
}

/** 旧日志（2026-09-05 统一用词前）的布尔键还要能读出来。 */
function legacyBool(
  details: DiagnosticDetails,
  key: keyof DiagnosticDetails,
  legacyKey: string,
): boolean | null {
  const current = details[key];
  if (typeof current === "boolean") return current;
  const legacy = (details as Record<string, unknown>)[legacyKey];
  return typeof legacy === "boolean" ? legacy : null;
}

function bindingsCount(details: DiagnosticDetails): number | null {
  if (details.v5Bindings != null) return details.v5Bindings;
  const legacy = (details as Record<string, unknown>).interface5Bindings;
  return typeof legacy === "number" ? legacy : null;
}

/**
 * recognition.online.* (2026-11-21): the configured provider, protocol and model, the request number, the exchange
 * phase that stopped, what ended the request, and the attempt and request budgets.
 */
function recognitionParts(item: DiagnosticEntry): Array<string | null> {
  if (!item.event.startsWith("recognition.online.")) return [];
  const details = item.details;
  const family = details.onlineFamily && ({
    pickup: "取餐", express: "快递", takeout: "外卖", taxi: "打车", movie: "电影", train: "火车",
    flight: "航班", none: "无", multiple: "多种业务",
  })[details.onlineFamily];
  const headers = details.responseHeadersAfterMs;
  const body = details.responseBodyAfterMs;
  const processing = details.providerProcessingMs;
  const provider = details.onlineProvider
    ? ({ openai: "OpenAI", gemini: "Gemini", compatible: "OpenAI-Compat" } as Record<string, string>)[details.onlineProvider]
    : undefined;
  const protocol = details.onlineProtocol
    ? ({ responses: "Responses", chat_completions: "Chat Completions", gemini: "Gemini" } as Record<string, string>)[
      details.onlineProtocol]
    : undefined;
  const phase = details.requestPhase
    ? ({ request: "等待响应", response_body: "读取响应内容", response_complete: "响应已读完" } as Record<string, string>)[
      details.requestPhase]
    : undefined;
  const origin = details.timeoutOrigin
    ? ({
      timeout_signal: "请求超时",
      parent_signal: "操作取消",
      native_timeout: "系统请求超时",
      native_abort: "系统中止请求",
      deadline_after_headers: "收到响应头后到达截止时间",
      deadline_after_body: "读完响应后到达截止时间",
      deadline_after_error: "出错后到达截止时间",
    } as Record<string, string>)[details.timeoutOrigin]
    : undefined;
  return [
    provider ? `服务商 ${provider}` : null,
    protocol ? `协议 ${protocol}` : null,
    family ? `在线业务 ${family}` : null,
    details.onlineMissReason ? `未命中原因 ${reasonText(details.onlineMissReason)}` : null,
    details.onlineModel ? `模型 ${details.onlineModel}` : null,
    details.onlineFormat != null ? `输出格式 ${details.onlineFormat}` : null,
    details.reasoningEffort != null ? `推理强度 ${details.reasoningEffort}` : null,
    details.serviceTier != null ? `服务等级 ${details.serviceTier}` : null,
    details.requestBuildMs != null ? `构造请求 ${details.requestBuildMs} ms` : null,
    details.fetchDispatchMs != null ? `同步发起请求 ${details.fetchDispatchMs} ms` : null,
    headers != null ? `收到响应头 ${headers} ms` : null,
    headers != null && processing != null && headers >= processing ? `响应头前其余耗时 ${headers - processing} ms` : null,
    details.responseFirstChunkAfterMs != null ? `读到首块数据 ${details.responseFirstChunkAfterMs} ms` : null,
    headers != null && body != null && body >= headers ? `读取响应内容 ${body - headers} ms` : null,
    details.providerProcessingMs != null ? `服务端处理毫秒数 ${details.providerProcessingMs}` : null,
    details.inputTokens != null ? `输入 Token ${details.inputTokens}` : null,
    details.cachedTokens != null ? `缓存命中 Token ${details.cachedTokens}` : null,
    details.outputTokens != null ? `输出 Token ${details.outputTokens}` : null,
    details.reasoningTokens != null ? `推理 Token ${details.reasoningTokens}` : null,
    details.promptChars != null ? `提示词字符数 ${details.promptChars}` : null,
    details.imageBytes != null ? `图片字节数 ${details.imageBytes}` : null,
    details.imageWidth != null ? `图片宽度 ${details.imageWidth}` : null,
    details.imageHeight != null ? `图片高度 ${details.imageHeight}` : null,
    details.requestBytes != null ? `请求字节数 ${details.requestBytes}` : null,
    details.attempt === 2 ? "第 2 次请求（关闭思考重试）" : details.attempt === 1 ? "第 1 次请求" : null,
    phase ? `请求阶段 ${phase}` : null,
    origin ? `中止原因 ${origin}` : null,
    details.budgetMs != null ? `总预算 ${details.budgetMs} ms` : null,
    details.requestBudgetMs != null ? `请求预算 ${details.requestBudgetMs} ms` : null,
  ];
}

/** D158: a refresh's phases, folded into its end line. */
function phaseParts(details: DiagnosticDetails): Array<string | null> {
  return [
    details.preparationMs != null ? `准备 ${details.preparationMs} ms` : null,
    details.queueMs != null ? `排队 ${details.queueMs} ms` : null,
    details.accountMs != null ? `账号阶段 ${details.accountMs} ms` : null,
    details.accountHttpMs != null ? `账号请求 ${details.accountHttpMs} ms` : null,
    details.retryMs != null ? `重试 ${details.retryMs} ms` : null,
    details.firstUpdateMs != null ? `首轮可见更新 ${details.firstUpdateMs} ms` : null,
    details.accountSucceeded != null ? `账号列表${details.accountSucceeded ? "已完成" : "未完成"}` : null,
    details.accountContinued === false ? "账号阶段后未继续" : null,
    details.enrichmentMs != null ? `逐票补充 ${details.enrichmentMs} ms` : null,
    details.enrichmentAttempted != null ? `逐票尝试 ${details.enrichmentAttempted}` : null,
    details.enrichmentSucceeded != null ? `逐票成功 ${details.enrichmentSucceeded}` : null,
    details.enrichmentFailed != null ? `逐票失败 ${details.enrichmentFailed}` : null,
    details.ownerWaitMs != null ? `共享刷新等待 ${details.ownerWaitMs} ms` : null,
    details.checkpointMs != null ? `提交耗时 ${details.checkpointMs} ms` : null,
    details.publicationBudgetLeftMs != null ? `发布余量 ${details.publicationBudgetLeftMs} ms` : null,
    details.snapshotReused != null ? `${details.snapshotReused ? "复用" : "重读"}已备快照` : null,
    details.cacheLookupMs != null ? `缓存查找 ${details.cacheLookupMs} ms` : null,
    details.decodeMs != null ? `解码 ${details.decodeMs} ms` : null,
    details.networkMs != null ? `网络下载 ${details.networkMs} ms` : null,
    details.scrollSettleUpdates != null ? `滚动落定提交 ${details.scrollSettleUpdates} 次` : null,
    details.finalizationMs != null ? `收尾 ${details.finalizationMs} ms` : null,
    // D201: the cloud PDD read inside the refresh.
    details.cloudPddRecords != null ? `拼多多云记录 ${details.cloudPddRecords} 条` : null,
    details.cloudPddChanged != null ? `拼多多云记录${details.cloudPddChanged ? "已写入" : "无变化"}` : null,
  ];
}

/** D181: the candidate map of a selection line, one part per package. */
function candidateParts(map: string | undefined): string[] {
  if (!map) return [];
  return map.split(",").map((fragment) => {
    const [provider, state, count, completeness, gate, lag] = fragment.split(":");
    const lagText = !lag || lag === "0" ? "" : ` · ${lag.startsWith("a") ? "新" : "旧"} ${lag.slice(1)} 分钟`;
    return `候选 ${providerText(provider || "")} ${({ selected: "已选", available: "有轨迹", empty: "无轨迹" } as
      Record<string, string>)[state || ""] || state} ${count} 条 ${completeness === "full" ? "完整" : "不完整"}${
      gate && gate !== "ok" ? ` · ${reasonText(gate)}` : ""}${lagText}`;
  });
}

/**
 * An online recognition that returned no supported fields is not the express cache's 缓存无轨迹. The Access Key
 * save results name the restore only for that event: refresh.stage.failed also writes `write_failed`.
 */
function resultText(item: DiagnosticEntry, result: string): string {
  if (item.event === "platform.web.navigation") {
    if (result === "received") return item.details.redirectPresent ? "重定向" : "已访问";
    if (result === "retry") return "重复跳转汇总";
    if (result === "complete") return "已关闭";
    if (result === "failed") return "加载失败";
  }
  if (item.event === "detail.external.routes") {
    const label = ({
      cached: "缓存命中", ready: "已获取应用链接", links_missing: "来源未提供应用链接",
      links_rejected: "应用链接未通过校验", record_missing: "列表中未找到该运单",
      provider_mismatch: "来源不匹配", carrier_mismatch: "承运商不匹配",
      binding_mismatch: "绑定号码不匹配", stale_target: "运单或绑定已变更",
    } as Record<string, string>)[result];
    if (label) return label;
  }
  if (result === "empty" && item.event === "recognition.ocr.completed") return "未读到文字";
  if (result === "empty" && item.event === "recognition.meal.completed") return "未识别到取餐码";
  if (result === "empty" && item.event.startsWith("recognition.online.")) return "未识别到有效信息";
  if (item.event === "settings.changed" && (result === "online" || result === "local")) {
    return result === "online" ? "在线识别" : "本地识别";
  }
  if (item.event === "gateway.credential.checked" && result === "accepted") return "校验通过";
  if (item.event === "platform.account.changed" && result === "login") return "已登录";
  if (item.event === "gateway.credential.save_failed") {
    const label = ({ write_failed: "写入失败，已恢复原记录", restore_failed: "写入失败且原记录未能恢复" } as
      Record<string, string>)[result];
    if (label) return label;
  }
  return reasonText(result, item.event);
}

function detailsText(item: DiagnosticEntry): string {
  const details = item.details;
  const hasSource = Boolean(
    details.requestedSource ||
    details.handlerSource ||
    details.source ||
    details.activeSource ||
    details.baseActiveSource,
  );
  const parts = [
    details.runtimeHost ? `运行宿主 ${({ app: "主应用", widget: "小组件", app_intent: "App Intent",
      shortcut: "快捷指令" } as Record<string, string>)[details.runtimeHost] || details.runtimeHost}` : null,
    details.ageMs != null ? `已过 ${Math.round(details.ageMs / 60_000)} 分钟` : null,
    // D6: business times are ages at the line's time; the compared ones read in minutes.
    details.statusEventAgeMs != null ? `状态时间 ${Math.round(details.statusEventAgeMs / 60_000)} 分钟前` : null,
    details.headlineAgeMs != null ? `头条时间 ${Math.round(details.headlineAgeMs / 60_000)} 分钟前` : null,
    details.detailAgeMs != null ? `详情最新 ${Math.round(details.detailAgeMs / 60_000)} 分钟前` : null,
    details.pushOrigin === "app_local" ? "本地通知" : null,
    details.senderRole ? "寄件" : null,
    details.signedFrozen ? "已签收冻结" : null,
    details.detailStatusSemantic && item.event.startsWith("express.row.")
      ? `详情状态 ${details.detailStatusSemantic}` : null,
    details.localOnly ? "仅本机" : null,
    details.changed != null ? `${details.changed ? "有" : "无"}新变化` : null,
    details.cancelReason ? `取消原因 ${reasonText(details.cancelReason)}` : null,
    details.lockScreenStyle
      ? `锁屏样式 ${({ dynamic: "动态", black: "黑色", white: "白色" } as Record<string, string>)[details.lockScreenStyle]}` : null,
    details.mealRulesResult
      ? `取餐规则${({ accepted: "已接受", rejected: "未接受", absent: "未提供" } as Record<string, string>)[details.mealRulesResult]}` : null,
    details.sqliteOpenAvailable != null ? `SQLite ${details.sqliteOpenAvailable ? "可用" : "不可用"}` : null,
    details.sharedFilesAvailable != null ? `共享文件${details.sharedFilesAvailable ? "可用" : "不可用"}` : null,
    details.hotlineMatchesExpected != null ? `客服电话校验${details.hotlineMatchesExpected ? "通过" : "未通过"}` : null,
    details.carrierRefreshRemainingMs != null ? `承运商表 ${Math.ceil(details.carrierRefreshRemainingMs / 60_000)} 分钟后更新` : null,
    details.waitTimeoutOrigin ? `等待结束原因 ${reasonText(details.waitTimeoutOrigin)}` : null,
    details.waitElapsedMs != null ? `等待 ${details.waitElapsedMs} ms` : null,
    details.deadlineLagMs != null ? `截止延迟 ${details.deadlineLagMs} ms` : null,
    details.clientBuild != null ? `构建 ${details.clientBuild}` : null,
    details.trigger ? `触发 ${reasonText(details.trigger, item.event)}` : null,
    // D226, D228 (owner 2026-11-21 「保留用词合同，只改页面显示（推荐）」): the common reason, link and phase keys read on the
    // page; `level` is the chain level, not the line's level.
    details.interface ? `接口 ${details.interface}` : null,
    details.level ? `链路级别 ${details.level}` : null,
    details.statusSemantic && !item.event.startsWith("express.row.") ? `状态 ${details.statusSemantic}` : null,
    details.k100State ? `快递 100 状态码 ${details.k100State === "missing" ? "未知" : details.k100State}` +
      ` · ${details.k100StatusSemantic} · ${details.k100Selected == null ? "查询返回" : details.k100Selected ? "已选中" : "未选中"}` : null,
    details.gateReason ? `${item.event === "platform.web.navigation" ? "页面" : "闸门"} ${reasonText(details.gateReason)}` : null,
    details.cooldownReason ? `冷却原因 ${reasonText(details.cooldownReason)}` : null,
    details.cooldownRemainingMs != null ? `冷却剩余 ${Math.ceil(details.cooldownRemainingMs / 1000)} 秒` : null,
    details.providerNextDueInMs != null ? `${Math.ceil(details.providerNextDueInMs / 60_000)} 分钟后可再查` : null,
    details.selectionReason ? `选包原因 ${reasonText(details.selectionReason)}` : null,
    details.statusProvider ? `状态来源 ${providerText(details.statusProvider)}` : null,
    details.headlineProvider ? `头条来源 ${providerText(details.headlineProvider)}` : null,
    details.latestEventAgeMs != null ? `最新事件 ${Math.round(details.latestEventAgeMs / 60_000)} 分钟前` : null,
    details.feedEventAgeMs != null ? `来源最新 ${Math.round(details.feedEventAgeMs / 60_000)} 分钟前` : null,
    // D226: further keys read on the page rather than only in the copied text.
    details.historyProvider ? `历史来源 ${providerText(details.historyProvider)}` : null,
    details.latestTrackSemantic ? `最新节点状态 ${details.latestTrackSemantic}` : null,
    details.structuredStatus != null ? `状态${details.structuredStatus ? "为结构化状态" : "非结构化状态"}` : null,
    details.latestTrackAgeMs != null ? `最新节点 ${Math.round(details.latestTrackAgeMs / 60_000)} 分钟前` : null,
    details.listEventAgeMs != null ? `列表事件 ${Math.round(details.listEventAgeMs / 60_000)} 分钟前` : null,
    details.providerLastAttemptAgeMs != null
      ? `上次查询 ${Math.round(details.providerLastAttemptAgeMs / 60_000)} 分钟前` : null,
    details.hasPickup != null ? `${details.hasPickup ? "有" : "无"}揽收节点` : null,
    details.foreignPackage ? "属于其他包裹" : null,
    details.takeoverReason === "waybill_reuse" ? "运单号被重用" : null,
    details.fromProvider && details.toProvider ? `归属 ${details.fromProvider} → ${details.toProvider}` : null,
    details.projectionReason
      ? `打开原因 ${({ timeline_reopen: "补轨迹", forced: "同步后提取", scheduled: "按计划" } as Record<string, string>)[
        details.projectionReason] || details.projectionReason}` : null,
    details.jdPage ? `京东页面 ${({ jd_login: "登录页", jd_account: "账号页", jd_orders: "订单页", jd_other: "其他京东页",
      web_other: "其他网页", error_page: "错误页", local_page: "本地页", other: "其他" } as Record<string, string>)[
      details.jdPage] || details.jdPage}` : null,
    details.riskControlSeen ? "遇到风控" : null,
    details.viewportHosted != null ? `网页视口${details.viewportHosted ? "已挂载" : "未挂载"}` : null,
    details.upstreamCode != null ? `上游代码 ${details.upstreamCode}` : null,
    details.valueKind ? `回包值类型 ${details.valueKind}` : null,
    details.enhancedMode != null ? `增强模式${details.enhancedMode ? "开启" : "关闭"}` : null,
    details.realWaybillCount != null ? `真实运单 ${details.realWaybillCount}` : null,
    details.productImageCount != null ? `商品图 ${details.productImageCount}` : null,
    details.requestedParcelCount != null ? `请求菜鸟 ${details.requestedParcelCount}` : null,
    details.matchedParcelCount != null ? `命中菜鸟 ${details.matchedParcelCount}` : null,
    details.parcelEventCount != null ? `菜鸟事件 ${details.parcelEventCount}` : null,
    details.cainiaoSamsungCount != null ? `三星接管 ${details.cainiaoSamsungCount}` : null,
    details.cainiaoXiaomiFallbackCount != null ? `回小米 ${details.cainiaoXiaomiFallbackCount}` : null,
    details.cainiaoDetailBehindForcedCount != null ? `详情落后强刷 ${details.cainiaoDetailBehindForcedCount}` : null,
    details.cainiaoOtherFollowupCount != null ? `其他原因单查 ${details.cainiaoOtherFollowupCount}` : null,
    details.blockedMs != null ? `等待其他刷新 ${details.blockedMs} ms` : null,
    details.scriptVersion ? `脚本版本 ${details.scriptVersion}` : null,
    ...phaseParts(details),
    ...candidateParts(details.candidateMap),
    details.alignmentAttempts != null ? `已用强刷 ${details.alignmentAttempts}/3` : null,
    details.attemptCounted === false ? "本次未计入强刷次数" : null,
    details.nextAttemptInMs != null ? `${Math.ceil(details.nextAttemptInMs / 60_000)} 分钟后可再次强刷` : null,
    details.widgetSize ? `尺寸 ${reasonText(details.widgetSize)}` : null,
    details.widgetPhase ? `阶段 ${({ prepare: "准备", refresh: "刷新", render: "渲染", present: "提交显示" })[details.widgetPhase]}` : null,
    details.processMemoryMiB != null ? `进程占用 ${details.processMemoryMiB} MiB` : null,
    details.availableMemoryMiB != null ? `可用内存 ${details.availableMemoryMiB} MiB` : null,
    details.sincePreviousMs != null ? `距上次运行 ${Math.round(details.sincePreviousMs / 60_000)} 分钟` : null,
    details.refreshMs != null ? `刷新耗时 ${details.refreshMs} ms` : null,
    details.surface ? `实时活动 ${({ express_live: "快递取件码", handoff_live: "寄件码", pickup_live: "取餐码" } as
      Record<string, string>)[details.surface] || details.surface}` : null,
    details.hiddenRecords != null ? `隐藏 ${details.hiddenRecords}` : null,
    details.removedRecords != null ? `清理 ${details.removedRecords}` : null,
    details.pendingNotifications != null ? `待发通知 ${details.pendingNotifications}` : null,
    details.appliedRevision != null ? `界面版本 ${details.appliedRevision}` : null,
    ...recognitionParts(item),
    hasSource ? "统一通道" : null,
    details.waybillTail ? `运单尾号 ${details.waybillTail}` : null,
    details.etaSource ? `预计送达 ${details.etaSource}` : null,
    details.titleSource ? `商品名 ${details.titleSource}` : null,
    details.imageSource ? `商品图 ${details.imageSource}` : null,
    details.linkSource ? `外链 ${details.linkSource}` : null,
    details.sourceProvider
      ? `自动来源 ${details.sourceProvider}`
      : null,
    details.carrierCode ? `承运商 ${details.carrierCode}` : null,
    details.automatic != null
      ? details.automatic ? "自动件" : "手动件"
      : null,
    details.baseRevision != null ? `起始版本 ${details.baseRevision}` : null,
    details.revision != null ? `版本 ${details.revision}` : null,
    details.resultRevision != null ? `结果版本 ${details.resultRevision}` : null,
    bindingsCount(details) != null ? `绑定 ${bindingsCount(details)}` : null,
    details.attempted != null ? `${item.event === "platform.web.navigation" ? "次数" : "尝试"} ${details.attempted}` : null,
    details.succeeded != null ? `成功 ${details.succeeded}` : null,
    details.failed != null ? `失败 ${details.failed}` : null,
    details.candidateCount != null ? `缓存候选 ${details.candidateCount}` : null,
    details.availableCandidateCount != null ? `有轨迹候选 ${details.availableCandidateCount}` : null,
    details.captureComplete != null ? `来源标记${details.captureComplete ? "完整" : "不完整"}` : null,
    details.detailComplete != null ? `详情${details.detailComplete ? "完整" : "不完整"}` : null,
    details.incompleteReason ? `不完整原因 ${reasonText(details.incompleteReason)}` : null,
    (item.event === "detail.external.routes" || item.event === "detail.external.request_failed") &&
      (details.stage === "v5_list" || details.stage === "account_list") ? "缓存未命中" : null,
    details.appLinkFailures ?? null,
    details.rawRecords != null ? `原始记录 ${details.rawRecords}` : null,
    details.records == null ? null : item.event === "recognition.ocr.completed"
      ? `文字块 ${details.records}` : `有效记录 ${details.records}`,
    details.rejectedRecords != null ? `拒绝记录 ${details.rejectedRecords}` : null,
    details.orders != null ? `订单 ${details.orders}` : null,
    details.routableOrders != null ? `可提取订单 ${details.routableOrders}` : null,
    details.selected != null
      ? `本轮${details.selected ? "已选中" : "未选中"}`
      : null,
    details.routePointerPresent != null
      ? `路由标记${details.routePointerPresent ? "存在" : "缺失"}`
      : null,
    details.routeKind ? `路由类型 ${stageText(details.routeKind)}` : null,
    details.routePresent != null
      ? `路由${details.routePresent ? "可读取" : "不可读取"}`
      : null,
    details.routeTrusted != null
      ? `路由${details.routeTrusted ? "可信" : "不可信"}`
      : null,
    details.routeCaptured != null
      ? `路由${details.routeCaptured ? "已提取" : "未提取"}`
      : null,
    details.waybillPresent != null
      ? `运单号${details.waybillPresent ? "存在" : "缺失"}`
      : null,
    details.loadSettled != null
      ? `加载${details.loadSettled ? "已结束" : "未结束"}`
      : null,
    details.loadCompleted != null
      ? `页面${details.loadCompleted ? "加载成功" : "未加载成功"}`
      : null,
    details.mainPresent != null ? `页面主体${details.mainPresent ? "存在" : "缺失"}` : null,
    details.parsedScriptCount != null ? `已解析脚本 ${details.parsedScriptCount}` : null,
    details.lastParsedScript ? `末个脚本 ${details.lastParsedScript}` : null,
    details.vuePresent != null ? `Vue ${details.vuePresent ? "已加载" : "未加载"}` : null,
    details.jqueryPresent != null ? `jQuery ${details.jqueryPresent ? "已加载" : "未加载"}` : null,
    details.readyState
      ? `页面状态 ${({ loading: "加载中", interactive: "可交互", complete: "已加载" } as Record<string, string>)[details.readyState] || details.readyState}`
      : null,
    details.phoneChallengeVisible != null ? `手机验证${details.phoneChallengeVisible ? "显示" : "未显示"}` : null,
    details.locationNuMatches != null ? `页面运单${details.locationNuMatches ? "一致" : "不一致"}` : null,
    details.vmNumMatches != null ? `查询运单${details.vmNumMatches ? "一致" : "不一致"}` : null,
    details.lastQueriedNumMatches != null ? `查询${details.lastQueriedNumMatches ? "已发起" : "未发起"}` : null,
    details.vmLoading != null ? `查询${details.vmLoading ? "加载中" : "未在加载"}` : null,
    details.carrierSelected != null ? `承运商${details.carrierSelected ? "已选择" : "未选择"}` : null,
    details.carrierCandidateCount != null ? `承运商候选 ${details.carrierCandidateCount}` : null,
    details.allListsCount != null ? `页面全部行 ${details.allListsCount}` : null,
    details.listsCount != null ? `页面显示行 ${details.listsCount}` : null,
    details.queryErrorType != null ? `页面错误 ${details.queryErrorType ? errorText(details.queryErrorType) : "未报告"}` : null,
    details.rawExtractedCount != null ? `提取行 ${details.rawExtractedCount}` : null,
    details.firstTimePresent != null ? `首行时间${details.firstTimePresent ? "存在" : "缺失"}` : null,
    details.firstFtimePresent != null ? `首行 ftime ${details.firstFtimePresent ? "存在" : "缺失"}` : null,
    details.firstContextPresent != null ? `首行内容${details.firstContextPresent ? "存在" : "缺失"}` : null,
    details.firstRowOutcome ? `首行结果 ${reasonText(details.firstRowOutcome)}` : null,
    details.startupRecovery ? `启动恢复 ${reasonText(details.startupRecovery)}` : null,
    details.phoneTailIncluded != null ? `携带尾号 ${details.phoneTailIncluded ? "是" : "否"}` : null,
    details.phoneTailSource ? `尾号来源 ${({ none: "无", parcel: "本票", pdd_privacy: "拼多多隐私号", pdd_binding: "拼多多绑定账号",
      pipi_binding: "派派绑定账号" })[details.phoneTailSource] ?? "未知"}` : null,
    details.phoneTailRetryCount != null ? `尾号重试次数 ${details.phoneTailRetryCount}` : null,
    details.phoneVerificationAttempted != null ? `尾号验证${details.phoneVerificationAttempted ? "已尝试" : "未尝试"}` : null,
    details.timedTrackCount != null ? `页面有效轨迹 ${details.timedTrackCount}` : null,
    details.evaluationAttempts != null
      ? `提取尝试 ${details.evaluationAttempts}`
      : null,
    details.evaluationFailures != null
      ? `提取异常 ${details.evaluationFailures}`
      : null,
    details.extractionSource
      ? `提取来源 ${reasonText(details.extractionSource)}`
      : null,
    details.rawTrackCount != null
      ? `原始轨迹 ${details.rawTrackCount}`
      : null,
    details.validTrackCount != null
      ? `有效轨迹 ${details.validTrackCount}`
      : null,
    details.returnedTrackCount != null ? `回包轨迹 ${details.returnedTrackCount}` : null,
    details.displayedTrackCount != null ? `显示轨迹 ${details.displayedTrackCount}` : null,
    details.returnedTrackCount == null && details.displayedTrackCount == null && details.effectiveTrackCount != null
      ? `当前轨迹 ${details.effectiveTrackCount}`
      : null,
    details.detailEffectiveTrackCount != null
      ? `详情有效轨迹 ${details.detailEffectiveTrackCount}`
      : null,
    legacyBool(details, "v4QuerySupported", "motoSupported") != null
      ? `v4_query ${legacyBool(details, "v4QuerySupported", "motoSupported") ? "可查询" : "不可查询"}`
      : null,
    legacyBool(details, "v4QuerySucceeded", "motoSucceeded") != null
      ? `v4_query ${legacyBool(details, "v4QuerySucceeded", "motoSucceeded") ? "成功" : "未成功"}`
      : null,
    legacyBool(details, "k100H5Succeeded", "kuaidi100Succeeded") != null
      ? `k100_h5 ${legacyBool(details, "k100H5Succeeded", "kuaidi100Succeeded") ? "成功" : "未成功"}`
      : null,
    details.primarySuccessCount != null
      ? `主数据源成功 ${details.primarySuccessCount}`
      : null,
    details.kdniaoAttempted != null
      ? (details.kdniaoAttempted ? "已尝试 kdniao" : "未尝试 kdniao")
      : null,
    details.kdniaoSucceeded != null
      ? `kdniao ${details.kdniaoSucceeded ? "成功" : "未成功"}`
      : null,
    details.persisted != null
      ? `结果${details.persisted ? "已写入" : "未写入"}`
      : null,
    timelineProviderText(item),
    details.requestProvider ? `请求接口 ${providerText(details.requestProvider)}` : null,
    details.displayTimelineProvider ? `显示缓存 ${providerText(details.displayTimelineProvider)}` : null,
    details.finalTimelineProvider
      ? `列表数据源 ${providerText(details.finalTimelineProvider)}`
      : null,
    details.detailTimelineProvider
      ? `详情轨迹 ${providerText(details.detailTimelineProvider)}`
      : null,
    details.skipReason && item.event === "recognition.online.completed"
      ? `校验失败 ${reasonText(details.skipReason)}`
      : details.skipReason && item.event === "activity.parcel.operation.completed" && details.stage === "reconcile"
        ? `移除确认 ${reasonText(details.skipReason, item.event)}`
        : details.skipReason && details.skipReason !== details.onlineMissReason ? `跳过原因 ${reasonText(details.skipReason)}` : null,
    details.alignmentReason ? `对不上 ${reasonText(details.alignmentReason)}` : null,
    details.headlineAligned != null
      ? `头条${details.headlineAligned ? "已换成状态那一包的最新节点" : "未换"}`
      : null,
    details.exitReason ? `提取结果 ${reasonText(details.exitReason)}` : null,
    details.durationMs != null ? `耗时 ${details.durationMs} ms` : null,
    details.executionBoundary
      ? `执行边界 ${executionBoundaryText(details.executionBoundary)}`
      : null,
    details.result ? `结果 ${resultText(item, details.result)}` : null,
    details.stage ? `阶段 ${stageText(details.stage, item.event)}` : null,
    details.errorCategory ? `原因 ${errorText(details.errorCategory)}` : null,
    details.httpStatus != null ? `HTTP ${details.httpStatus}` : null,
    details.authRuntime ? `签名运行时 ${details.authRuntime}` : null,
    failureText(item),
    details.flowId ? `流程 ${details.flowId}` : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** D221: the kinds the page filters by (one set with Pipi's kinds where iOS has the feature). */
const CATEGORY_TITLES: ReadonlyArray<readonly [DiagnosticCategory | "all", string]> = [
  ["all", "全部"], ["express", "快递"], ["pickup", "取件"], ["platform", "平台与账号"], ["ocr", "识别"],
  ["cloud", "跨端同步"], ["notification", "通知"], ["app", "应用"],
];

export type DiagnosticGroup = { key: string; head: DiagnosticEntry; steps: DiagnosticEntry[]; category: DiagnosticCategory };

/**
 * D222: the lines of one flow fold into one card. `items` is newest first, so a flow's first line here is its newest
 * (normally its end line): the card shows it and its earlier lines are the steps. A line without a flow id stands alone.
 * The card's kind is its newest line's kind (D230).
 */
export function groupDiagnostics(items: readonly DiagnosticEntry[]): DiagnosticGroup[] {
  const groups: DiagnosticGroup[] = [];
  const byFlow = new Map<string, DiagnosticGroup>();
  for (const item of items) {
    const flowId = item.details.flowId;
    const existing = flowId ? byFlow.get(flowId) : undefined;
    if (existing) {
      existing.steps.push(item);
      continue;
    }
    const group = { key: item.id, head: item, steps: [], category: diagnosticCategory(item.event) };
    groups.push(group);
    if (flowId) byFlow.set(flowId, group);
  }
  return groups;
}

function levelColor(
  item: DiagnosticEntry,
): "systemRed" | "systemOrange" | "accentColor" {
  return item.level === "error"
    ? "systemRed"
    : item.level === "warning"
      ? "systemOrange"
      : "accentColor";
}

function EntryRow({ item, footer, showSeparator, separatorLeading = 28 }: {
  item: DiagnosticEntry;
  footer?: VirtualNode | null;
  showSeparator?: boolean;
  separatorLeading?: number;
}) {
  const details = detailsText(item);
  return (
    <HStack
      spacing={10}
      alignment="top"
      padding={{ vertical: 5 }}
      listRowSeparator="hidden"
      overlay={showSeparator ? {
        alignment: "bottom",
        content: <Divider padding={{ leading: separatorLeading }} />,
      } : undefined}
    >
      <Image
        systemName={
          item.level === "error"
            ? "xmark.circle.fill"
            : item.level === "warning"
              ? "exclamationmark.triangle.fill"
              : "circle.fill"
        }
        foregroundStyle={levelColor(item)}
        frame={{ width: 18 }}
      />
      <VStack alignment="leading" spacing={3} frame={{ maxWidth: "infinity", alignment: "leading" }}>
        <HStack spacing={8} frame={{ maxWidth: "infinity" }}>
          <Text font="subheadline" fontWeight="semibold">{eventTitle(item)}</Text>
          <Spacer />
          <Text font="caption" foregroundStyle="secondaryLabel" monospacedDigit>{timeText(item.at)}</Text>
        </HStack>
        {details ? (
          <Text font="footnote" lineSpacing={2} foregroundStyle="secondaryLabel">{details}</Text>
        ) : null}
        {footer ?? null}
      </VStack>
    </HStack>
  );
}

export function DiagnosticLogPage({ onCountChange }: {
  onCountChange: (count: number) => void;
}) {
  const [items, setItems] = useState<DiagnosticEntry[]>(peekRecentDiagnostics);
  const [snapshotLoaded, setSnapshotLoaded] = useState(
    () => hasLoadedDiagnosticsSnapshot() || items.length > 0,
  );
  const [notice, setNotice] = useState("");
  const [recording, setRecording] = useState(() => diagnosticsEnabled());
  const [category, setCategory] = useState<DiagnosticCategory | "all">("all");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const loadAbortRef = useRef<AbortController | null>(null);
  const allGroups = useMemo(() => groupDiagnostics(items), [items]);
  const groups = useMemo(
    () => (category === "all" ? allGroups : allGroups.filter((group) => group.category === category)),
    [allGroups, category],
  );

  function showItems(next: DiagnosticEntry[]) {
    setItems(next);
    onCountChange(next.length);
  }

  function cancelSnapshotLoad() {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }

  function reloadDiagnosticsOnAppear() {
    cancelSnapshotLoad();
    const immediate = peekRecentDiagnostics();
    if (immediate.length > 0) {
      showItems(immediate);
      setSnapshotLoaded(true);
    }
    setRecording(diagnosticsEnabled());
    const controller = new AbortController();
    loadAbortRef.current = controller;
    void readDiagnosticsSnapshot(controller.signal).then((loaded) => {
      if (controller.signal.aborted || loadAbortRef.current !== controller) return;
      loadAbortRef.current = null;
      setSnapshotLoaded(true);
      setRecording(diagnosticsEnabled());
      showItems(loaded);
    });
  }

  useEffect(() => () => cancelSnapshotLoad(), []);

  // The toolbar button calls this without awaiting it: a failed log read or prompt shows a notice instead of
  // ending the Scripting session (G-HIGH-17).
  async function actions() {
    try {
      await runAction();
    } catch {
      setNotice(ACTION_FAILED_TOAST);
    }
  }

  async function runAction() {
    // Open the menu immediately without awaiting disk flush or snapshot reads (I9-9); flush + disk read
    // run inside the Copy / Start handler after selection, while offering 清空日志 alongside 复制日志 so
    // entries written on disk by widgets, App Intents, or Shortcuts remain actionable (I8-8).
    const activeRecording = diagnosticsEnabled();
    setRecording(activeRecording);
    const recent = peekRecentDiagnostics();
    const menuItems = recent.length >= items.length ? recent : items;
    if (menuItems !== items) showItems(menuItems);
    const keys = ["toggle", "copy", "clear"] as const;
    const labels = {
      toggle: { label: activeRecording ? "停止记录" : "开始记录" },
      copy: { label: "复制日志" },
      clear: { label: "清空日志", destructive: true },
    } as const;
    const index = await Dialog.actionSheet({
      title: "诊断日志",
      message: "仅采集必要的诊断信息并保存在本机。",
      actions: keys.map((key) => labels[key]),
    });
    const action = index == null || index < 0 ? null : keys[index] ?? null;
    if (action === "toggle") {
      const next = !activeRecording;
      if (!setDiagnosticsEnabled(next)) {
        setNotice(SAVE_FAILED_TOAST);
        return;
      }
      setRecording(next);
      if (next) {
        // D40: the line that says from when this log holds evidence.
        writeDiagnostic("diagnostics.recording.started", { result: "started" });
        writeRuntimeCapabilities("app");
        await drainAppDiagnostics();
        const startedItems = await readDiagnosticsSnapshot();
        setSnapshotLoaded(true);
        showItems(startedItems);
      }
      setNotice(next ? "已开始记录" : "已停止记录");
    } else if (action === "copy") {
      await drainAppDiagnostics();
      const latestItems = await readDiagnosticsSnapshot();
      setSnapshotLoaded(true);
      showItems(latestItems);
      if (!latestItems.length) {
        setNotice("暂无可复制的日志");
        return;
      }
      // D225: the raw lines with a short summary above them (counts and enumerated words only).
      const result = await copyText(`${diagnosticSummaryText(latestItems)}\n${diagnosticText(latestItems)}`);
      setNotice(
        result === "copied"
          ? "日志已复制"
          : "日志复制失败，请稍后重试",
      );
    } else if (action === "clear") {
      await drainAppDiagnostics();
      const latestItems = await readDiagnosticsSnapshot();
      setSnapshotLoaded(true);
      showItems(latestItems);
      if (!latestItems.length) {
        setNotice("暂无日志");
        return;
      }
      const confirmed = await Dialog.confirm({
        title: "清空诊断日志",
        message: "清空后无法恢复。是否继续？",
        cancelLabel: "取消",
        confirmLabel: "清空",
      });
      if (!confirmed) return;
      try {
        clearDiagnostics();
        showItems([]);
        setSnapshotLoaded(true);
        setNotice("日志已清空");
      } catch {
        const fallbackItems = await readDiagnosticsSnapshot();
        setSnapshotLoaded(true);
        showItems(fallbackItems);
        setNotice("日志清空失败，请稍后重试");
      }
    }
  }

  return (
    <List
      navigationTitle="诊断日志"
      navigationBarTitleDisplayMode="inline"
      onAppear={() => {
        reloadDiagnosticsOnAppear();
      }}
      onDisappear={cancelSnapshotLoad}
      toast={transientToast(notice, setNotice)}
      toolbar={{
        topBarTrailing: (
          <Button
            title="更多操作"
            systemImage="ellipsis.circle"
            labelStyle="iconOnly"
            action={actions}
          />
        ),
      }}
    >
      {items.length ? (
        <Section listSectionMargins={0} listSectionSeparator="hidden">
          <ScrollView
            axes="horizontal"
            scrollIndicator="hidden"
            listRowInsets={{ top: 4, bottom: 8, leading: 20, trailing: 20 }}
            listRowBackground={<Rectangle fill="clear" />}
            listRowSeparator="hidden"
          >
            <HStack spacing={8}>
              {CATEGORY_TITLES.map(([value, title]) => {
                const selected = category === value;
                return (
                  <Button
                    key={value}
                    buttonStyle="plain"
                    accessibilityAddTraits={selected ? "isSelected" : undefined}
                    action={() => setCategory(value as DiagnosticCategory | "all")}
                  >
                    <Text
                      font="subheadline"
                      fontWeight={selected ? "semibold" : "regular"}
                      foregroundStyle={selected ? "white" : "secondaryLabel"}
                      padding={{ horizontal: 14, vertical: 7 }}
                      background={{
                        style: selected ? "accentColor" : "secondarySystemGroupedBackground",
                        shape: "capsule",
                      }}
                      contentShape="capsule"
                    >
                      {title}
                    </Text>
                  </Button>
                );
              })}
            </HStack>
          </ScrollView>
        </Section>
      ) : null}
      <Section
        footer={
          <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel">
            {"仅采集必要的诊断信息并保存在本机。无需调试时，建议保持关闭。"}
          </Text>
        }
      >
        {!groups.length ? (
          snapshotLoaded ? (
            <VStack
              spacing={8}
              padding={{ vertical: 28 }}
              frame={{ maxWidth: "infinity" }}
            >
              <Image
                systemName="doc.text.magnifyingglass"
                font={30}
                foregroundStyle="tertiaryLabel"
              />
              <Text font="subheadline" fontWeight="medium">暂无诊断日志</Text>
            </VStack>
          ) : null
        ) : (
          groups.flatMap((group, groupIndex) => {
            const open = expanded.has(group.key);
            const hasMoreGroups = groupIndex < groups.length - 1;
            const toggle = group.steps.length ? (
              <Button buttonStyle="plain" action={() => setExpanded((current) => {
                const next = new Set(current);
                if (next.has(group.key)) next.delete(group.key);
                else next.add(group.key);
                return next;
              })}>
                <Text font="caption" foregroundStyle="accentColor">
                  {open ? "收起步骤" : `展开 ${group.steps.length} 条步骤`}
                </Text>
              </Button>
            ) : null;
            return [
              <EntryRow key={group.key} item={group.head} footer={toggle}
                showSeparator={(open && group.steps.length > 0) || hasMoreGroups} />,
              ...(open ? group.steps.map((step, stepIndex) => (
                <HStack key={step.id} padding={{ leading: 28 }} listRowSeparator="hidden"
                  overlay={stepIndex < group.steps.length - 1 || hasMoreGroups ? {
                    alignment: "bottom",
                    content: <Divider padding={{ leading: 56 }} />,
                  } : undefined}>
                  <EntryRow item={step} />
                </HStack>
              )) : []),
            ];
          })
        )}
      </Section>
    </List>
  );
}
