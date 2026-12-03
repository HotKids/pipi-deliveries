package me.pipi.deliveries.feature.express;

import static org.junit.Assert.*;
import android.app.Application;
import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import me.pipi.deliveries.model.*;
import me.pipi.deliveries.data.TimelineSlot;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE, application = Application.class)
public class ExpressCainiaoTimelineParserTest {
    private static ExpressItem carrierOwner(String waybill, String courierCode, String companyName) {
        return new ExpressItem(10L, "", waybill, courierCode, companyName,
                StatusSemantic.TRANSIT, "运输中", "运输中", "2026-09-09 10:00:00",
                "[]", "", "INTERFACE5", "", 1L, 2L, "INTERFACE5", "INTERFACE5",
                "v5", "", true, "", "", "", "CaiNiao", false, "", 0L);
    }

    private static boolean isNodeAvailable() {
        try {
            Process proc = new ProcessBuilder("node", "--version")
                    .redirectErrorStream(true)
                    .start();
            try (InputStream in = proc.getInputStream()) {
                byte[] buf = new byte[256];
                while (in.read(buf) != -1) {
                    // Drain version output.
                }
            }
            return proc.waitFor() == 0;
        } catch (IOException | InterruptedException ignored) {
            if (ignored instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            return false;
        }
    }

    private static void runNodeHarness(String harness, String scriptDefault, String scriptPreferredHtky)
            throws Exception {
        ProcessBuilder pb = new ProcessBuilder("node", "-e", harness);
        pb.environment().put("BRAND_CHAIN_SCRIPT", scriptDefault);
        pb.environment().put("BRAND_CHAIN_SCRIPT_HTKY", scriptPreferredHtky);
        pb.redirectErrorStream(true);
        Process proc = pb.start();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = proc.getInputStream()) {
            byte[] buf = new byte[1024];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        }
        assertEquals(new String(out.toByteArray(), StandardCharsets.UTF_8), 0, proc.waitFor());
    }

