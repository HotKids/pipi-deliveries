package me.pipi.deliveries.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import me.pipi.deliveries.R;
import me.pipi.deliveries.data.CarrierRegistry;
import me.pipi.deliveries.network.ManualQueryRoutingPolicy;

import org.junit.Test;

public final class ExpressItemTest {
    @Test public void copyingPresentationPreservesSourceFieldsAndClearsOnlyStaleHints() {
        ExpressItem source = new ExpressItem(8L, "", "SYNTHETIC", "SF", "SF", StatusSemantic.TRANSIT,
                "Moving", "raw", "12:00", "[]", "note", "manual", "")
                .withSourceStatusStructured(true).withHeadlineDisplay("short");
        ExpressItem displayed = source.withAccountListMetadata("13800000000", 321L, true)
                .withSignedRetainedAt(123L).withDisplayStatus(StatusSemantic.DELIVERY, 678L);
        assertEquals("short", displayed.headlineDisplay());
        assertEquals(StatusSemantic.TRANSIT, displayed.sourceSemantic);
        assertFalse(displayed.statusStructured);
        ExpressItem changed = displayed.withStatusStructured(true).withHeadline("new", "13:00");
        assertEquals(null, changed.headlineDisplay());
        assertTrue(changed.statusStructured);
        assertTrue(changed.sourceStatusStructured);
        assertTrue(changed.sender);
        assertEquals(321L, changed.listOriginAtMs);
        assertEquals(123L, changed.signedRetainedAt);
        assertEquals("note", changed.remark);
        assertEquals("raw", source.latestDetail);
        assertEquals("short", source.headlineDisplay());
    }

    @Test public void rejectedPlatformCodeStillAllowsTheValidCarrierName() {
        ExpressItem item = new ExpressItem(
                14L, "", "SF1234567890123", "JDKD", "顺丰速运",
                StatusSemantic.TRANSIT, "运输中", "", "", "[]", "",
                "INTERFACE5", "", 1L, 2L, "INTERFACE5", "", "", "", true,
                "", "", "", "JingDong", false, "", 0L);
        assertEquals("顺丰速运", item.displayCompany());
        assertEquals("shunfeng", item.displayCourierCode());
        assertEquals(R.drawable.sf, item.displayIconResource());
        assertFalse(me.pipi.deliveries.background.AccountCarrierRecognition.needsRecognition(item));
        assertEquals("顺丰速运", sourceItem("INTERFACE5", "JingDong", "SF", "圆通速递").displayCompany());
    }

    @Test
    public void accountOrderIsPresentedAsShoppingOrder() {
        ExpressItem item = new ExpressItem(
                1L, "13800138000", "JDORDER00000001", "JD", "京东快递",
                StatusSemantic.ORDERED, "已下单", "订单已出库", "2026-08-16 10:00:00",
                "[]", "", "I5-JD", "", 1L, 2L, "I5-JD", "");

        assertEquals("京东购物", item.displayCompany());
        assertEquals(R.drawable.jdshopping, item.displayIconResource());
        assertEquals(StatusSemantic.ORDERED, item.sourceSemantic);
        assertEquals("已下单", item.displayStatus());
    }

    /** 订单阶段自己走完的账号订单写「已完成」，不写「已签收」（用户定 2026-09-06，三端同口径）。 */
    @Test
    public void unprojectedAccountOrderCompletionReadsAsOrderCompletion() {
        ExpressItem item = new ExpressItem(
                1L, "13800138000", "3610448002878202", "JD", "京东快递",
                StatusSemantic.COMPLETED, "已签收",
                "您的订单3610448002878202已完成，感谢您对京东的支持，欢迎再次光临。",
                "2026-09-07 20:48:38", "[]", "", "I5-JD", "", 1L, 2L, "I5-JD", "");

        assertTrue(item.isAccountOrder());
        assertEquals("已完成", item.displayStatus());
    }

