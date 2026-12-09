// The first invocation opts in only when its Shortcut is ready to capture again on this result.
export const LUCKIN_RESCAN = "pipi.luckin.rescan";
export const SMS_SHORTCUT_KIND = "pipi.sms.pickup";
export const SCREEN_SHORTCUT_VERSION = 1;
export const SMS_SHORTCUT_VERSION = 2;
export const SCREEN_SHORTCUT_INSTALL_URL = "https://www.icloud.com/shortcuts/4d660f6862fc477d958f6c90694e2626";
export const SMS_SHORTCUT_INSTALL_URL = "https://www.icloud.com/shortcuts/2d8a036712f04276a79345bbf6fd121d";

export function shortcutVersion(texts: readonly string[], kind: string): number | undefined {
  const prefix = `${kind}@`;
  const version = texts.find(value => value.startsWith(prefix))?.slice(prefix.length);
  return version && /^\d{1,6}$/.test(version) ? Number(version) : undefined;
}
