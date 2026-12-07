// The first invocation opts in only when its Shortcut is ready to capture again on this result.
export const LUCKIN_RESCAN = "pipi.luckin.rescan";
export const SMS_SHORTCUT_KIND = "pipi.sms.pickup";
export const SCREEN_SHORTCUT_VERSION = 1;
export const SMS_SHORTCUT_VERSION = 1;
export const SCREEN_SHORTCUT_INSTALL_URL = "https://www.icloud.com/shortcuts/0fdf5d41f11845538b0e549aed734a02";
export const SMS_SHORTCUT_INSTALL_URL = "https://www.icloud.com/shortcuts/ee1bf8c694c047b2b7ded8a5b119c3a8";

export function shortcutVersion(texts: readonly string[], kind: string): number | undefined {
  const prefix = `${kind}@`;
  const version = texts.find(value => value.startsWith(prefix))?.slice(prefix.length);
  return version && /^\d{1,6}$/.test(version) ? Number(version) : undefined;
}
