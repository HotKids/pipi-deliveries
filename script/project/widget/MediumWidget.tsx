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
import { NOTE_SEPARATOR, shipmentStatusNote } from "../services/shipment-policy/pickup";
import { CourierIcon } from "../components/CourierIcon";
import { widgetIdentityText } from "../services/carrier-presentation";
import { EmptyDeliveryStateGroup } from "../components/EmptyDeliveryVehicle";
import { mediumWidgetLayout, mediumWidgetPlacement } from "./layout";
import { widgetArtworkAllowed } from "../services/widget-memory";
import { WidgetLineArt } from "./WidgetLineArt";
import { ExpressCapsule } from "../components/ExpressCapsule";
import { measureInk } from "../services/express-capsule";
import { WidgetSenderTag } from "./WidgetSenderTag";
import {
  carrierWidgetAccent,
  EMPTY_WIDGET_ACCENT,
  emptyWidgetBackground,
  mediumWidgetBackground,
  widgetStatusStyle,
} from "./palette";

const IDENTITY_FONT = 15;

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
  const reference = measureInk(widgetIdentityText(props.row), IDENTITY_FONT);
  const statusStyle = widgetStatusStyle(props.row.semantic, props.brandAccent, props.row.statusLabel);
  const note = shipmentStatusNote(props.row.note, props.row.pickupCode);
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
            {/* The note yields first. Both capsules follow the complete identity. */}
            <HStack spacing={6}>
              <Text font={IDENTITY_FONT} fontWeight="semibold" monospacedDigit lineLimit={1}>
                {widgetIdentityText(props.row)}
              </Text>
              <HStack spacing={4}>
                <ExpressCapsule reference={reference} colors={statusStyle} status={props.row.statusLabel} horizontal={5} />
                {props.row.sender === true ? (
                  <WidgetSenderTag reference={reference} colors={statusStyle} />
                ) : null}
              </HStack>
            </HStack>
            {note ? (
              <Text
                font={15}
                fontWeight="semibold"
                foregroundStyle={statusStyle.foreground}
                lineLimit={1}
                minScaleFactor={props.row.pickupCode ? 0.65 : 1}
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
      {widgetArtworkAllowed() ? <WidgetLineArt family="medium" /> : null}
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
