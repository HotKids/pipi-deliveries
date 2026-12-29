import { Button, Divider, DragGesture, HStack, Rectangle, Spacer, Text, VStack, useMemo } from "scripting";
import type { Shipment } from "../models";
import {
  listHeadline,
  NOTE_SEPARATOR,
  shipmentPresentationStatus,
  statusTextTint,
  waybillSuffix,
  withShipmentNote,
} from "../services/status";
import {
  displayWaybill,
  unprojectedAccountOrder,
} from "../services/shipment-policy";
import { formatListTime } from "../services/time-presentation";
import { CourierIcon, shipmentSourceIcon } from "./CourierIcon";
import { shipmentSource } from "../services/ui-state";
import { ROOT_PAGE_MARGIN } from "./RootPageHeader";
import { carrierDisplayName } from "../services/carrier-presentation";
import { formatCjkSpacing } from "../services/cjk-spacing";
import { SenderBadge } from "./SenderBadge";

const ROW_ICON_SIZE = 48;

function shipmentSwipeFeedback(canDelete: boolean, canComplete: boolean) {
  if (Number.parseInt(Device.systemVersion, 10) >= 27) {
    const opening = () => {
      let open = false;
      return (presented: boolean) => {
        if (presented === open) return;
        open = presented;
        if (presented) HapticFeedback.lightImpact();
      };
    };
    return { deletion: canDelete ? opening() : undefined, completion: canComplete ? opening() : undefined };
  }

  // Earlier hosts do not report native action presentation. Observe the reference
  // reveal distance without taking over scrolling, taps or either confirmation.
  if (!canDelete && !canComplete) return {};
  const reveal = 68;
  let handled = false;
  const gesture = DragGesture({ minDistance: reveal, coordinateSpace: "global" })
    .onChanged(({ translation: { width, height } }) => {
      if (handled) return;
      if (Math.abs(height) >= Math.abs(width)) {
        handled = true;
        return;
      }
      if (Math.abs(width) < reveal) return;
      handled = true;
      if (width < 0 ? canDelete : canComplete) HapticFeedback.lightImpact();
    })
    .onEnded(() => { handled = false; });
  return { gesture };
}

/**
 * The same shape PhoneManagerPage already uses for its own swipe-to-delete: rows live
 * inside a Section, the swipe action calls a page handler, and the page confirms with
 * `Dialog.confirm`. One operation, one implementation — the earlier attempts here each invented a
 * different mechanism for this list alone, and every one of them broke.
 *
 * 右滑签收（用户定 2026-09-06，恢复 2026-09-04 撤销的手势）走的是同一套：行只声明手势并把请求
 * 交回页面，确认与失败提示都在页面。撤销那次崩在行内自持的 `confirmationDialog` 与行状态上，
 * 这里一个都不用。
 */