    @Test
    public void bestSourceIdentityKeepsItsRawCodeButUsesTheFinalJituPresentation() {
        ExpressItem item = new ExpressItem(
                2L, "", "JT0000000000001", "HTKY", "百世快递",
                StatusSemantic.TRANSIT, "运输中", "已到达转运中心", "2026-08-18 10:00:00",
                "[]", "", "V4", "");

        assertEquals("百世快递", item.companyName);
        assertEquals("HTKY", item.courierCode);
        assertEquals("极兔速递", item.displayCompany());
    }

    @Test
    public void lateOrderProjectionChangesDisplayWithoutReplacingSourceIdentity() {
        ExpressItem item = new ExpressItem(
                3L, "", "1234567890123456", "JD", "京东购物",
                StatusSemantic.TRANSIT, "运输中", "", "", "[]", "",
                "I5-JD", "", 1L, 2L, "I5-JD", "", "v5", "route", true,
                "SF1234567890123", "顺丰速运", "[]");

        assertEquals("1234567890123456", item.waybill);
        assertEquals("SF1234567890123", item.displayWaybill());
        assertEquals("顺丰速运", item.displayCompany());
        assertEquals("shunfeng", item.displayCourierCode());
        assertEquals(CarrierRegistry.icon("SF", "顺丰速运"),
                item.displayIconResource());
    }

    @Test
    public void projectedWaybillWithoutCompanyNeverReusesTheAccountOrderCourier() {
        ExpressItem prefixed = projectedOrder("SF1234567890123");
        ExpressItem unknown = projectedOrder("1234567890123456");

        assertEquals("JingDong", prefixed.sourceProvider);
        assertTrue(prefixed.isInterface5ProjectedOrder());
        assertEquals("", prefixed.displayCourierCode());
        assertEquals("", unknown.displayCourierCode());
        assertEquals("", prefixed.displayCompany());
        assertEquals(R.drawable.ic_card_express_cp_default, prefixed.displayIconResource());
        assertFalse("jd".equalsIgnoreCase(prefixed.displayCourierCode()));
        assertFalse("jd".equalsIgnoreCase(unknown.displayCourierCode()));
    }

    @Test
    public void staleCarrierNormalizationUsesCurrentBuiltInPresentation() {
        ExpressItem item = new ExpressItem(
                5L, "", "JT0000000000002", "RAW", "原始名称",
                StatusSemantic.TRANSIT, "运输中", "快件运输中", "2026-08-30 10:00:00",
                "[]", "", "INTERFACE5", "", 1L, 2L, "INTERFACE5", "",
                "", "", false, "", "", "[]", "CaiNiao", false, "", 0L,
                StatusSemantic.TRANSIT,
                new CarrierNormalization(
                        "HTKY", "百世快递", "jtexpress", true, "old"));

        assertEquals("极兔速递", item.displayCompany());
        assertEquals("huitongkuaidi", item.displayCourierCode());
    }

    @Test
    public void projectedWaybillKeepsItsRecognizedCarrierWithoutAnAccountCarrierName() {
        assertProjectedSfCarrier("");
        assertProjectedSfCarrier("京东快递");
    }

    private void assertProjectedSfCarrier(String projectedName) {
        ExpressItem item = new ExpressItem(
                3L, "", "1234567890123456", "JD", "京东购物",
                StatusSemantic.TRANSIT, "运输中", "", "", "[]", "",
                "I5-JD", "", 1L, 2L, "I5-JD", "", "v5", "route", true,
                "SF1234567890123", projectedName, "[]", "JingDong", false, "", 0L,
                StatusSemantic.TRANSIT,
                new CarrierNormalization("SF", "顺丰速运", "shunfeng", true, "builtin"));
        assertEquals("顺丰速运", item.displayCompany());
        assertEquals("shunfeng", item.displayCourierCode());
        assertEquals(CarrierRegistry.icon("SF", "顺丰速运"), item.displayIconResource());
        assertFalse(me.pipi.deliveries.background.AccountCarrierRecognition.needsRecognition(item));
    }

