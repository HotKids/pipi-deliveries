import { Notification } from "scripting";
import { accountStatus, PLATFORM_NAMES, PLATFORM_SOURCES, readPlatformAccount, type ExpressPlatform } from "./platform-accounts";
import { writeDiagnostic } from "./logger";
import { publishSharedData, sharedData, withSharedFileTransaction } from "./shared-file-transaction";
import { waitForRefresh } from "./deadline";

export type PlatformLoginTarget = Readonly<{ platform: ExpressPlatform; generation: string }>;

export function platformLoginTarget(info?: Readonly<Record<string, unknown>> | null): PlatformLoginTarget | undefined {
  const platform = PLATFORM_SOURCES.find(value => value === info?.expiredPlatform);
  const generation = info?.loginGeneration;
  return platform && typeof generation === "string" && generation ? { platform, generation } : undefined;
}

export function visibleExpiredPlatformLogin(platform: ExpressPlatform): PlatformLoginTarget | undefined {
  const account = accountStatus(platform);
  if (account.state !== "expired" || sharedData().platformLoginDismissals?.[platform] === account.generation) return;
  return { platform, generation: account.generation };
}

export function currentExpiredLogin({ platform, generation }: PlatformLoginTarget): boolean {
  return visibleExpiredPlatformLogin(platform)?.generation === generation;
}

export function expiredPlatformLogins(): PlatformLoginTarget[] {
  return PLATFORM_SOURCES.flatMap(platform => {
    try {
      const target = visibleExpiredPlatformLogin(platform);
      return target ? [target] : [];
    } catch {
      return [];
    }
  });
}

export function dismissPlatformLoginReminder(target: PlatformLoginTarget): boolean {
  const dismissed = withSharedFileTransaction(() => {
    if (!currentExpiredLogin(target)) return false;
    publishSharedData({ platformLoginDismissals: { ...sharedData().platformLoginDismissals, [target.platform]: target.generation } });
    return true;
  });
  if (dismissed) void removePlatformLoginReminder(target.platform, target.generation);
  return dismissed;
}

function claimReminder(platform: ExpressPlatform, generation: string): boolean {
  return withSharedFileTransaction(() => {
    if (!currentExpiredLogin({ platform, generation })) return false;
    const receipts = sharedData().platformLoginReminders || {};
    if (receipts[platform] === generation) return false;
    // Scripting allocates its own notification identifier. Claim before scheduling so concurrent
    // runtimes and a later foreground refresh cannot alert again after the user dismisses it.
    publishSharedData({ platformLoginReminders: { ...receipts, [platform]: generation } });
    return true;
  });
}

function releaseRefusedReminder(platform: ExpressPlatform, generation: string) {
  withSharedFileTransaction(() => {
    const receipts = { ...sharedData().platformLoginReminders };
    if (receipts[platform] !== generation) return;
    delete receipts[platform];
    publishSharedData({ platformLoginReminders: receipts });
  });
}

export async function deliverPlatformLoginReminder(platform: ExpressPlatform, generation: string): Promise<void> {
  try {
    if (!claimReminder(platform, generation)) return;
    const schedule = Promise.resolve().then(() => {
      if (!currentExpiredLogin({ platform, generation })) return false;
      return Notification.schedule({
        title: PLATFORM_NAMES[platform] + "登录已失效",
        body: "点按重新登录，继续同步快递。",
        userInfo: { expiredPlatform: platform, loginGeneration: generation },
      });
    }).then(async accepted => {
      if (!accepted) releaseRefusedReminder(platform, generation);
      else if (!currentExpiredLogin({ platform, generation })) await removePlatformLoginReminder(platform, generation);
    }, error => {
      // A definite rejection can retry. A caller timeout leaves the native promise and its claim in flight.
      releaseRefusedReminder(platform, generation);
      throw error;
    });
    await waitForRefresh(schedule, Date.now() + 4_000);
  } catch {
    writeDiagnostic("platform.login_reminder.unavailable", { sourceProvider: platform, stage: "notify" }, "warning");
  }
}

async function removePlatformNotices(matches: (target: PlatformLoginTarget) => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  function ids(requests: readonly { identifier: string; content: { userInfo?: Record<string, unknown> } }[]) {
    return requests.filter(request => {
      const target = platformLoginTarget(request.content.userInfo);
      return target && matches(target);
    }).map(request => request.identifier);
  }
  const pending = ids(await waitForRefresh(Notification.getAllPendingsOfCurrentScript(), deadline));
  if (pending.length) await waitForRefresh(Notification.removePendings(pending), deadline);
  const delivered = await waitForRefresh(Notification.getAllDeliveredsOfCurrentScript(), deadline);
  const shown = ids(delivered.map(item => item.request));
  if (shown.length) await waitForRefresh(Notification.removeDelivereds(shown), deadline);
}

export async function removePlatformLoginReminder(platform: ExpressPlatform, generation: string): Promise<void> {
  try {
    await removePlatformNotices(target => target.platform === platform && target.generation === generation);
  } catch {
    writeDiagnostic("platform.login_reminder.unavailable", { sourceProvider: platform, stage: "cancel" }, "warning");
  }
}

export async function reconcilePlatformLoginReminders(): Promise<void> {
  try {
    // A terminated extension may have committed expiry before handing it to the notification host.
    for (const target of expiredPlatformLogins()) {
      const current = readPlatformAccount(target.platform);
      if (current.state === "expired" && current.remindOnExpiry) await deliverPlatformLoginReminder(target.platform, target.generation);
    }
    if (sharedData().platformLoginReminders) await removePlatformNotices(target => !currentExpiredLogin(target));
  } catch {
    writeDiagnostic("platform.login_reminder.unavailable", { stage: "reconcile" }, "warning");
  }
}
