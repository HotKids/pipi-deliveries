import {
  HStack,
  Image,
  Link,
  Spacer,
  Text,
  VStack,
  ZStack,
} from "scripting";
import type { WidgetSnapshot } from "../models";
import { CourierIcon } from "../components/CourierIcon";
import { carrierDisplayName } from "../services/carrier-presentation";
import { EmptyDeliveryStateGroup } from "../components/EmptyDeliveryVehicle";
import {
  fitsSingleLine,
  smallWidgetEmptyLayout,
  smallWidgetLayout,
} from "./layout";
import { widgetArtworkAllowed } from "../services/widget-memory";
import { WidgetLineArt } from "./WidgetLineArt";
import { fitStatusInk, measureInk } from "../services/express-capsule";
import { SENDER_INSET, WidgetSenderTag } from "./WidgetSenderTag";
import {
  EMPTY_WIDGET_ACCENT,
  emptyWidgetBackground,
  mediumWidgetBackground,
  widgetStatusWordTagStyle,
} from "./palette";
import { statusTextTint, withNote } from "../services/status";

export function SmallWidget(props: {
  snapshot: WidgetSnapshot;
  openHomeURL: string;
  openSearchURL: string;
  openShipmentURL: (id: string) => string;
  displayWidth: number;
  displayHeight: number;
}) {
  const { snapshot } = props;
  const row = snapshot.rows[0];
  const layout = smallWidgetLayout(props.displayWidth, props.displayHeight);
  const senderReference = row?.sender === true ? fitStatusInk(
    measureInk(row.statusLabel, layout.statusFont),
    props.displayWidth - layout.outerPadding * 2 - layout.iconSize - layout.headerSpacing
      - 4 - 2 * SENDER_INSET - measureInk("寄", 11).width,
  ) : undefined;
  const emptyLayout = smallWidgetEmptyLayout(
    props.displayWidth,
    props.displayHeight,
  );
  // 只有一行时整行居中，两行仍靠左——与 Pipi / Lite 的 compact 同一条规则（用户定 2026-09-06）。
  const detailText = row ? row.latestDetail || "暂无物流信息" : "";
  const detailFitsOneLine = fitsSingleLine(
    detailText,
    props.displayWidth - layout.outerPadding * 2,
    layout.detailFont,
  );
  const background = row
    ? mediumWidgetBackground(
      row.courierCode,
      row.companyName,
      row.accountOrder,
    )
    : emptyWidgetBackground();
  return (
    <ZStack
      alignment="bottom"
      frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      widgetBackground={background}
      clipped={true}
    >
      {widgetArtworkAllowed() ? <WidgetLineArt family="small" /> : null}
      {row ? (
        <VStack
          alignment="leading"
          spacing={6}
          padding={layout.outerPadding}
          frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
        >
          <Link url={props.openShipmentURL(row.shipmentId)}>
            <VStack
              alignment="leading"
              spacing={0}
              frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
            >
              <HStack
                alignment="center"
                spacing={layout.headerSpacing}
                frame={{ maxWidth: "infinity" }}
              >
                <VStack
                  alignment="leading"
                  spacing={layout.identitySpacing}
                  frame={{
                    minHeight: layout.iconSize,
                    maxHeight: layout.iconSize,
                    maxWidth: "infinity",
                  }}
                >
                  <HStack alignment="center" spacing={4} frame={{ maxWidth: "infinity", alignment: "leading" }}>
                    <Text
                      font={layout.statusFont}
                      fontWeight="semibold"
                      foregroundStyle={statusTextTint(row.semantic, { label: row.statusLabel })}
                      lineLimit={1}
                      minScaleFactor={row.pickupCode ? 0.55 : row.sender === true ? 0.75 : 0.9}
                      allowsTightening={true}
                      frame={row.sender === true ? {
                        minHeight: layout.statusLineHeight,
                        maxHeight: layout.statusLineHeight,
                        alignment: "leading",
                      } : {
                        minHeight: layout.statusLineHeight,
                        maxHeight: layout.statusLineHeight,
                        maxWidth: "infinity",
                        alignment: "topLeading",
                      }}
                    >
                      {withNote(row.statusLabel, row.pickupCode)}
                    </Text>
                    {senderReference ? (
                      <WidgetSenderTag
                        reference={senderReference}
                        colors={widgetStatusWordTagStyle(row.semantic, row.statusLabel)}
                      />
                    ) : null}
                  </HStack>
                  <Text
                    font={layout.companyFont}
                    foregroundStyle="secondaryLabel"
                    monospacedDigit
                    lineLimit={1}
                    minScaleFactor={0.75}
                    allowsTightening={true}
                    frame={{
                      minHeight: layout.companyLineHeight,
                      maxHeight: layout.companyLineHeight,
                      maxWidth: "infinity",
                      alignment: "bottomLeading",
                    }}
                  >
                    {row.waybillSuffix
                      ? `${carrierDisplayName(row.companyName)} ${row.waybillSuffix}`
                      : carrierDisplayName(row.companyName)}
                  </Text>
                </VStack>
                <CourierIcon
                  courierCode={row.courierCode}
                  companyName={row.companyName}
                  accountOrder={row.accountOrder}
                  size={layout.iconSize}
                />
              </HStack>
              <Spacer />
              <Text
                font={layout.detailFont}
                foregroundStyle="secondaryLabel"
                lineLimit={2}
                frame={{
                  maxWidth: "infinity",
                  alignment: detailFitsOneLine ? "center" : "leading",
                }}
              >
                {detailText}
              </Text>
              <Spacer />
            </VStack>
          </Link>
          <Link url={props.openHomeURL}>
            <HStack
              spacing={layout.pillSpacing}
              padding={{ horizontal: layout.pillHorizontalPadding }}
              frame={{
                minHeight: layout.pillHeight,
                maxHeight: layout.pillHeight,
                maxWidth: "infinity",
                alignment: "center",
              }}
              background={{
                light: "black",
                dark: "rgba(72, 72, 74, 1)",
              }}
              clipShape={{
                type: "rect",
                cornerRadius: Math.round(layout.pillHeight / 2),
                style: "continuous",
              }}
            >
              <Image
                systemName="shippingbox.fill"
                font={layout.pillIconFont}
                foregroundStyle="white"
              />
              <Text
                font={layout.pillFont}
                fontWeight="semibold"
                foregroundStyle="white"
                monospacedDigit
                lineLimit={1}
              >
                全部快递 {snapshot.totalCount}
              </Text>
            </HStack>
          </Link>
        </VStack>
      ) : (
        <Link url={props.openSearchURL}>
          <ZStack
            frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
          >
            <VStack
              spacing={0}
              padding={emptyLayout.padding}
              frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
            >
              <HStack
                frame={{
                  maxWidth: "infinity",
                  minHeight: emptyLayout.headerHeight,
                  maxHeight: emptyLayout.headerHeight,
                }}
              >
                <Spacer />
              </HStack>
              <ZStack
                frame={{
                  minHeight: emptyLayout.contentHeight,
                  maxHeight: emptyLayout.contentHeight,
                  maxWidth: "infinity",
                  alignment: "center",
                }}
              >
                <EmptyDeliveryStateGroup
                  vehicleSize={emptyLayout.vehicleSize}
                  spacing={emptyLayout.contentSpacing}
                  labelFont={emptyLayout.labelFont}
                />
              </ZStack>
            </VStack>
            <VStack
              alignment="trailing"
              spacing={0}
              padding={{
                top: emptyLayout.searchTopPadding,
                trailing: emptyLayout.searchTrailingPadding,
              }}
              frame={{
                maxWidth: "infinity",
                maxHeight: "infinity",
                alignment: "topTrailing",
              }}
            >
              <Image
                systemName="magnifyingglass"
                font={emptyLayout.searchFont}
                foregroundStyle={EMPTY_WIDGET_ACCENT}
                frame={{
                  width: emptyLayout.searchWidth,
                  height: emptyLayout.searchHeight,
                }}
              />
              <Spacer />
            </VStack>
          </ZStack>
        </Link>
      )}
    </ZStack>
  );
}