    @Test
    public void emptyStoredPresentationStillRebuildsFromCurrentStandardCode() {
        ExpressItem item = new ExpressItem(
                6L, "", "SF0000000000001", "RAW", "原始名称",
                StatusSemantic.TRANSIT, "运输中", "快件运输中", "2026-08-30 10:00:00",
                "[]", "", "INTERFACE5", "", 1L, 2L, "INTERFACE5", "",
                "", "", false, "", "", "[]", "ShunFeng", false, "", 0L,
                StatusSemantic.TRANSIT,
                new CarrierNormalization("SF", "", "", true, "old"));

        assertEquals("顺丰速运", item.displayCompany());
        assertEquals("shunfeng", item.displayCourierCode());
    }

    @Test
    public void rawBuiltInCodeOverridesStaleNormalizationWithoutChangingStoredFields() {
        ExpressItem item = new ExpressItem(
                7L, "", "EY0000000000001", "EYB", "旧上游名称",
                StatusSemantic.TRANSIT, "运输中", "快件运输中", "2026-09-01 10:00:00",
                "[]", "", "INTERFACE5", "", 1L, 2L, "INTERFACE5", "",
                "", "", false, "", "", "[]", "CaiNiao", false, "", 0L,
                StatusSemantic.TRANSIT,
                new CarrierNormalization(
                        "YZPY", "邮政快递", "youzhengguonei", true, "worker@old"));

        assertEquals("EYB", item.courierCode);
        assertEquals("旧上游名称", item.companyName);
        assertEquals("EMS", item.displayCompany());
        assertEquals("ems", item.displayCourierCode());
        assertEquals(R.drawable.ems, item.displayIconResource());
    }

    @Test
    public void matchingExactInternalIdentityIsNotConsumedByRawPrefixRules() {
        ExpressItem item = new ExpressItem(
                8L, "", "JD0000000000001", "JDKY", "京东快运",
                StatusSemantic.TRANSIT, "运输中", "快件运输中", "2026-09-01 10:00:00",
                "[]", "", "MANUAL", "", 1L, 2L, "MANUAL", "",
                "", "", false, "", "", "[]", "moto", true, "moto", 1L,
                StatusSemantic.TRANSIT,
                new CarrierNormalization(
                        "JDKY", "京东快运", "jingdongkuaiyun", true, "builtin"));

        assertEquals("JDKY", item.courierCode);
        assertEquals("京东快运", item.displayCompany());
        assertEquals("jingdongkuaiyun", item.displayCourierCode());
        assertEquals(R.drawable.jd, item.displayIconResource());
    }

    @Test
    public void rawJdPrefixUsesJdQueryIdentityWithoutChangingStoredCode() {
        ExpressItem item = new ExpressItem(
                9L, "", "JD0000000000002", "JDVD", "旧上游名称",
                StatusSemantic.TRANSIT, "运输中", "快件运输中", "2026-09-01 10:00:00",
                "[]", "", "INTERFACE5", "", 1L, 2L, "INTERFACE5", "",
                "", "", false, "", "", "[]", "CaiNiao", false, "", 0L,
                StatusSemantic.TRANSIT,
                new CarrierNormalization(
                        "", "", "", false, "worker@old"));

        assertEquals("JDVD", item.courierCode);
        assertEquals("京东快递", item.displayCompany());
        assertEquals("jd", item.displayCourierCode());
        assertEquals(R.drawable.jd, item.displayIconResource());
    }

    @Test
    public void interface5ShunFengSourceNormalizesOwnerAndProvider() {
        assertTrue(sourceItem("INTERFACE5", "ShunFeng", "ZTO", "中通快递")
                .isInterface5ShunFengSource());
        assertTrue(sourceItem("interface5", "shunfeng", "SF", "顺丰速运")
                .isInterface5ShunFengSource());
        assertFalse(sourceItem("INTERFACE6", "ShunFeng", "SF", "顺丰速运")
                .isInterface5ShunFengSource());
        assertFalse(sourceItem("INTERFACE5", "CaiNiao", "SF", "顺丰速运")
                .isInterface5ShunFengSource());
        assertFalse(sourceItem(
                "INTERFACE5", "ShunFeng", "SF", "顺丰速运", true)
                .isInterface5ShunFengSource());
    }