    @Before public void resetRememberedBrands() {
        ExpressCainiaoTimelineParser.clearRememberedBrandCodesForTest();
        Application app = RuntimeEnvironment.getApplication();
        if (app != null) {
            app.getSharedPreferences("pipi_cainiao_brand_v1", Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .commit();
        }
    }

    @Test public void minutePrecisionDomMatchesIosAndCannotSupplyStructuredStatus() {
        ExpressItem owner = ExpressInterfaceDetailPolicyTest.owner("INTERFACE5", "CaiNiao");
        ExpressQueryResult result = ExpressCainiaoTimelineParser.parse(
                "{\"extractionSource\":\"dom\",\"statusText\":\"已签收\",\"tracks\":["
                        + "{\"timeText\":\"2026-09-09 09:12\",\"detail\":\"已揽收\"}]}", owner);
        assertNotNull(result);
        assertEquals("2026-09-09 09:12:00", result.latestTime);
        assertEquals(owner.displayWaybill(), result.waybill);
        assertEquals(TimelineSlot.CN_H5, result.timelineProvider);
        assertEquals(StatusSemantic.UNKNOWN, result.semantic);
        assertFalse(result.structuredStatusEvidence);
        assertEquals(0L, result.statusEventTime);
    }

    @Test public void vueKeepsForecastRowsAndUsesOnlyTimedProviderNodes() {
        ExpressQueryResult result = ExpressCainiaoTimelineParser.parse(
                "{\"extractionSource\":\"vue\",\"tracks\":["
                        + "{\"timeText\":\"2026/09/09 09:12:00\",\"detail\":\"预计明日送达\"},"
                        + "{\"timeText\":\"invalid\",\"detail\":\"已签收\"},"
                        + "{\"timeText\":\"2026-09-08 09:12:00\",\"detail\":\"已揽收\"}]}",
                ExpressInterfaceDetailPolicyTest.owner("INTERFACE5", "CaiNiao"));
        assertNotNull(result);
        assertEquals(2, ExpressTimeline.parse(result.tracksJson, "", "").size());
        assertEquals("预计明日送达", result.latestDetail);
    }

    @Test public void missingFirstPartyExtractionIsNotAValidPackage() {
        assertNull(ExpressCainiaoTimelineParser.parse(
                "{\"extractionSource\":\"none\",\"tracks\":[{\"timeText\":\"2026-09-09 09:12\",\"detail\":\"已揽收\"}]}",
                ExpressInterfaceDetailPolicyTest.owner("INTERFACE5", "CaiNiao")));
    }

    @Test public void brandChainOnlyInstallsForJtFamilyCarriersAndReadScriptNeverInvokesInternalMethods()
            throws Exception {
        String jtWaybill = "JT0000000091426";
        assertTrue(ExpressCainiaoTimelineParser.shouldInstallBrandChain(
                carrierOwner(jtWaybill, "JT", "极兔速递"),
                "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=" + jtWaybill));
        assertTrue(ExpressCainiaoTimelineParser.shouldInstallBrandChain(
                carrierOwner(jtWaybill, "htky", "百世快运"),
                "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=" + jtWaybill));
        assertTrue(ExpressCainiaoTimelineParser.shouldInstallBrandChain(
                carrierOwner(jtWaybill, "JTSD", "极兔速递"),
                "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=" + jtWaybill));
        assertTrue(ExpressCainiaoTimelineParser.shouldInstallBrandChain(
                carrierOwner(jtWaybill, "", ""),
                "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=" + jtWaybill + "&cpCode=HTKY"));

        for (String nonJt : new String[] {"SF", "YTO", "ZTO", "STO", "YD", "EMS"}) {
            assertFalse("Must not install brand chain for " + nonJt,
                    ExpressCainiaoTimelineParser.shouldInstallBrandChain(
                            carrierOwner("TEST0000001234", nonJt, nonJt),
                            "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=TEST0000001234&cpCode=" + nonJt));
        }
        assertFalse(ExpressCainiaoTimelineParser.shouldInstallBrandChain(
                carrierOwner("TEST0000001234", "", ""),
                "https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=TEST0000001234"));

        String readJs = ExpressCainiaoTimelineParser.readScript();
        assertFalse(readJs.contains("installBrandChain"));
        assertFalse(readJs.contains("_fetchData"));
        assertFalse(readJs.contains("fetchDetail"));
        assertFalse(readJs.contains("loadData"));

        Path captureSource = Paths.get("src/main/java/me/pipi/deliveries/feature/express/ExpressAutomaticTimelineCapture.java");
        if (!Files.exists(captureSource)) {
            captureSource = Paths.get("app/src/main/java/me/pipi/deliveries/feature/express/ExpressAutomaticTimelineCapture.java");
        }
        String captureJava = new String(Files.readAllBytes(captureSource), StandardCharsets.UTF_8);
        assertTrue(captureJava.contains("TimelineSlot.CN_H5.equals(provider)"));
        assertTrue(captureJava.contains("ExpressCainiaoTimelineParser.shouldInstallBrandChain(owner, route)"));
        assertTrue(captureJava.contains("ExpressCainiaoTimelineParser.shouldInstallBrandChain(owner, url)"));
        assertTrue(captureJava.contains("ExpressCainiaoTimelineParser.brandChainScript(preferredBrand)"));
        assertTrue(captureJava.contains("\"https://cainiao.com\""));
        assertTrue(captureJava.contains("\"https://*.cainiao.com\""));
        assertTrue(captureJava.contains("\"https://taobao.com\""));
        assertTrue(captureJava.contains("\"https://*.taobao.com\""));
    }

    @Test public void parseRemembersMatchedBrandPerWaybillWithoutRewritingStoredCarrierCode() {
        Application app = RuntimeEnvironment.getApplication();
        String waybill = "JT0000000082519";
        ExpressItem jtOwner = carrierOwner(waybill, "JT", "极兔速递");
        assertEquals("", ExpressCainiaoTimelineParser.rememberedBrandCode(app, waybill));

        ExpressQueryResult parsed = ExpressCainiaoTimelineParser.parse(
                "{\"extractionSource\":\"vue\",\"matchedBrandCode\":\"HTKY\",\"tracks\":["
                        + "{\"timeText\":\"2026-12-01 12:30:00\",\"detail\":\"快件已到达中转中心\"}]}",
                jtOwner,
                app);
        assertNotNull(parsed);
        assertEquals("JT", parsed.courierCode);
        assertEquals("HTKY", ExpressCainiaoTimelineParser.rememberedBrandCode(app, waybill));

        ExpressCainiaoTimelineParser.clearRememberedBrandCodesForTest();
        assertEquals("HTKY", ExpressCainiaoTimelineParser.rememberedBrandCode(app, waybill));
    }

    @Test public void rememberedBrandCacheEvictsOldestByTimestampAndClearsOnDeleteReuseAndClearAll() {
        Application app = RuntimeEnvironment.getApplication();
        ExpressCainiaoTimelineParser.clearAllRememberedBrandCodes(app);

        String oldestWaybill = "JT0000000000001";
        ExpressCainiaoTimelineParser.rememberBrandCode(app, oldestWaybill, "HTKY");
        for (int i = 2; i <= 256; i++) {
            ExpressCainiaoTimelineParser.rememberBrandCode(
                    app, String.format("JT000000000%04d", i), "JT");
        }
        // Touch #1 so #2 becomes the oldest by timestamp!
        assertEquals("HTKY", ExpressCainiaoTimelineParser.rememberedBrandCode(app, oldestWaybill));
        String secondWaybill = String.format("JT000000000%04d", 2);
        ExpressCainiaoTimelineParser.rememberBrandCode(app, "JT0000000009999", "JTSD");

        // Clear in-memory map to verify SharedPreferences persisted eviction order:
        ExpressCainiaoTimelineParser.clearRememberedBrandCodesForTest();
        assertEquals("Touched entry #1 must survive capacity eviction",
                "HTKY", ExpressCainiaoTimelineParser.rememberedBrandCode(app, oldestWaybill));
        assertEquals("Oldest untouched entry #2 must be evicted first when capacity 256 is exceeded",
                "", ExpressCainiaoTimelineParser.rememberedBrandCode(app, secondWaybill));
        assertEquals("Newly inserted entry #9999 must be persisted",
                "JTSD", ExpressCainiaoTimelineParser.rememberedBrandCode(app, "JT0000000009999"));

        // Verify ExpressRepository.delete and ExpressRepository.clearAllData clear remembered brand codes:
        org.robolectric.util.ReflectionHelpers.setStaticField(
                me.pipi.deliveries.data.ExpressRepository.class, "instance", null);
        app.deleteDatabase(me.pipi.deliveries.data.ExpressDatabase.DATABASE);
        me.pipi.deliveries.data.ExpressRepository repo = me.pipi.deliveries.data.ExpressRepository.get(app);
        String deleteTarget = "JT0000000051111";
        String surviveTarget = "JT0000000052222";
        ExpressCainiaoTimelineParser.rememberBrandCode(app, deleteTarget, "HTKY");
        ExpressCainiaoTimelineParser.rememberBrandCode(app, surviveTarget, "JT");
        repo.bindPhoneLocally("13800000000", "interface5");
        String recentTime = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")
                .withZone(java.time.ZoneId.of("Asia/Shanghai"))
                .format(java.time.Instant.ofEpochMilli(System.currentTimeMillis() - 60_000L));
        repo.saveInterface5(new ExpressQueryResult(
                deleteTarget, "JT", "极兔速递", StatusSemantic.PICKED,
                recentTime, "快件已揽收",
                "[{\"time\":\"" + recentTime + "\",\"context\":\"快件已揽收\"}]",
                "", "13800000000", TimelineSlot.V5_QUERY, "", "", "CaiNiao")
                .withManualStatusEvidence(StatusSemantic.PICKED.label, true), "13800000000");
        ExpressItem savedRow = repo.findByWaybill(deleteTarget, "interface5");
        assertNotNull(savedRow);
        repo.delete(savedRow.rowId);
        assertEquals("Deleting parcel row clears remembered Cainiao brandCode",
                "", ExpressCainiaoTimelineParser.rememberedBrandCode(app, deleteTarget));
        assertEquals("Other parcel's remembered Cainiao brandCode stays intact",
                "JT", ExpressCainiaoTimelineParser.rememberedBrandCode(app, surviveTarget));

        // 6.7 line 276: repeated in-memory cache hits within 5m must NOT rewrite SharedPreferences!
        android.content.SharedPreferences brandPrefs =
                app.getSharedPreferences("pipi_cainiao_brand_v1", Context.MODE_PRIVATE);
        java.util.Map<String, ?> snapshotBeforeHits = new java.util.HashMap<>(brandPrefs.getAll());
        assertEquals("JT", ExpressCainiaoTimelineParser.rememberedBrandCode(app, surviveTarget));
        assertEquals("JT", ExpressCainiaoTimelineParser.rememberedBrandCode(app, surviveTarget));
        assertEquals("In-memory cache hits within 5m must not rewrite SharedPreferences",
                snapshotBeforeHits, brandPrefs.getAll());

        // Clear all remembered brandCodes via ExpressCainiaoTimelineParser (6.7 line 272):
        ExpressCainiaoTimelineParser.clearAllRememberedBrandCodes(app);
        assertEquals("clearAllRememberedBrandCodes clears all remembered Cainiao brandCodes",
                "", ExpressCainiaoTimelineParser.rememberedBrandCode(app, surviveTarget));
    }

    @Test public void brandChainScriptUnifiesRetryCallbacksMemoryRiskStopAndFirstNormalRetention() throws Exception {
        Assume.assumeTrue("Skipping JS VM assertions because node is not available on PATH", isNodeAvailable());

        Application app = RuntimeEnvironment.getApplication();
        String waybillRemembered = "JT0000000082519";
        ExpressItem jtOwner = carrierOwner(waybillRemembered, "JT", "极兔速递");
        String scriptDefault = ExpressCainiaoTimelineParser.brandChainScript(
                ExpressCainiaoTimelineParser.rememberedBrandCode(app, waybillRemembered));
        assertTrue(scriptDefault.contains("mtop.cainiao.ld.detail.h5.mailno.rescode.get"));
        assertTrue(scriptDefault.contains("[\"JT\", \"HTKY\"]"));
        assertFalse(scriptDefault.contains("secretKey"));

        // Simulate 1st capture succeeding on HTKY and persisting HTKY for the 2nd open.
        ExpressCainiaoTimelineParser.parse(
                "{\"extractionSource\":\"vue\",\"matchedBrandCode\":\"HTKY\",\"tracks\":["
                        + "{\"timeText\":\"2026-12-01 12:30:00\",\"detail\":\"已揽收\"}]}",
                jtOwner,
                app);
        String scriptSecondOpen = ExpressCainiaoTimelineParser.brandChainScript(
                ExpressCainiaoTimelineParser.rememberedBrandCode(app, waybillRemembered));

        String harness = "const assert = require('node:assert/strict');\n"
                + "const vm = require('node:vm');\n"
                + "const script = process.env.BRAND_CHAIN_SCRIPT;\n"
                + "const scriptHtky = process.env.BRAND_CHAIN_SCRIPT_HTKY;\n"
                + "(async () => {\n"
                + "  const jtNo = 'JT0000000091426';\n"
                + "  const memNo = 'JT0000000082519';\n"
                + "  const cbNo = 'JT0000000073614';\n"
                + "  const makeCtx = (mailNo, cpCode, bootScript) => {\n"
                + "    const ctx = { URL, Promise, Object, Array, Set, JSON, String, window: { location: { href: 'https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=' + mailNo + '&cpCode=' + cpCode } } };\n"
                + "    ctx.window.window = ctx.window;\n"
                + "    vm.runInNewContext(bootScript, ctx);\n"
                + "    return ctx;\n"
                + "  };\n"
                + "  // 1) JT empty/matching-mailNo-without-tracks -> HTKY succeeds; 2nd open tries remembered HTKY first\n"
                + "  const seenOpen1 = [];\n"
                + "  const ctxOpen1 = makeCtx(memNo, 'JT', script);\n"
                + "  ctxOpen1.window.lib = { mtop: { request(opts) {\n"
                + "    const reqData = typeof opts.data === 'string' ? JSON.parse(opts.data) : opts.data;\n"
                + "    seenOpen1.push(reqData.brandCode);\n"
                + "    if (reqData.brandCode === 'JT') {\n"
                + "      return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { detailViewList: [{ mailNo: memNo, detailList: [] }] } });\n"
                + "    }\n"
                + "    return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { detailViewList: [{ mailNo: memNo, detailList: [{ time: '2026-12-01 10:00:00', standerdDesc: '已揽收' }] }] } });\n"
                + "  } } };\n"
                + "  const resOpen1 = await ctxOpen1.window.lib.mtop.request({ api: 'MTOP.CAINIAO.LD.DETAIL.H5.MAILNO.RESCODE.GET', data: JSON.stringify({ mailNo: memNo, brandCode: 'JT' }) });\n"
                + "  assert.deepEqual(seenOpen1, ['JT', 'HTKY']);\n"
                + "  assert.equal(ctxOpen1.window.__pipiMatchedCainiaoBrandCode, 'HTKY');\n"
                + "  assert.equal(resOpen1.data.detailViewList[0].detailList.length, 1);\n"
                + "  // Same-page refresh also tries HTKY first\n"
                + "  seenOpen1.length = 0;\n"
                + "  await ctxOpen1.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: memNo, brandCode: 'JT' } });\n"
                + "  assert.deepEqual(seenOpen1, ['HTKY']);\n"
                + "  // 2nd open in a fresh WebView using remembered brandCode tries HTKY first!\n"
                + "  const seenOpen2 = [];\n"
                + "  const ctxOpen2 = makeCtx(memNo, 'JT', scriptHtky);\n"
                + "  ctxOpen2.window.lib = { mtop: { request(opts) {\n"
                + "    seenOpen2.push(opts.data.brandCode);\n"
                + "    return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { detailViewList: [{ mailNo: memNo, detailList: [{ time: '2026-12-01 10:00:00', standerdDesc: '已揽收' }] }] } });\n"
                + "  } } };\n"
                + "  await ctxOpen2.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: memNo, brandCode: 'JT' } });\n"
                + "  assert.deepEqual(seenOpen2, ['HTKY']);\n"
                + "  // 2) JTSD retries JT -> HTKY -> JTSD when JT rejects S47 and HTKY returns empty\n"
                + "  const seenJtsd = [];\n"
                + "  const ctxJtsd = makeCtx(jtNo, 'JTSD', script);\n"
                + "  ctxJtsd.window.lib = { mtop: { request(opts) {\n"
                + "    seenJtsd.push(opts.data.brandCode);\n"
                + "    if (opts.data.brandCode === 'JT') return Promise.reject({ ret: ['S47::签名不匹配'] });\n"
                + "    if (opts.data.brandCode === 'HTKY') return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { detailViewList: [] } });\n"
                + "    return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { detailViewList: [{ mailNo: jtNo, detailList: [{ time: '2026-12-01 11:00:00', standerdDesc: '运输中' }] }] } });\n"
                + "  } } };\n"
                + "  await ctxJtsd.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'JTSD' } });\n"
                + "  assert.deepEqual(seenJtsd, ['JT', 'HTKY', 'JTSD']);\n"
                + "  // 3) Callback-style mtop.request (opts.success/opts.failure & positional callbacks)\n"
                + "  const seenCb = [];\n"
                + "  const cbEvents = [];\n"
                + "  const ctxCb = makeCtx(cbNo, 'JT', script);\n"
                + "  ctxCb.window.lib = { mtop: { request(opts) {\n"
                + "    seenCb.push(opts.data.brandCode);\n"
                + "    if (opts.data.brandCode === 'JT') {\n"
                + "      opts.failure({ ret: ['S47::密钥非法'] });\n"
                + "      return undefined;\n"
                + "    }\n"
                + "    opts.success({ ret: ['SUCCESS::调用成功'], data: { detailViewList: [{ mailNo: cbNo, detailList: [{ time: '2026-12-01 12:00:00', standerdDesc: '派送中' }] }] } });\n"
                + "    return undefined;\n"
                + "  } } };\n"
                + "  await new Promise((resolve, reject) => {\n"
                + "    ctxCb.window.lib.mtop.request({\n"
                + "      api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get',\n"
                + "      data: { mailNo: cbNo, brandCode: 'JT' },\n"
                + "      success(res) { cbEvents.push('ok:' + res.data.detailViewList[0].detailList[0].standerdDesc); resolve(); },\n"
                + "      failure(err) { cbEvents.push('err'); reject(err); },\n"
                + "    });\n"
                + "  });\n"
                + "  assert.deepEqual(seenCb, ['JT', 'HTKY']);\n"
                + "  assert.deepEqual(cbEvents, ['ok:派送中']);\n"
                + "  // 4) Risk control stops immediately (both rejected RGV587_ERROR and HTTP-200 挤爆)\n"
                + "  const seenRisk = [];\n"
                + "  const ctxRisk = makeCtx(jtNo, 'HTKY', script);\n"
                + "  let mode = 'reject_rgv';\n"
                + "  ctxRisk.window.lib = { mtop: { request(opts) {\n"
                + "    seenRisk.push(opts.data.brandCode);\n"
                + "    if (mode === 'reject_rgv') return Promise.reject({ ret: ['RGV587_ERROR::SM::风控'] });\n"
                + "    if (mode === 'resolve_crowded') return Promise.resolve({ ret: ['FAIL_BIZ_CROWDED::被挤爆啦，请稍后再试'], data: {} });\n"
                + "    return Promise.reject({ ret: ['S47::' + opts.data.brandCode] });\n"
                + "  } } };\n"
                + "  await assert.rejects(ctxRisk.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'HTKY' } }));\n"
                + "  assert.deepEqual(seenRisk, ['JT']);\n"
                + "  seenRisk.length = 0;\n"
                + "  mode = 'resolve_crowded';\n"
                + "  const crowdedRes = await ctxRisk.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'HTKY' } });\n"
                + "  assert.deepEqual(seenRisk, ['JT']);\n"
                + "  assert.ok(crowdedRes.ret[0].includes('挤爆'));\n"
                + "  // 5) J-11(1): When JT answers normally with empty tracks and HTKY rejects, retain JT's first normal response\n"
                + "  const seenFirstNormal = [];\n"
                + "  const ctxFirstNormal = makeCtx(jtNo, 'JT', script);\n"
                + "  ctxFirstNormal.window.lib = { mtop: { request(opts) {\n"
                + "    seenFirstNormal.push(opts.data.brandCode);\n"
                + "    if (opts.data.brandCode === 'JT') {\n"
                + "      return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { marker: 'jt-normal-empty', detailViewList: [] } });\n"
                + "    }\n"
                + "    return Promise.reject({ ret: ['S47::签名不匹配'] });\n"
                + "  } } };\n"
                + "  const keptNormal = await ctxFirstNormal.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'JT' } });\n"
                + "  assert.deepEqual(seenFirstNormal, ['JT', 'HTKY']);\n"
                + "  assert.equal(keptNormal.data.marker, 'jt-normal-empty');\n"
                + "  // 6) I-5(1): JT succeeds on first try without touching HTKY\n"
                + "  const seenJtFirst = [];\n"
                + "  const ctxJtFirst = makeCtx(jtNo, 'HTKY', script);\n"
                + "  ctxJtFirst.window.lib = { mtop: { request(opts) {\n"
                + "    seenJtFirst.push(opts.data.brandCode);\n"
                + "    return Promise.resolve({ ret: ['SUCCESS::调用成功'], data: { detailInfoList: [{ mailNo: jtNo, detailList: [], transitList: [{ time: '2026-12-02 09:00:00', message: '极兔营业网点已揽收' }] }] } });\n"
                + "  } } };\n"
                + "  const jtFirstRes = await ctxJtFirst.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'HTKY' } });\n"
                + "  assert.deepEqual(seenJtFirst, ['JT']);\n"
                + "  assert.equal(ctxJtFirst.window.__pipiMatchedCainiaoBrandCode, 'JT');\n"
                + "  assert.equal(jtFirstRes.data.detailInfoList[0].transitList.length, 1);\n"
                + "  // 7) I-5(2): all candidates fail -> propagates rejection so native capture falls back to local tracks\n"
                + "  const seenAllFail = [];\n"
                + "  const ctxAllFail = makeCtx(jtNo, 'JT', script);\n"
                + "  ctxAllFail.window.lib = { mtop: { request(opts) {\n"
                + "    seenAllFail.push(opts.data.brandCode);\n"
                + "    return Promise.reject({ ret: ['S47::' + opts.data.brandCode] });\n"
                + "  } } };\n"
                + "  await assert.rejects(\n"
                + "    ctxAllFail.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'JT' } }),\n"
                + "    (err) => Array.isArray(err.ret) && err.ret[0] === 'S47::HTKY'\n"
                + "  );\n"
                + "  assert.deepEqual(seenAllFail, ['JT', 'HTKY']);\n"
                + "  // 8) I-6 & P-13: MutationObserver disconnects once wrapped, and errorMessage 滑块 stops immediately\n"
                + "  let disconnected = 0;\n"
                + "  let obsCb = null;\n"
                + "  class FakeObs { constructor(cb) { obsCb = cb; } observe() {} disconnect() { disconnected += 1; } }\n"
                + "  const obsCtx = { URL, Promise, Object, Array, Set, JSON, String, MutationObserver: FakeObs, document: { documentElement: {}, addEventListener() {} }, window: { location: { href: 'https://page.cainiao.com/guoguo/app-myexpress-taobao/ld.html?mailNo=' + jtNo + '&cpCode=JT' } } };\n"
                + "  obsCtx.window.window = obsCtx.window;\n"
                + "  vm.runInNewContext(script, obsCtx);\n"
                + "  assert.equal(disconnected, 0);\n"
                + "  const seenSlider = [];\n"
                + "  obsCtx.window.lib = { mtop: { request(opts) { seenSlider.push(opts.data.brandCode); return Promise.resolve({ ret: ['FAIL_BIZ::验证'], errorMessage: '请完成滑块验证', data: {} }); } } };\n"
                + "  obsCb();\n"
                + "  assert.ok(disconnected >= 1);\n"
                + "  const sliderOut = await obsCtx.window.lib.mtop.request({ api: 'mtop.cainiao.ld.detail.h5.mailNo.resCode.get', data: { mailNo: jtNo, brandCode: 'JT' } });\n"
                + "  assert.deepEqual(seenSlider, ['JT']);\n"
                + "  assert.ok(sliderOut.errorMessage.includes('滑块'));\n"
                + "})().catch((err) => { console.error(err); process.exit(1); });\n";
        runNodeHarness(harness, scriptDefault, scriptSecondOpen);

        // Also assert parser returns null when H5 yields empty tracks after all candidates fail -> caller falls back to local tracks!
        assertNull(ExpressCainiaoTimelineParser.parse(
                "{\"extractionSource\":\"none\",\"tracks\":[]}", jtOwner, app));
    }
}
