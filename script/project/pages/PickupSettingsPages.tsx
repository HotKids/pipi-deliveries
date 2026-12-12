import { AppEvents, HStack, Link, List, Picker, Section, Spacer, Text, Toggle, VStack, useEffect, useRef, useState } from "scripting";
import { ParcelActivityPreviewCard } from "../components/PickupTabCard";
import { SectionIconButton } from "../components/SectionIconButton";
import {
  onParcelActivityChanged,
  parcelActivityStatus,
  setParcelLockScreenStyle,
  startAllParcelActivities,
  startParcelActivityPreview,
  stopParcelActivity,
  stopParcelActivityPreview,
} from "../services/parcel-live-activity";
import { ParcelActivityError } from "../services/parcel-activity-action";
import type { ParcelLockScreenStyle } from "../services/parcel-card-appearance";
import { PICKUP_TAB_TITLE } from "../services/parcel-pickup";
import { SCREEN_SHORTCUT_INSTALL_URL, SMS_SHORTCUT_INSTALL_URL } from "../services/shortcut-capture";
import { transientToast } from "../services/ui-feedback";

export function ParcelShortcutPage() {
  return (
    <List navigationTitle="快捷指令" navigationBarTitleDisplayMode="inline">
      <Section
        header={<Text>截屏识别</Text>}
        footer={
          <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel">
            {`运单在后台查询，通知显示最新轨迹。需验证时，在通知中输入手机尾号。没有运单号也能识别驿站、丰巢取件码和退换货寄件码。寄件卡可记录上门时间和承运商。取件码、寄件码和取餐码存入「${PICKUP_TAB_TITLE}」。`}
          </Text>
        }
      >
        <Link url={SCREEN_SHORTCUT_INSTALL_URL}>
          <Text>添加 Pipi 快捷指令</Text>
        </Link>
        <VStack alignment="leading" spacing={8}>
          <Text font="subheadline" lineSpacing={3}>查看物流、退换货或取餐订单时，可通过控制中心、操作按钮或轻点背面运行 Pipi。</Text>
          <Text font="subheadline" lineSpacing={3}>如需补扫二维码，请在提示后 3 秒内打开取餐码。</Text>
        </VStack>
      </Section>
      <Section
        header={<Text>短信识别</Text>}
        footer={
          <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel">
            {`新取件码自动存入「${PICKUP_TAB_TITLE}」。通知显示取件码和地点，点按可查看取件卡。\n\n快捷指令有更新时，按提示选择「替换」。`}
          </Text>
        }
      >
        <Link url={SMS_SHORTCUT_INSTALL_URL}>
          <Text>添加 Pipi SMS 快捷指令</Text>
        </Link>
        <VStack alignment="leading" spacing={8}>
          <Text font="subheadline" lineSpacing={3}>添加 Pipi SMS 后，启用指令顶部的「收到信息」自动化。</Text>
          <Text font="subheadline" lineSpacing={3}>如未显示触发条件，新建「信息」自动化，设为包含「取件」时立即运行。添加「运行快捷指令」操作，选择 Pipi SMS，传入信息的「内容」。</Text>
        </VStack>
      </Section>
    </List>
  );
}

export function ParcelActivityPage() {
  const [activity, setActivity] = useState({
    showAll: false, previewing: false, lockScreenStyle: "dynamic" as ParcelLockScreenStyle,
  });
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    function reload() {
      void parcelActivityStatus(false).then(status => {
        if (mounted.current) setActivity(status);
      }).catch(() => {
        if (mounted.current) setNotice("实时活动状态读取失败");
      }).finally(() => {
        if (mounted.current) setBusy(false);
      });
    }
    reload();
    const unsubscribe = onParcelActivityChanged(change => { if (change.kind === "preview") reload(); });
    const observe = (phase: "active" | "inactive" | "background") => {
      if (phase === "active") reload();
    };
    AppEvents.scenePhase.addListener(observe);
    return () => {
      mounted.current = false;
      unsubscribe();
      AppEvents.scenePhase.removeListener(observe);
    };
  }, []);

  // Only the service's own messages reach the page; a host or storage error shows the fallback (G-HIGH-18). A page
  // that has gone away while the action ran is left alone.
  async function change(action: () => Promise<void>, lockScreenStyle?: ParcelLockScreenStyle) {
    if (busy) return;
    setBusy(true);
    if (lockScreenStyle) setActivity(current => ({ ...current, lockScreenStyle }));
    try {
      await action();
    } catch (error) {
      if (mounted.current) {
        setNotice(error instanceof ParcelActivityError && error.message ? error.message : "实时活动操作失败，请稍后重试");
      }
    } finally {
      if (mounted.current) {
        try {
          const status = await parcelActivityStatus(false);
          if (mounted.current) setActivity(status);
        } catch {
          if (mounted.current) setNotice("实时活动状态读取失败");
        } finally {
          if (mounted.current) setBusy(false);
        }
      }
    }
  }

  const closePreview = () => void change(stopParcelActivityPreview);
  return (
    <List navigationTitle="实时活动" navigationBarTitleDisplayMode="inline" toast={transientToast(notice, setNotice)}>
      <Section>
        <Toggle title="实时活动" value={activity.showAll} disabled={busy}
          onChanged={(enabled) => void change(enabled ? startAllParcelActivities : stopParcelActivity)} />
      </Section>
      <Section>
        <Picker title="锁屏样式" value={activity.lockScreenStyle} pickerStyle="menu" disabled={busy}
          onChanged={(value: string) => {
            const style = value as ParcelLockScreenStyle;
            void change(() => setParcelLockScreenStyle(style), style);
          }}>
          <Text tag="dynamic">动态</Text>
          <Text tag="black">纯黑</Text>
          <Text tag="white">纯白</Text>
        </Picker>
      </Section>
      <Section header={
        <HStack>
          <Text>锁屏预览</Text>
          <Spacer />
          <SectionIconButton
            title={activity.previewing ? "结束预览" : "开始预览"}
            symbol={activity.previewing ? "stop.circle" : "play.circle"}
            disabled={busy}
            action={activity.previewing ? closePreview : () => void change(startParcelActivityPreview)}
          />
        </HStack>
      }>
        <ParcelActivityPreviewCard lockScreenStyle={activity.lockScreenStyle}
          onComplete={activity.previewing ? closePreview : undefined} actionPending={busy} />
      </Section>
    </List>
  );
}