    @Test
    public void sfAndJdManualTakeoverWorksAcrossAccountInterfacesButNeverForCainiao() {
        assertTrue(sourceItem("INTERFACE6", "ShunFeng", "SF", "顺丰速运")
                .usesSourceManualTakeover());
        assertTrue(sourceItem("INTERFACE5", "JingDong", "JD", "京东快递")
                .usesSourceManualTakeover());
        assertFalse(sourceItem("INTERFACE6", "CaiNiao", "ZTO", "中通快递")
                .usesSourceManualTakeover());
    }

    @Test
    public void cainiaoSourceDependsOnBusinessSourceNotCarrierAndExcludesManualRows() {
        assertTrue(sourceItem("INTERFACE5", "CaiNiao", "SF", "顺丰速运")
                .isCainiaoSource());
        assertFalse(sourceItem("INTERFACE5", "ShunFeng", "ZTO", "中通快递")
                .isCainiaoSource());
        assertFalse(sourceItem("KD-100", "CaiNiao", "ZTO", "中通快递", true)
                .isCainiaoSource());
    }

    @Test
    public void liteNeverStartsMotoAcrossAccountOrCarrierIdentities() {
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE5", "CaiNiao", "SF", "顺丰速运")));
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE5", "CaiNiao", "SFEXPRESS", "顺丰速运")));
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE5", "CaiNiao", "JD", "京东快递")));
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE5", "CaiNiao", "JDLEX", "京东快递")));
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE6", "CaiNiao", "JDVD", "京东快递")));
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE5", "ShunFeng", "JD", "京东快递")));
        assertFalse(ManualQueryRoutingPolicy.includesMoto(
                sourceItem("INTERFACE5", "JingDong", "ZTO", "中通快递")));
    }

    @Test
    public void interface5AccountTimelineRequiresItsSupportedDetailCapability() {
        assertTrue(sourceItem(
                "INTERFACE5", "CaiNiao", "ZTO", "中通快递",
                false, "pipi-route:v5").usesInterface5AccountTimeline());
        assertTrue(sourceItem(
                "INTERFACE5", "CaiNiao", "ZTO", "中通快递",
                false, "https://detail.cainiao.com/parcel?secretKey=test")
                .usesInterface5AccountTimeline());
        assertFalse(sourceItem(
                "INTERFACE5", "CaiNiao", "ZTO", "中通快递",
                false, "").usesInterface5AccountTimeline());
        assertFalse(sourceItem(
                "INTERFACE5", "ShunFeng", "SF", "顺丰速运",
                false, "https://example.invalid/detail")
                .usesInterface5AccountTimeline());
        assertFalse(sourceItem(
                "INTERFACE6", "", "ZTO", "中通快递",
                false, "pipi-route:v5").usesInterface5AccountTimeline());
        assertTrue(sourceItem(
                "I5-JD", "JingDong", "JD", "京东购物",
                false, "").usesInterface5AccountTimeline());
    }

    private static ExpressItem projectedOrder(String projectedWaybill) {
        return new ExpressItem(
                3L, "", "1234567890123456", "JD", "京东购物",
                StatusSemantic.TRANSIT, "运输中", "", "", "[]", "",
                "I5-JD", "", 1L, 2L, "I5-JD", "", "v5", "route", true,
                projectedWaybill, "", "[]", "JingDong");
    }

    private static ExpressItem sourceItem(
            String owner, String provider, String courierCode, String companyName) {
        return sourceItem(owner, provider, courierCode, companyName, false);
    }

    private static ExpressItem sourceItem(
            String owner, String provider, String courierCode, String companyName,
            boolean manuallyAdded) {
        return sourceItem(owner, provider, courierCode, companyName, manuallyAdded, "");
    }

    private static ExpressItem sourceItem(
            String owner, String provider, String courierCode, String companyName,
            boolean manuallyAdded, String detailUrl) {
        return new ExpressItem(
                4L, "", "WAYBILL", courierCode, companyName,
                StatusSemantic.TRANSIT, "运输中", "快件运输中", "2026-08-24 10:00:00",
                "[]", "", owner, detailUrl, 1L, 2L, owner, "", "", "", true,
                "", "", "", provider, manuallyAdded, "", 0L);
    }
}
