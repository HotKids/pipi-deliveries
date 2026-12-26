import { EXPRESS_TOAST_COPY } from "../services/express-toast-copy";
import { formatCjkSpacing } from "../services/cjk-spacing";
import {
  Button,
  HStack,
  Image,
  List,
  ProgressView,
  Section,
  Spacer,
  Text,
  Toggle,
  VStack,
  useEffect,
  useRef,
  useState,
} from "scripting";
import { SectionIconButton } from "../components/SectionIconButton";
import type { AccountBinding, RefreshSummary } from "../models";
import { EXPRESS_POLICY } from "../contracts/express-policy.generated";
import { writeDiagnostic } from "../services/logger";
import { SCRIPT_BINDING_SOURCE } from "../services/script-source";
import {
  errorMessage,
  refreshSummaryToast,
  SAVE_FAILED_TOAST,
  transientToast,
} from "../services/ui-feedback";
import { PhoneBindingPage } from "./PhoneBindingPage";
import { SettingsRowIcon } from "../components/SettingsRowIcon";
import { PlatformIcon, presentPlatformLogin } from "./PlatformAccountPages";
import { SamsungAssistantPage } from "./SamsungAssistantPage";
import { cainiaoVerificationUrl, presentCainiaoVerification } from "../services/platform-wire";
import { StationIdentityMark } from "./StationIdentityPage";
import {
  accountStatus, clearPlatformLogin, onPlatformAccountsChanged, platformAccountSubtitle, platformRecoveryAction, PLATFORM_NAMES, PLATFORM_SOURCES,
  type AccountStatus, type ExpressPlatform, type IdentityPlatform,
} from "../services/platform-accounts";
import {
  STATION_IDENTITY_CHOICES,
  STATION_IDENTITY_FOOTER_TEXT,
  STATION_IDENTITY_SECTION_TITLE,
  onStationIdentitySettingsChanged,
  readStationIdentitySettings,
  setStationIdentityEnabled,
} from "../services/station-identity-settings";
import type { PlatformSyncProgress } from "../services/platform-parcel-sync";
import { existingEnhancementIdentity, EnhancementIdentityMissing } from "../services/enhanced-account";
import { EnhancementUnbindUnavailable } from "../services/enhancement-unsubscribe";
import { mealCredentialScope } from "../services/meal/rules";
import { activeWatchScope } from "../services/international-records";

const ACCOUNT_ICON_SIZE = 32;
const XIAOMI_BRAND_ORANGE = "#FF6900";

/** Whether a saved Access Key lets the existing cloud record pulls run (meal codes or international parcels). */
function cloudRecordsAvailable(): boolean {
  try { return Boolean(mealCredentialScope() || activeWatchScope()); } catch { return false; }
}

type MaybeAsync = void | Promise<void>;

export type PhoneManagerPageProps = {
  bindings: readonly AccountBinding[];
  stateRevision: number;
  busy: boolean;
  notice?: string;
  pendingEnhancementUnsubscribeCount?: number;
  unresolvedEnhancementUnsubscribeCount?: number;
  onSendCode: (phone: string, flowId: string, enhanced: boolean) => MaybeAsync;
  onBind: (phone: string, code: string, flowId: string, enhanced: boolean) => MaybeAsync;
  onRemove: (binding: AccountBinding, localOnly?: boolean) => MaybeAsync;
  onRefresh: () => Promise<RefreshSummary>;
  onPlatformRefresh: (platform: ExpressPlatform | undefined, onProgress: PlatformSyncProgress) => Promise<string>;
  /** The app's cloud record pulls; each records its own failure and shows no toast. */
  onCloudRecordsRefresh?: () => Promise<void>;
};