export function ShipmentRow(props: {
  shipment: Shipment;
  hasPreviousRow: boolean;
  onOpen: () => void;
  onDelete: () => void;
  onComplete: () => void;
  deleteDisabled?: boolean;
  completeDisabled?: boolean;
}) {
  const item = props.shipment;
  const presentationStatus = useMemo(() => shipmentPresentationStatus(item), [item]);
  const canDelete = !props.deleteDisabled;
  const canComplete = presentationStatus.semantic !== "COMPLETED" && !props.completeDisabled;
  const swipe = useMemo(() => shipmentSwipeFeedback(canDelete, canComplete), [canDelete, canComplete]);
  const headline = listHeadline(item.timeline);
  const statusEventTimeText = typeof item.timeline.statusEventAtMs === "number" &&
      Number.isFinite(item.timeline.statusEventAtMs) &&
      item.timeline.statusEventAtMs > 0
    ? new Date(item.timeline.statusEventAtMs).toISOString()
    : "";
  const fallbackEventTime = statusEventTimeText || item.timeline.latestTimeText;
  const eventTime = useMemo(
    () => (headline?.timeText ? formatListTime(headline.timeText) : fallbackEventTime ? formatListTime(fallbackEventTime) : ""),
    [headline?.timeText, fallbackEventTime],
  );

  const sender = item.identity.sender === true;
  const senderNote = sender ? String(item.note || "").trim() : "";

  return (
    <HStack
      spacing={12}
      padding={{ horizontal: Number.parseInt(Device.systemVersion, 10) >= 26 ? ROOT_PAGE_MARGIN : 0 }}
      listRowInsets={0}
      listRowSeparator="hidden"
      listRowBackground={<Rectangle fill="clear" />}
      contentShape="rect"
      onTapGesture={props.onOpen}
      simultaneousGesture={swipe.gesture}
      trailingSwipeActions={{
        allowsFullSwipe: false,
        onPresentationChanged: swipe.deletion,
        actions: [
          <Button
            title="删除"
            systemImage="trash"
            role="destructive"
            disabled={props.deleteDisabled === true}
            action={props.onDelete}
          />,
        ],
      }}
      leadingSwipeActions={
        presentationStatus.semantic === "COMPLETED"
          ? undefined
          : {
              allowsFullSwipe: false,
              onPresentationChanged: swipe.completion,
              actions: [
                <Button
                  title="签收"
                  systemImage="checkmark.circle.fill"
                  tint="systemGreen"
                  disabled={props.completeDisabled === true}
                  action={props.onComplete}
                />,
              ],
            }
      }
    >
      <CourierIcon
        courierCode={item.identity.courierCode}
        companyName={item.identity.companyName}
        accountOrder={Boolean(
          unprojectedAccountOrder(item),
        )}
        size={ROW_ICON_SIZE}
      />
      <VStack alignment="leading" spacing={4}
        frame={{ maxWidth: "infinity", minHeight: ROW_ICON_SIZE }} padding={{ vertical: 18 }}
        overlay={props.hasPreviousRow ? { alignment: "top", content: <Divider /> } : undefined}>
        <HStack spacing={8}>
          {/* Owner 2026-12-08 (「备注放在 寄 后面」「全都改」): an outgoing parcel reads 状态 [寄] · 备注,
              the note in the status word's own type and colour after the tag, giving way first. Any
              other row keeps the single 状态 · 备注 text. */}
          <HStack alignment="center" spacing={0}>
            <HStack alignment="center" spacing={6}>
              <Text
                font="body"
                fontWeight="semibold"
                foregroundStyle={statusTextTint(presentationStatus.semantic, { label: presentationStatus.text })}
                lineLimit={1}
              >
                {formatCjkSpacing(sender ? presentationStatus.text : withShipmentNote(presentationStatus.text, item))}
              </Text>
              {sender ? (
                <SenderBadge semantic={presentationStatus.semantic} label={presentationStatus.text} />
              ) : null}
            </HStack>
            {senderNote ? (
              <Text
                font="body"
                fontWeight="semibold"
                foregroundStyle={statusTextTint(presentationStatus.semantic, { label: presentationStatus.text })}
                lineLimit={1}
                layoutPriority={-1}
              >
                {formatCjkSpacing(`${NOTE_SEPARATOR}${senderNote}`)}
              </Text>
            ) : null}
          </HStack>
          <Spacer />
          <HStack alignment="center" spacing={6}>
            {eventTime ? (
              <Text font="caption" foregroundStyle="secondaryLabel" monospacedDigit multilineTextAlignment="trailing">
                {eventTime}
              </Text>
            ) : null}
            {shipmentSourceIcon(shipmentSource(item))}
          </HStack>
        </HStack>
        <HStack spacing={7}>
          <Text font="subheadline" fontWeight="medium" lineLimit={1}>
            {carrierDisplayName(item.identity.companyName)}
          </Text>
          <Text font="subheadline" foregroundStyle="secondaryLabel" monospacedDigit>
            {waybillSuffix(displayWaybill(item))}
          </Text>
          <Spacer />
        </HStack>
        {headline ? (
          <Text font="subheadline" lineSpacing={2} foregroundStyle="secondaryLabel" lineLimit={2}>
            {formatCjkSpacing(headline.detail)}
          </Text>
        ) : null}
      </VStack>
    </HStack>
  );
}
