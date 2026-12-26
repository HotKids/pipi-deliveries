import { Button, Image } from "scripting";

export function SectionIconButton({ title, symbol, disabled, action }: {
  title: string;
  symbol: string;
  disabled: boolean;
  action: () => void;
}) {
  return (
    <Button accessibilityLabel={title} buttonStyle="plain" disabled={disabled} action={action}>
      <Image systemName={symbol} font={17} fontWeight="medium"
        foregroundStyle={disabled ? "tertiaryLabel" : "systemBlue"}
        frame={{ width: 44, height: 44, alignment: "trailing" }} contentShape="rect" />
    </Button>
  );
}