export function PhoneManagerPage(props: PhoneManagerPageProps) {
  const [localBusy, setLocalBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [enhancementNotice, setEnhancementNotice] = useState("");
  const [bindingDestination, setBindingDestination] = useState<"phone" | "samsung" | undefined>(undefined);
  const [bindingTarget, setBindingTarget] = useState<AccountBinding | undefined>(undefined);
  const [visible, setVisible] = useState(false);
  const [platformAccounts, setPlatformAccounts] = useState<Partial<Record<ExpressPlatform, AccountStatus | null>>>({});
  const [syncingPlatforms, setSyncingPlatforms] = useState<readonly ExpressPlatform[]>([]);
  const [cloudSyncAvailable, setCloudSyncAvailable] = useState(false);
  const [stationIdentity, setStationIdentity] = useState(readStationIdentitySettings);
  const mountedRef = useRef(true);
  const actionInFlightRef = useRef(false);
  const bindingGenerationRef = useRef(0);

  const visibleBindings = props.bindings.filter(
    (binding) => binding.source === SCRIPT_BINDING_SOURCE,
  );
  const busy = props.busy || localBusy;
  const samsungCount = visibleBindings.filter(binding => binding.enhancedMode).length;
  const hasEnhancement = samsungCount > 0;
  const unsubscribeNotice = !props.pendingEnhancementUnsubscribeCount ? ""
    : props.unresolvedEnhancementUnsubscribeCount
      ? "部分手机号的远端退订尚未确认，且无法自动重试。记录已保留。"
      : "远端退订尚未确认，记录已保留，原验证身份可用后将自动重试。";

  useEffect(() => {
    if (!visible) return;
    if (!hasEnhancement) { setEnhancementNotice(""); return; }
    try {
      setEnhancementNotice(existingEnhancementIdentity() ? "" : new EnhancementIdentityMissing().message);
    } catch (error) {
      setEnhancementNotice(errorMessage(error, "增强模式身份读取失败，请稍后重试"));
    }
  }, [visible, props.stateRevision, hasEnhancement]);

  function readPlatformStatuses(sources: Iterable<ExpressPlatform>) {
    // An absent entry is still loading. A failed read needs a retry before any login action.
    const accounts: Partial<Record<ExpressPlatform, AccountStatus | null>> = {};
    for (const platform of sources) {
      try {
        accounts[platform] = accountStatus(platform);
      } catch {
        accounts[platform] = null;
        writeDiagnostic("manager.platform_status.unavailable", { sourceProvider: platform }, "warning");
      }
    }
    setPlatformAccounts(previous => ({ ...previous, ...accounts }));
    setCloudSyncAvailable(cloudRecordsAvailable());
  }

  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Set<ExpressPlatform>(PLATFORM_SOURCES);
    function scheduleAccounts(changed?: ExpressPlatform) {
      if (changed) pending.add(changed);
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        readPlatformStatuses(pending);
        pending.clear();
      }, 0);
    }
    scheduleAccounts();
    const unsubscribe = onPlatformAccountsChanged(scheduleAccounts);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    };
  }, [visible]);

  useEffect(() => onStationIdentitySettingsChanged(setStationIdentity), []);

  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    if (props.notice) setNotice(props.notice);
  }, [props.notice]);

  async function runAction(
    action: () => MaybeAsync,
    fallback: string,
    success = "",
  ) {
    if (props.busy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setLocalBusy(true);
    setNotice("");
    try {
      await action();
      if (mountedRef.current && success) setNotice(success);
    } catch (error) {
      if (mountedRef.current) setNotice(errorMessage(error, fallback));
    } finally {
      actionInFlightRef.current = false;
      if (mountedRef.current) setLocalBusy(false);
    }
  }

  async function refresh() {
    // Same gesture and same call as HomePage.refresh, so it reports through the same helper:
    // refreshAllShipments resolves with failed > 0 rather than rejecting, which runAction's
    // "did it throw" success argument read as 刷新完成. The action sets its own notice and
    // runAction supplies only the failure fallback — the shape remove() already uses.
    await runAction(async () => {
      // 上游文案不外露：拒绝也只报统一的「刷新失败」（AGENTS §11 统一表）。
      const summary = await props.onRefresh().catch(() => null);
      if (mountedRef.current) {
        setNotice(summary ? refreshSummaryToast(summary) : EXPRESS_TOAST_COPY.refreshFailed);
      }
    }, EXPRESS_TOAST_COPY.refreshFailed);
  }

  function add() {
    if (busy) return;
    setBindingTarget(undefined);
    changeBindingPresentation(true);
  }

  function changeBindingPresentation(presented: boolean, destination: "phone" | "samsung" = "phone") {
    bindingGenerationRef.current += 1;
    setBindingDestination(presented ? destination : undefined);
  }

  function openSamsung() {
    if (busy) return;
    setBindingTarget(undefined);
    changeBindingPresentation(true, "samsung");
  }

  async function bind(phone: string, code: string, flowId: string, enhanced: boolean) {
    const generation = bindingGenerationRef.current;
    await props.onBind(phone, code, flowId, enhanced);
    if (!mountedRef.current || generation !== bindingGenerationRef.current) return;
    changeBindingPresentation(false);
    setNotice(enhanced ? "验证成功" : EXPRESS_TOAST_COPY.phoneBound);
  }

  async function remove(binding: AccountBinding) {
    await runAction(async () => {
      const confirmed = await Dialog.confirm({
        title: "解绑手机号",
        message: `解绑 ${binding.phone} 后，将不再同步该手机号关联的快递。`,
        cancelLabel: "取消",
        confirmLabel: "解绑",
      });
      if (!confirmed) return;
      try { await props.onRemove(binding); }
      catch (error) {
        if (!(error instanceof EnhancementUnbindUnavailable) || !binding.enhancedMode || !mountedRef.current) throw error;
        if (!binding.enhancedIdentityFingerprint) {
          const choice = await Dialog.actionSheet({
            title: "解绑手机号",
            message: "需重新验证三星生活助手，才能同时解除远端订阅。只解除本机绑定时，远端订阅可能保留，且无法自动重试。",
            actions: [
              { label: "重新验证" },
              { label: "仅解除本机绑定", destructive: true },
            ],
          });
          if (!mountedRef.current) return;
          if (choice === 0) {
            setBindingTarget(binding);
            changeBindingPresentation(true);
            return;
          }
          if (choice !== 1) return;
        }
        const localOnly = await Dialog.confirm({
          title: "远端解绑未完成",
          message: binding.enhancedIdentityFingerprint
            ? "本机解绑后将停止同步，远端订阅可能仍保留。退订记录将保留，原验证身份可用后自动重试。"
            : "本机解绑后将停止同步，远端订阅可能仍保留。记录将保留，但无法自动重试。",
          cancelLabel: "保留绑定",
          confirmLabel: "仍要解除本机绑定",
        });
        if (!localOnly) throw error;
        if (!mountedRef.current) return;
        await props.onRemove(binding, true);
      }
      if (mountedRef.current) setNotice(EXPRESS_TOAST_COPY.phoneUnbound);
    }, EXPRESS_TOAST_COPY.unbindFailed);
  }

  async function syncPlatforms(platform?: ExpressPlatform) {
    try {
      const result = await props.onPlatformRefresh(platform, (source, running, stage) => {
        if (!mountedRef.current) return;
        setSyncingPlatforms(current => running && stage !== "sender" ? [...current, source] : current.filter(item => item !== source));
      });
      if (mountedRef.current) setNotice(result);
    } catch {
      if (mountedRef.current) setNotice(EXPRESS_TOAST_COPY.refreshFailed);
    } finally {
      if (mountedRef.current) setSyncingPlatforms([]);
    }
  }

  // 立即同步 also starts the cloud record pulls when the Access Key allows it (IOS-PARITY-11). The platform summary
  // keeps its own toast; the cloud pulls report nothing and skip without an authorized key. They belong to the app,
  // like the Home list pull, and may outlive this page, so the page's busy state covers only the platform sync. Pipi's
  // covers its platform sync, Bot policy check and job enqueue. Each cloud owner joins its own in-flight pull on a
  // repeated tap.
  async function syncNow() {
    await runAction(async () => {
      const platforms = Object.values(platformAccounts).some(item => item?.state === "active");
      const cloud = cloudSyncAvailable ? props.onCloudRecordsRefresh : undefined;
      if (!platforms && !cloud) return;
      if (cloud) void cloud().catch(() => undefined);
      if (platforms) await syncPlatforms();
    }, "同步失败，请稍后重试");
  }

  async function confirmPlatformLogout(platform: ExpressPlatform, generation: string): Promise<void> {
    const name = PLATFORM_NAMES[platform];
    const message = platform === "fengchao"
      ? "退出登录后，将不再同步该丰巢账号的待取件信息，也无法使用一键开柜。"
      : "退出登录后，将不再同步该账号的快递信息。";
    const confirmed = await Dialog.confirm({
      title: `退出${name}账号`, message,
      cancelLabel: "取消", confirmLabel: "退出",
    });
    if (confirmed && clearPlatformLogin(platform, generation) && mountedRef.current) setNotice("已退出登录");
  }

  async function managePlatform(platform: ExpressPlatform) {
    if (platformAccounts[platform] === null) {
      readPlatformStatuses([platform]);
      return;
    }
    await runAction(async () => {
      const current = accountStatus(platform);
      const name = PLATFORM_NAMES[platform];
      if (current.state === "active") {
        if (platform === "cainiao" && cainiaoVerificationUrl(current.generation)) {
          const choice = await Dialog.actionSheet({
            title: "请完成安全验证",
            actions: [{ label: "完成安全验证" }, { label: "退出登录", destructive: true }],
          });
          if (choice === 0 && await presentCainiaoVerification(current.generation) && mountedRef.current) {
            await syncPlatforms(platform);
          }
          if (choice !== 1) return;
        }
        await confirmPlatformLogout(platform, current.generation);
        return;
      }
      if (current.state === "expired") {
        const choice = await Dialog.actionSheet({
          title: `${name}登录已失效`,
          actions: [
            { label: platformRecoveryAction(platform) },
            { label: "退出登录", destructive: true },
          ],
        });
        if (choice == null || choice < 0) return;
        if (choice === 1) {
          await confirmPlatformLogout(platform, current.generation);
          return;
        }
      }
      if (await presentPlatformLogin(platform)) await syncPlatforms(platform);
    }, "账号操作失败，请稍后重试");
  }

  function toggleStationIdentity(platform: IdentityPlatform, enabled: boolean) {
    try {
      setStationIdentity(setStationIdentityEnabled(platform, enabled));
    } catch {
      setNotice(SAVE_FAILED_TOAST);
    }
  }

  const samsungState: AccountStatus["state"] = !hasEnhancement ? "offline" : enhancementNotice ? "expired" : "active";
  const samsungSubtitle = unsubscribeNotice ? "退订待确认" :
    samsungState === "active" ? `已验证 ${samsungCount} 个手机号` : "";

  return (
    <List
      navigationTitle="管理账号"
      navigationBarTitleDisplayMode="inline"
      onAppear={() => {
        setVisible(true);
        setStationIdentity(readStationIdentitySettings());
      }}
      onDisappear={() => setVisible(false)}
      refreshable={refresh}
      toast={transientToast(notice, setNotice)}
      navigationDestination={{
        isPresented: Boolean(bindingDestination),
        onChanged: (presented) => { if (!presented) changeBindingPresentation(false); },
        content: bindingDestination === "samsung" ? (
          <SamsungAssistantPage
            key={`samsung:${bindingGenerationRef.current}`}
            bindings={visibleBindings}
            identityNotice={enhancementNotice}
            unsubscribeNotice={unsubscribeNotice}
            onSendCode={props.onSendCode}
            onBind={props.onBind}
          />
        ) : (
          <PhoneBindingPage
            bindings={props.bindings}
            key={`binding:${bindingGenerationRef.current}`}
            initialPhone={bindingTarget?.phone}
            purpose={bindingTarget ? "samsung" : undefined}
            onSendCode={props.onSendCode}
            onBind={bind}
          />
        ),
      }}
      toolbar={{
        topBarTrailing: (
          <Button
            title="添加手机号"
            systemImage="plus"
            labelStyle="iconOnly"
            action={add}
            disabled={busy}
          />
        ),
      }}
    >
      <Section
        header={
          <Text>
            {`手机号同步（${visibleBindings.length}/${EXPRESS_POLICY.sources.maxBindingsPerSource}）`}
          </Text>
        }
        footer={
          <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel">
            绑定手机号后，自动同步关联的快递信息。最多可绑定 {EXPRESS_POLICY.sources.maxBindingsPerSource} 个手机号。
          </Text>
        }
      >
        {visibleBindings.length ? (
          visibleBindings.map((binding) => (
            <HStack
              key={`${binding.source}:${binding.phone}`}
              spacing={12}
              padding={{ vertical: 6 }}
              trailingSwipeActions={{
                allowsFullSwipe: false,
                actions: [
                  <Button
                    title="解绑"
                    systemImage="minus.circle.fill"
                    role="destructive"
                    action={() => remove(binding)}
                    disabled={busy}
                  />,
                ],
              }}
            >
              <SettingsRowIcon systemName="phone.fill" backgroundColor={XIAOMI_BRAND_ORANGE} size={ACCOUNT_ICON_SIZE} />
              <Text font="body" monospacedDigit>
                {binding.phone}
              </Text>
              <Spacer />
              <Text font="footnote" foregroundStyle="secondaryLabel">
                已绑定
              </Text>
            </HStack>
          ))
        ) : (
          <VStack
            spacing={8}
            padding={{ vertical: 28 }}
            frame={{ maxWidth: "infinity" }}
          >
            <Image
              systemName="iphone"
              font={32}
              foregroundStyle="tertiaryLabel"
            />
            <Text font="subheadline" fontWeight="medium">尚未绑定手机号</Text>
            <Text font="footnote" foregroundStyle="secondaryLabel">
              点击右上角的添加按钮
            </Text>
          </VStack>
        )}
      </Section>
      <Section
        header={
          <HStack>
            <Text>更多数据源</Text>
            <Spacer />
            <SectionIconButton title="立即同步" symbol="arrow.clockwise" disabled={busy || !cloudSyncAvailable &&
              !Object.values(platformAccounts).some((item) => item?.state === "active")}
              action={() => void syncNow()} />
          </HStack>
        }
        footer={
          <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel">
            登录后可补充已绑定手机号关联快递的运单号、取件码、商品信息和预计送达时间。菜鸟和拼多多支持查看驿站身份码，拼多多支持同步在途快递，丰巢支持一键开柜。
          </Text>
        }
      >
        {PLATFORM_SOURCES.map((platform) => {
          const account = platformAccounts[platform];
          return (
            <PlatformAccountRow
              key={platform}
              platform={platform}
              title={PLATFORM_NAMES[platform]}
              subtitle={account === null ? "读取失败，点击重试" : account ? platformAccountSubtitle(account, platform) : ""}
              state={account?.state}
              syncing={syncingPlatforms.includes(platform)}
              disabled={busy || account === undefined}
              onTap={() => void managePlatform(platform)}
            />
          );
        })}
        <PlatformAccountRow
          platform="samsung"
          title="三星生活助手"
          subtitle={samsungSubtitle}
          state={samsungState}
          disabled={busy}
          onTap={openSamsung}
        />
      </Section>
      <Section
        header={<Text>{STATION_IDENTITY_SECTION_TITLE}</Text>}
        footer={
          <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel">
            {STATION_IDENTITY_FOOTER_TEXT}
          </Text>
        }
      >
        {STATION_IDENTITY_CHOICES.map(({ platform, title }) => (
          <Toggle
            key={platform}
            value={stationIdentity[platform]}
            onChanged={(enabled) => toggleStationIdentity(platform, enabled)}
            toggleStyle="switch"
          >
            <HStack spacing={12} padding={{ vertical: 4 }}>
              <StationIdentityMark asset={platform} size={ACCOUNT_ICON_SIZE} />
              <Text font="body">{title}</Text>
            </HStack>
          </Toggle>
        ))}
      </Section>
    </List>
  );
}

