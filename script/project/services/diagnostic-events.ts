/**
 * D10 (diagnostics log plan step 7, owner 2026-11-21 rulings, plan section 1.2): the closed table of diagnostic events
 * Deliveries iOS writes. The logger drops any other event name, so no name is built from data at run time. A new event
 * is added here, with its Chinese title in pages/DiagnosticLogPage.tsx; tests/diagnostic-log-presentation.test.ts
 * checks that every written event is listed and titled. Lines kept before an event left the table still read back.
 */
export const DIAGNOSTIC_EVENTS: ReadonlySet<string> = new Set([
  "account.enhanced.cainiao_handover",
  "account.enhanced.completed", "account.enhanced.failed", "account.enhanced.operation.completed",
  "account.enhanced.skipped", "account.enhanced.unsubscribe_failed", "account.enhanced.unsubscribe_skipped",
  "account.external.cached", "account.identity.generated", "account.list.record", "account.owner.superseded",
  "account.sync.completed", "account.sync.failed", "activity.parcel.end.observe.failed",
  "activity.parcel.expiry.failed", "activity.parcel.operation.completed", "activity.parcel.preview.read.failed",
  "activity.parcel.reconcile.failed", "activity.parcel.restore.failed", "activity.parcel.tab_close_hint.failed",
  "alignment.completed", "app.activity.resume.failed", "app.foreground.completed", "app.resume.completed",
  "app.resume.failed", "app.session.completed", "app.session.failed", "app.shortcut.resume.failed",
  "app.startup.carriers.failed", "app.startup.completed", "binding.code.failed", "binding.code.succeeded",
  "binding.persist.failed", "binding.persisted",
  "binding.refresh.failed", "binding.refresh.succeeded", "binding.unbind.completed", "binding.verify.failed",
  "binding.verify.succeeded", "carrier.authority.failed", "carrier.authority.loaded", "carrier.authority.refreshed",
  "carrier.authority.skipped", "carrier.recognition.completed", "cloud.sync.completed", "cloud.sync.failed",
  "cloud.sync.skipped", "detail.external.cache_failed", "detail.external.open", "detail.external.request_failed",
  "detail.external.routes", "detail.image.failed", "detail.image.lease_release_failed",
  "detail.image.wait_cleanup_failed", "detail.jd_order.unavailable",
  "detail.note.prompt_failed", "detail.note.save_failed",
  "detail.pdd_source.save_failed", "detail.product_name.completed", "detail.product_name.prompt_failed",
  "detail.product_name.save_failed", "detail.refresh.carrier_repaired", "detail.refresh.committed",
  "detail.refresh.failed", "detail.refresh.fallback_failed", "detail.refresh.primary_contest.completed",
  "detail.refresh.skipped", "detail.refresh.stage_failed", "detail.refresh.stage_skipped", "detail.refresh.stage_succeeded",
  "detail.refresh.ui_failed", "detail.route_publish_failed", "detail.selection.record_failed",
  "detail.metadata.selected", "detail.timeline.candidate", "detail.timeline.selected", "diagnostic.flow.unfinished", "diagnostics.log.cleared",
  "diagnostics.recording.started", "express.row.changed", "express.row.mismatch", "gateway.activation.failed",
  "gateway.activation.resolved", "gateway.credential.checked", "gateway.credential.cleanup",
  "gateway.credential.missing", "gateway.credential.read_failed", "gateway.credential.removed",
  "gateway.credential.save_failed", "gateway.credential.saved", "gateway.request.late_settled",
  "gateway.request.wait_ended", "home.query.completed", "intent.run.completed", "manager.platform_status.unavailable",
  "manual.kdniao.request", "manual.meizu.response", "manual.query.completed", "manual.source.failed", "manual.source.skipped",
  "manual.source.succeeded", "meal.cards.loaded", "meal.cards.refresh.failed", "meal.cards.unavailable",
  "note.edit.completed", "notification.decision", "notification.fengchao.reminder.completed",
  "notification.fengchao.reminder.failed", "notification.replay.completed", "notification.replay.deferred",
  "notification.replay.failed", "notification.replay.loaded", "notification.replay.skipped",
  "notification.schedule.failed", "order.projection.committed", "order.projection.empty", "order.projection.extracted",
  "order.projection.failed", "order.projection.pass", "order.projection.reference_failed", "order.projection.rejected",
  "order.projection.skipped", "ownership.split.applied", "ownership.split.completed", "ownership.split.skipped",
  "pickup.action.completed", "pickup.artwork.change.failed", "pickup.meal.reload.failed",
  "pickup.parcel.complete.failed", "pickup.tab.changed", "platform.account.changed", "platform.account.code.completed",
  "platform.web.navigation",
  "platform.cabinet.completed", "platform.cainiao.profile", "platform.cainiao.sync.completed",
  "platform.cainiao.sync.failed", "platform.identity.completed", "platform.jingdong.session.save_failed",
  "platform.jingdong.sync.failed", "platform.parcel_detail.completed", "platform.parcel_detail.unavailable",
  "platform.login_reminder.unavailable", "platform.parcel_sync.completed", "platform.pdd.import.unavailable", "platform.sync.unavailable",
  "product.image.cache_cleanup_failed", "product.image.completed", "recognition.online.completed",
  "recognition.ocr.completed", "recognition.meal.completed",
  "recognition.online.fallback", "recognition.online.validation", "refresh.commit.skipped", "refresh.failed",
  "refresh.finalization.skipped", "refresh.ownership.invalidated", "refresh.presentation.failed",
  "refresh.route_publish_failed", "refresh.skipped", "refresh.stage.failed", "refresh.stage.skipped",
  "refresh.stage.succeeded", "refresh.succeeded", "refresh.wait.completed", "runtime.capabilities",
  "settings.authorization.check_failed", "settings.changed", "settings.platform_count.unavailable",
  "shipment.complete.failed", "shipment.complete.succeeded", "shipment.delete.failed", "shipment.delete.succeeded",
  "shortcut.activity.unavailable", "shortcut.notification.completed", "shortcut.notification.failed",
  "shortcut.phone_tail.completed", "shortcut.query.completed", "shortcut.screen.completed",
  "storage.retention.applied", "storage.state.failed", "storage.state.recovered", "storage.state.rejected",
  "storage.state.saved", "storage.transaction.retry", "storage.transaction.uncertain", "widget.run.completed",
]);

function sourceWords(field: string, providers: readonly string[]) {
  const words = [field, ...providers.map(provider => provider + "_" + field)];
  return new Set([...words, ...words.map(word => word + "_cloud")]);
}

export const PARCEL_FIELD_SOURCES = {
  etaSource: sourceWords("eta", ["v4", "tb", "cn", "jd", "pdd"]),
  titleSource: sourceWords("title", ["tb", "cn", "jd", "pdd"]),
  imageSource: sourceWords("image", ["tb", "cn", "jd", "pdd"]),
  linkSource: sourceWords("link", ["tb", "cn", "jd", "pdd", "k100", "sf", "alipay"]),
} as const;
