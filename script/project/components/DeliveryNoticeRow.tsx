import { Button, HStack, Image, Rectangle, RoundedRectangle, Section, Text, VStack, useColorScheme } from "scripting";
import { ROOT_PAGE_MARGIN } from "./RootPageHeader";

const noticeShape = { type: "rect", cornerRadius: 20, style: "continuous" } as const;

export function DeliveryNoticeRow(props: {
  message: string;
  expiredLogin?: boolean;
  onOpen?: () => void;
  onDismiss: () => void;
}) {
  const dark = useColorScheme() === "dark";
  const text = (
    <Text font={14} foregroundStyle="secondaryLabel"
      frame={{ maxWidth: "infinity", minHeight: 44, alignment: "leading" }} contentShape="rect">
      {props.message}
    </Text>
  );
  const actions = (
    <HStack spacing={0} padding={{ leading: 16, trailing: 8, vertical: 8 }}>
      {props.onOpen ? <Button buttonStyle="plain" action={props.onOpen}>{text}</Button> : text}
      <Button accessibilityLabel="关闭提示" role="close" buttonStyle="plain" action={props.onDismiss}>
        <Image systemName="xmark" font={16} foregroundStyle="secondaryLabel"
          frame={{ width: 44, height: 44 }} contentShape="rect" />
      </Button>
    </HStack>
  );
  return (
    <Section listSectionMargins={0} listSectionSpacing={16} listSectionSeparator="hidden">
      <VStack listRowInsets={{ top: 0, bottom: 0, leading: ROOT_PAGE_MARGIN, trailing: ROOT_PAGE_MARGIN }}
        listRowBackground={<Rectangle fill="clear" />} listRowSeparator="hidden">
        {props.expiredLogin ? (
          <VStack background={
            <RoundedRectangle cornerRadius={noticeShape.cornerRadius} style={noticeShape.style}
              fill="secondarySystemGroupedBackground"
              shadow={dark ? undefined : { color: "rgba(0,0,0,0.085)", radius: 9, y: 3 }}
              stroke={dark ? { shapeStyle: "rgba(255,255,255,0.085)", strokeStyle: { lineWidth: 0.7 } } : undefined} />
          }>{actions}</VStack>
        ) : (
          <VStack background="secondarySystemBackground" clipShape={noticeShape}>{actions}</VStack>
        )}
      </VStack>
    </Section>
  );
}
