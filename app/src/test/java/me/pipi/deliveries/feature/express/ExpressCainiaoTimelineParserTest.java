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
                + "})().catch((err) => { console.error(err); process.exit(1); });\n";
        runNodeHarness(harness, scriptDefault, scriptSecondOpen);
    }
}
