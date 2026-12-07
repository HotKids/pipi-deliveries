import { Button, HStack, Image, Rectangle, Section, Text, VStack } from "scripting";
import { ROOT_PAGE_MARGIN } from "./RootPageHeader";

export function DeliveryNoticeRow(props: {
  message: string;
  onOpen?: () => void;
  onDismiss: () => void;
}) {
  const text = (
    <Text font={14} foregroundStyle="secondaryLabel"
      frame={{ maxWidth: "infinity", minHeight: 44, alignment: "leading" }} contentShape="rect">
      {props.message}
    </Text>
  );
  return (
    <Section listSectionMargins={0} listSectionSpacing={16} listSectionSeparator="hidden">
      <VStack listRowInsets={{ top: 0, bottom: 0, leading: ROOT_PAGE_MARGIN, trailing: ROOT_PAGE_MARGIN }}
        listRowBackground={<Rectangle fill="clear" />} listRowSeparator="hidden">
        <HStack spacing={0} padding={{ leading: 16, trailing: 8, vertical: 8 }}
          background="secondarySystemBackground" clipShape={{ type: "rect", cornerRadius: 20, style: "continuous" }}>
          {props.onOpen ? <Button buttonStyle="plain" action={props.onOpen}>{text}</Button> : text}
          <Button accessibilityLabel="关闭提示" role="close" buttonStyle="plain" action={props.onDismiss}>
            <Image systemName="xmark" font={16} foregroundStyle="secondaryLabel"
              frame={{ width: 44, height: 44 }} contentShape="rect" />
          </Button>
        </HStack>
      </VStack>
    </Section>
  );
}
