import {
  HStack,
  Image,
  Link,
  Spacer,
  Text,
  VStack,
  ZStack,
} from "scripting";
import type { WidgetRow, WidgetSnapshot } from "../models";
import { NOTE_SEPARATOR } from "../services/status";
import { CourierIcon } from "../components/CourierIcon";
import { widgetIdentityText } from "../services/carrier-presentation";
import { EmptyDeliveryStateGroup } from "../components/EmptyDeliveryVehicle";
import { mediumWidgetLayout, mediumWidgetPlacement } from "./layout";
import { WidgetLineArt } from "./WidgetLineArt";
import { WidgetSenderTag } from "./WidgetSenderTag";
import {
  carrierWidgetAccent,
  EMPTY_WIDGET_ACCENT,
  emptyWidgetBackground,
  mediumWidgetBackground,
  widgetStatusStyle,
} from "./palette";

function Row(props: {
  row: WidgetRow;
  brandAccent: string;
  openURL: string;
  height: number;
  iconSize: number;
  detailFont: number;
  frameAlignment: "center" | "bottom";
  detailLineLimit: number | null;
}) {
  const statusStyle = widgetStatusStyle(props.row.semantic, props.brandAccent, props.row.statusLabel);
  const note = String(props.row.note || "").trim();
  return (
    <Link url={props.openURL}>
      <HStack
        alignment="top"
        spacing={9}
        frame={{
          minHeight: props.height,
          maxHeight: props.height,
          maxWidth: "infinity",
          alignment: props.frameAlignment,
        }}
      >
        <CourierIcon
          courierCode={props.row.courierCode}
          companyName={props.row.companyName}
          accountOrder={props.row.accountOrder}
          size={props.iconSize}
        />
        <VStack alignment="leading" spacing={1} frame={{ maxWidth: "infinity" }}>
          <HStack spacing={0} frame={{ maxWidth: "infinity" }}>
            {/* Owner 2026-12-08 (「差不多样式就是 4*2 小组件前后对调」「颜色也跟随」「备注放在 寄 后面」
                「全都改」): an outgoing parcel's 寄 tag follows the status capsule 4 points after it, in the
                capsule's own fill, text colour and corners at the 2026-11-27 size (「那就按照 11-27 定的」),
                never compressed. The note leaves the capsule and follows the tag (or the capsule) as
                status-coloured text at the identity's size; it gives way first, then the identity and the
                capsule keep sharing the row width as on every other row. */}
            <HStack spacing={6}>
              <Text font={15} fontWeight="semibold" monospacedDigit lineLimit={1}>
                {widgetIdentityText(props.row)}
              </Text>
              <HStack spacing={4}>
                <Text
                  font={11}
                  fontWeight="medium"
                  foregroundStyle={statusStyle.foreground}
                  padding={{ horizontal: 5, vertical: 2 }}
                  background={statusStyle.background}
                  clipShape={{
                    type: "rect",
                    cornerRadius: 3,
                    style: "continuous",
                  }}
                  lineLimit={1}
                >
                  {props.row.statusLabel}
                </Text>
                {props.row.sender === true ? (
                  <WidgetSenderTag font={10} verticalPadding={1.5} colors={statusStyle} />
                ) : null}
              </HStack>
            </HStack>
            {note ? (
              <Text
                font={15}
                fontWeight="semibold"
                foregroundStyle={statusStyle.foreground}
                lineLimit={1}
                layoutPriority={-1}
              >
                {`${NOTE_SEPARATOR}${note}`}
              </Text>
            ) : null}
            <Spacer />
          </HStack>
          {props.detailLineLimit == null ? (
            <Text
              font={props.detailFont}
              foregroundStyle="secondaryLabel"
            >
              {props.row.latestDetail || "暂无物流信息"}
            </Text>
          ) : (
            <Text
              font={props.detailFont}
              foregroundStyle="secondaryLabel"
              lineLimit={props.detailLineLimit}
            >
              {props.row.latestDetail || "暂无物流信息"}
            </Text>
          )}
        </VStack>
      </HStack>
    </Link>
  );
}

export function MediumWidget(props: {
  snapshot: WidgetSnapshot;
  openHomeURL: string;
  openSearchURL: string;
  openShipmentURL: (id: string) => string;
  displayHeight: number;
}) {
  const { snapshot } = props;
  const layout = mediumWidgetLayout(props.displayHeight);
  const placement = mediumWidgetPlacement(
    props.displayHeight,
    snapshot.rows.length,
  );
  const leadingRow = snapshot.rows[0];
  const accent = leadingRow
    ? carrierWidgetAccent(
      leadingRow.courierCode,
      leadingRow.companyName,
      leadingRow.accountOrder,
    )
    : EMPTY_WIDGET_ACCENT;
  const background = leadingRow
    ? mediumWidgetBackground(
      leadingRow.courierCode,
      leadingRow.companyName,
      leadingRow.accountOrder,
    )
    : emptyWidgetBackground();
  return (
    <ZStack
      alignment="bottom"
      frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      widgetBackground={background}
      clipped={true}
    >
      <WidgetLineArt family="medium" />
      <VStack
        alignment="leading"
        spacing={layout.itemSpacing}
        padding={{
          horizontal: layout.horizontalPadding,
          vertical: layout.verticalPadding,
        }}
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      >
        <HStack
          frame={{ minHeight: layout.headerHeight, maxWidth: "infinity" }}
        >
          <Link url={props.openHomeURL}>
            <HStack
              alignment="firstTextBaseline"
              spacing={5}
              foregroundStyle="label"
              frame={{ minHeight: layout.headerHeight }}
            >
              <Text font={15} fontWeight="semibold">我的快递</Text>
              <HStack alignment="firstTextBaseline" spacing={4}>
                <Text font={15} fontWeight="semibold" monospacedDigit>
                  {snapshot.activeCount}
                </Text>
                <Text
                  font={15 * 1.25}
                  fontWeight="semibold"
                  frame={{ height: 15 }}
                >›</Text>
              </HStack>
            </HStack>
          </Link>
          <Spacer />
          <Link url={props.openSearchURL}>
            <Image
              systemName="magnifyingglass"
              font={layout.searchFont}
              foregroundStyle={accent}
              frame={{
                width: layout.searchWidth,
                height: layout.headerHeight,
              }}
            />
          </Link>
        </HStack>
        {leadingRow ? (
          <>
            {snapshot.rows.slice(0, placement.rowCount).map((row) => (
              <Row
                key={row.shipmentId}
                row={row}
                brandAccent={accent}
                openURL={props.openShipmentURL(row.shipmentId)}
                height={placement.rowHeight}
                iconSize={layout.iconSize}
                detailFont={layout.detailFont}
                frameAlignment={placement.rowFrameAlignment}
                detailLineLimit={placement.detailLineLimit}
              />
            ))}
          </>
        ) : (
          <Link url={props.openSearchURL}>
            <ZStack
              frame={{
                minHeight: layout.emptyContentHeight,
                maxHeight: layout.emptyContentHeight,
                maxWidth: "infinity",
                alignment: "center",
              }}
            >
              <EmptyDeliveryStateGroup
                vehicleSize={layout.emptyVehicleSize}
                spacing={layout.emptyContentSpacing}
                labelFont={layout.emptyLabelFont}
              />
            </ZStack>
          </Link>
        )}
      </VStack>
    </ZStack>
  );
}