function PlatformAccountRow({ platform, title, subtitle, state, syncing, disabled, onTap }: {
  platform: ExpressPlatform | "samsung";
  title: string;
  subtitle: string;
  state?: AccountStatus["state"];
  syncing?: boolean;
  disabled: boolean;
  onTap: () => void;
}) {
  const copy = state ? {
    active: { status: "已登录", subtitle: "尚未同步" },
    expired: { status: "已失效", subtitle: platform === "samsung" ? "请重新登录" : "" },
    offline: { status: "未登录", subtitle: "" },
  }[state] : { status: "", subtitle: "" };
  return (
    <Button
      buttonStyle="plain"
      disabled={disabled}
      action={onTap}
    >
      <HStack spacing={12} padding={{ vertical: 6 }} contentShape="rect">
        {syncing ? (
          <ProgressView progressViewStyle="circular" frame={{ width: ACCOUNT_ICON_SIZE, height: ACCOUNT_ICON_SIZE }} />
        ) : (
          <PlatformIcon platform={platform} size={ACCOUNT_ICON_SIZE} />
        )}
        <VStack alignment="leading" spacing={3}>
          <Text font="body" fontWeight="medium" foregroundStyle="label">{formatCjkSpacing(title)}</Text>
          {subtitle || copy.subtitle ? (
            <Text font="footnote" lineSpacing={2} foregroundStyle="secondaryLabel">{formatCjkSpacing(subtitle || copy.subtitle)}</Text>
          ) : null}
        </VStack>
        <Spacer />
        <Text font="footnote" foregroundStyle="secondaryLabel" fixedSize={{ horizontal: true, vertical: false }}>
          {copy.status}
        </Text>
        <Image systemName="chevron.right" font={12} foregroundStyle="tertiaryLabel" />
      </HStack>
    </Button>
  );
}
