import { HStack, List, Spacer, Text, VStack, ZStack, useCallback, useMemo, useRef, type ListProps, type VirtualNode } from "scripting";
import { ROOT_PAGE_BG, RoundButton, TAB_FAB_PADDING } from "./TabFloatingActionButton";

export const ROOT_PAGE_MARGIN = 20;

export function BigTitle({ title, onClose, bottomPadding = 0 }: {
  title: string;
  onClose?: () => void;
  bottomPadding?: number;
}) {
  return (
    <HStack
      alignment="center"
      spacing={12}
      frame={{ maxWidth: "infinity", minHeight: 42, alignment: "leading" }}
      padding={{ top: 0, bottom: bottomPadding }}
    >
      <Text font={34} fontWeight="bold" foregroundStyle="label" lineLimit={1}>
        {title}
      </Text>
      <Spacer />
      {onClose ? (
        <RoundButton icon="xmark" iconSize={17} accessibilityLabel="关闭" onTap={onClose} />
      ) : null}
    </HStack>
  );
}

export function RootTabList({
  title,
  subtitle,
  onClose,
  topAccessory,
  titleAction,
  refresh,
  emptyState,
  bottomInset,
  onListScrollSettled,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  topAccessory?: VirtualNode | null;
  titleAction?: VirtualNode;
  refresh?: () => Promise<void>;
  emptyState?: VirtualNode;
  bottomInset?: number;
  onListScrollSettled?: (moving: boolean) => void;
  children?: ListProps["children"];
}) {
  const onListScrollSettledRef = useRef(onListScrollSettled);
  onListScrollSettledRef.current = onListScrollSettled;
  const movingRef = useRef(false);
  const handleScrollPhaseChange = useCallback((_: unknown, phase: string) => {
    const moving = phase !== "idle";
    if (movingRef.current === moving) return;
    movingRef.current = moving;
    onListScrollSettledRef.current?.(moving);
  }, []);
  const contentMargins = useMemo(
    () =>
      bottomInset === undefined
        ? ({ edges: "top" as const, insets: 0, placement: "scrollContent" as const })
        : ({ edges: "vertical" as const, insets: { top: 0, bottom: bottomInset, leading: 0, trailing: 0 }, placement: "scrollContent" as const }),
    [bottomInset],
  );
  const listOverlay = useMemo(
    () => (emptyState ? { alignment: "center" as const, content: emptyState } : undefined),
    [emptyState],
  );
  return (
    <ZStack alignment="top" frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
      <VStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} background={ROOT_PAGE_BG} ignoresSafeArea />
      <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <VStack
          alignment="leading"
          spacing={0}
          frame={{ maxWidth: "infinity", alignment: "leading" }}
          padding={{
            top: 4,
            bottom: subtitle || topAccessory ? 12 : 8,
            leading: ROOT_PAGE_MARGIN,
            trailing: ROOT_PAGE_MARGIN,
          }}
          background={ROOT_PAGE_BG}
          animation={topAccessory === undefined ? undefined : { animation: Animation.easeOut(0.18), value: topAccessory !== null }}
        >
          <BigTitle title={title} onClose={onClose} bottomPadding={subtitle ? 4 : 0} />
          {subtitle ? (
            <Text font={15} foregroundStyle="secondaryLabel">
              {subtitle}
            </Text>
          ) : null}
          {topAccessory}
        </VStack>
        <List
          listStyle="insetGroup"
          navigationTitle=""
          navigationBarTitleDisplayMode="inline"
          toolbarVisibility={{ visibility: "hidden", bars: ["navigationBar"] }}
          scrollContentBackground="hidden"
          frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
          refreshable={refresh}
          onScrollPhaseChange={onListScrollSettled && typeof Device !== "undefined" && Number.parseInt(Device.systemVersion, 10) >= 18
            ? handleScrollPhaseChange
            : undefined}
          contentMargins={contentMargins}
          overlay={listOverlay}
        >
          {children}
        </List>
      </VStack>
      {titleAction ? (
        <VStack
          frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "bottomTrailing" }}
          padding={TAB_FAB_PADDING}
        >
          {titleAction}
        </VStack>
      ) : null}
    </ZStack>
  );
}
