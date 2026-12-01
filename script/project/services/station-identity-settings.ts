import type { IdentityPlatform } from "./platform-accounts";
import { writeDiagnostic } from "./logger";

export const STATION_IDENTITY_SETTINGS_KEY =
  "pipi_deliveries_station_identity_settings_v1";

export const STATION_IDENTITY_SECTION_TITLE = "管理身份码";
export const STATION_IDENTITY_FOOTER_TEXT =
  "关闭后，身份码按钮不再显示对应驿站；都关闭时，快递页「待取」筛选显示查询按钮，「待取」页不显示身份码按钮。";

export const STATION_IDENTITY_CHOICES = [
  { platform: "cainiao", title: "菜鸟驿站" },
  { platform: "pinduoduo", title: "多多驿站" },
] as const satisfies readonly { platform: IdentityPlatform; title: string }[];

export type StationIdentityChoice = (typeof STATION_IDENTITY_CHOICES)[number];

export type StationIdentitySettings = Readonly<{
  cainiao: boolean;
  pinduoduo: boolean;
}>;

export const DEFAULT_STATION_IDENTITY_SETTINGS: StationIdentitySettings = {
  cainiao: true,
  pinduoduo: true,
};

type StoredStationIdentitySettings = {
  schema: 1;
  updatedAtMs: number;
  cainiao: boolean;
  pinduoduo: boolean;
};

type Listener = (settings: StationIdentitySettings) => void;
const listeners = new Set<Listener>();

function decode(raw: unknown): StationIdentitySettings | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredStationIdentitySettings>;
    if (
      parsed.schema !== 1 ||
      typeof parsed.cainiao !== "boolean" ||
      typeof parsed.pinduoduo !== "boolean"
    ) {
      return null;
    }
    return {
      cainiao: parsed.cainiao,
      pinduoduo: parsed.pinduoduo,
    };
  } catch {
    return null;
  }
}

export function readStationIdentitySettings(): StationIdentitySettings {
  try {
    const raw = Storage.get<string>(STATION_IDENTITY_SETTINGS_KEY, {
      shared: true,
    });
    return decode(raw) ?? DEFAULT_STATION_IDENTITY_SETTINGS;
  } catch {
    return DEFAULT_STATION_IDENTITY_SETTINGS;
  }
}

export function saveStationIdentitySettings(
  next: StationIdentitySettings,
  now = Date.now(),
): StationIdentitySettings {
  const normalized: StationIdentitySettings = {
    cainiao: Boolean(next.cainiao),
    pinduoduo: Boolean(next.pinduoduo),
  };
  const payload: StoredStationIdentitySettings = {
    schema: 1,
    updatedAtMs: now,
    cainiao: normalized.cainiao,
    pinduoduo: normalized.pinduoduo,
  };
  const serialized = JSON.stringify(payload);
  let saved = false;
  try {
    saved =
      Storage.set(STATION_IDENTITY_SETTINGS_KEY, serialized, {
        shared: true,
      }) !== false &&
      Storage.get<string>(STATION_IDENTITY_SETTINGS_KEY, { shared: true }) ===
        serialized;
  } catch {
    saved = false;
  }
  if (!saved) {
    writeDiagnostic(
      "settings.changed",
      { stage: "station_identity", result: "save_failed" },
      "warning",
    );
    throw new Error("无法保存设置，请稍后重试");
  }
  for (const listener of [...listeners]) {
    try {
      listener(normalized);
    } catch {
      /* listener errors do not block persistence */
    }
  }
  return normalized;
}

export function setStationIdentityEnabled(
  platform: IdentityPlatform,
  enabled: boolean,
  now = Date.now(),
): StationIdentitySettings {
  const current = readStationIdentitySettings();
  return saveStationIdentitySettings(
    {
      ...current,
      [platform]: Boolean(enabled),
    },
    now,
  );
}

export function enabledStationIdentityChoices(
  settings: StationIdentitySettings = readStationIdentitySettings(),
): StationIdentityChoice[] {
  return STATION_IDENTITY_CHOICES.filter(
    ({ platform }) => settings[platform],
  );
}

export function hasEnabledStationIdentity(
  settings: StationIdentitySettings = readStationIdentitySettings(),
): boolean {
  return settings.cainiao || settings.pinduoduo;
}

export function resolveStationIdentityFabBehavior(
  settings: StationIdentitySettings = readStationIdentitySettings(),
):
  | { mode: "none"; choices: readonly [] }
  | {
      mode: "direct";
      platform: IdentityPlatform;
      title: string;
      choices: readonly [StationIdentityChoice];
    }
  | {
      mode: "picker";
      title: "身份码";
      choices: readonly StationIdentityChoice[];
    } {
  const choices = enabledStationIdentityChoices(settings);
  if (choices.length === 0) {
    return { mode: "none", choices: [] };
  }
  if (choices.length === 1) {
    const only = choices[0]!;
    return {
      mode: "direct",
      platform: only.platform,
      title: only.title,
      choices: [only],
    };
  }
  return { mode: "picker", title: "身份码", choices };
}

export function triggerStationIdentityFabAction(
  settings: StationIdentitySettings,
  showPicker: boolean,
  setShowPicker: (next: boolean) => void,
  onOpen: (platform: IdentityPlatform) => void,
): { mode: "none" | "direct" | "picker"; title?: string; hasPopover: boolean } {
  const behavior = resolveStationIdentityFabBehavior(settings);
  if (behavior.mode === "none") {
    return { mode: "none", hasPopover: false };
  }
  if (behavior.mode === "direct") {
    onOpen(behavior.platform);
    return { mode: "direct", title: behavior.title, hasPopover: false };
  }
  setShowPicker(!showPicker);
  return { mode: "picker", title: behavior.title, hasPopover: true };
}

export function onStationIdentitySettingsChanged(
  listener: Listener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
