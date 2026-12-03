package me.pipi.deliveries.feature.express;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

import me.pipi.deliveries.data.Kuaidi100TimelinePolicy;
import me.pipi.deliveries.data.TimelineSlot;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.util.Hex;

/** Cainiao 0.0.8 adapter, matching services/cainiao-h5.ts first-party fields. */
public final class ExpressCainiaoTimelineParser {
    private static final Pattern MINUTE_TIMESTAMP =
            Pattern.compile("\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}");

    private static final String CAINIAO_H5_DETAIL_API = "mtop.cainiao.ld.detail.h5.mailno.rescode.get";
    private static final String CAINIAO_BRAND_PREFS = "pipi_cainiao_brand_v1";
    private static final int MAX_REMEMBERED_BRANDS = 256;
    static final long BRAND_STAMP_PERSIST_INTERVAL_MS = 5L * 60_000L;
    private static long lastSavedBrandStamp = 0L;
    private static final java.util.HashMap<String, Long> REMEMBERED_STAMPS = new java.util.HashMap<>();
    private static final java.util.HashMap<String, Long> LAST_PERSISTED_TOUCH_MS = new java.util.HashMap<>();

    private static final LinkedHashMap<String, String> REMEMBERED_BRANDS =
            new LinkedHashMap<String, String>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    if (size() > MAX_REMEMBERED_BRANDS) {
                        REMEMBERED_STAMPS.remove(eldest.getKey());
                        LAST_PERSISTED_TOUCH_MS.remove(eldest.getKey());
                        return true;
                    }
                    return false;
                }
            };

    private ExpressCainiaoTimelineParser() {}

    private static long nextBrandStamp() {
        long wallCandidate = Math.max(1L, System.currentTimeMillis()) * 1000L;
        lastSavedBrandStamp = Math.max(wallCandidate, lastSavedBrandStamp + 1L);
        return lastSavedBrandStamp;
    }

    private static String parsePersistedBrandCode(Object rawValue) {
        if (rawValue == null) return "";
        String raw = String.valueOf(rawValue).trim();
        int sep = raw.indexOf('@');
        return asJtBrandCode(sep >= 0 ? raw.substring(0, sep) : raw);
    }

    private static long parsePersistedBrandStamp(Object rawValue) {
        if (rawValue == null) return 0L;
        String raw = String.valueOf(rawValue).trim();
        int sep = raw.indexOf('@');
        if (sep < 0) return 0L;
        try {
            return Long.parseLong(raw.substring(sep + 1));
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    static String normalizeWaybillKey(String waybill) {
        if (waybill == null) return "";
        return waybill.trim().toUpperCase(Locale.ROOT).replaceAll("[^0-9A-Z]", "");
    }

    static String asJtBrandCode(String raw) {
        if (raw == null) return "";
        String upper = raw.trim().toUpperCase(Locale.ROOT);
        if ("JT".equals(upper) || "HTKY".equals(upper) || "JTSD".equals(upper)) {
            return upper;
        }
        return "";
    }

    static boolean shouldInstallBrandChain(ExpressItem owner, String url) {
        if (owner != null && !asJtBrandCode(owner.courierCode).isEmpty()) {
            return true;
        }
        if (url == null || url.trim().isEmpty()) return false;
        try {
            Uri parsed = Uri.parse(url.trim());
            return !asJtBrandCode(parsed.getQueryParameter("cpCode")).isEmpty();
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static String waybillDigestKey(String normWaybill) {
        if (normWaybill.isEmpty()) return "";
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] bytes = md.digest(("cainiao-h5-brand-v1\n" + normWaybill).getBytes(StandardCharsets.UTF_8));
            return Hex.encodeLower(bytes);
        } catch (Exception ignored) {
            return "";
        }
    }

    static synchronized void rememberBrandCode(Context context, String waybill, String brandCode) {
        String norm = normalizeWaybillKey(waybill);
        String code = asJtBrandCode(brandCode);
        if (norm.isEmpty() || code.isEmpty()) return;
        long stamp = nextBrandStamp();
        long nowMs = Math.max(1L, System.currentTimeMillis());
        REMEMBERED_BRANDS.put(norm, code);
        REMEMBERED_STAMPS.put(norm, stamp);
        if (context == null) return;
        String digestKey = waybillDigestKey(norm);
        if (digestKey.isEmpty()) return;
        try {
            SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(CAINIAO_BRAND_PREFS, Context.MODE_PRIVATE);
            Map<String, ?> existing = prefs.getAll();
            SharedPreferences.Editor editor = prefs.edit();
            if (existing != null && !existing.containsKey(digestKey) && existing.size() >= MAX_REMEMBERED_BRANDS) {
                java.util.HashMap<String, Long> inMemoryByDigest = new java.util.HashMap<>();
                for (Map.Entry<String, Long> mem : REMEMBERED_STAMPS.entrySet()) {
                    if (norm.equals(mem.getKey())) continue;
                    String dk = waybillDigestKey(mem.getKey());
                    if (!dk.isEmpty() && existing.containsKey(dk)) {
                        inMemoryByDigest.put(dk, mem.getValue());
                        String memCode = REMEMBERED_BRANDS.get(mem.getKey());
                        if (memCode != null && !memCode.isEmpty()) {
                            editor.putString(dk, memCode + "@" + mem.getValue());
                            LAST_PERSISTED_TOUCH_MS.put(mem.getKey(), nowMs);
                        }
                    }
                }
                int toEvict = existing.size() - MAX_REMEMBERED_BRANDS + 1;
                java.util.HashSet<String> evicted = new java.util.HashSet<>();
                for (int round = 0; round < toEvict; round++) {
                    String oldestKey = null;
                    long oldestStamp = Long.MAX_VALUE;
                    for (Map.Entry<String, ?> entry : existing.entrySet()) {
                        String key = entry.getKey();
                        if (key == null || evicted.contains(key)) continue;
                        long persistedStamp = parsePersistedBrandStamp(entry.getValue());
                        Long memStamp = inMemoryByDigest.get(key);
                        long entryStamp = memStamp != null
                                ? Math.max(persistedStamp, memStamp) : persistedStamp;
                        if (oldestKey == null || entryStamp < oldestStamp
                                || (entryStamp == oldestStamp && key.compareTo(oldestKey) < 0)) {
                            oldestKey = key;
                            oldestStamp = entryStamp;
                        }
                    }
                    if (oldestKey == null) break;
                    evicted.add(oldestKey);
                    editor.remove(oldestKey);
                }
            }
            editor.putString(digestKey, code + "@" + stamp).apply();
            LAST_PERSISTED_TOUCH_MS.put(norm, nowMs);
        } catch (RuntimeException ignored) {
            // Persistence is best-effort; in-memory LRU still serves the active session.
        }
    }

    static synchronized String rememberedBrandCode(Context context, String waybill) {
        String norm = normalizeWaybillKey(waybill);
        if (norm.isEmpty()) return "";
        String inMemory = REMEMBERED_BRANDS.get(norm);
        if (inMemory != null && !inMemory.isEmpty()) {
            long stamp = nextBrandStamp();
            REMEMBERED_STAMPS.put(norm, stamp);
            long nowMs = Math.max(1L, System.currentTimeMillis());
            Long lastPersisted = LAST_PERSISTED_TOUCH_MS.get(norm);
            if (lastPersisted == null || nowMs - lastPersisted >= BRAND_STAMP_PERSIST_INTERVAL_MS) {
                if (touchPersistedBrandStamp(context, norm, inMemory, stamp)) {
                    LAST_PERSISTED_TOUCH_MS.put(norm, nowMs);
                }
            }
            return inMemory;
        }
        if (context == null) return "";
        String digestKey = waybillDigestKey(norm);
        if (digestKey.isEmpty()) return "";
        try {
            SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(CAINIAO_BRAND_PREFS, Context.MODE_PRIVATE);
            String persisted = parsePersistedBrandCode(prefs.getString(digestKey, ""));
            if (!persisted.isEmpty()) {
                long stamp = nextBrandStamp();
                long nowMs = Math.max(1L, System.currentTimeMillis());
                REMEMBERED_BRANDS.put(norm, persisted);
                REMEMBERED_STAMPS.put(norm, stamp);
                LAST_PERSISTED_TOUCH_MS.put(norm, nowMs);
                prefs.edit().putString(digestKey, persisted + "@" + stamp).apply();
            }
            return persisted;
        } catch (RuntimeException ignored) {
            return "";
        }
    }

    private static boolean touchPersistedBrandStamp(
            Context context, String normWaybill, String brandCode, long stamp) {
        if (context == null) return false;
        String digestKey = waybillDigestKey(normWaybill);
        if (digestKey.isEmpty()) return false;
        try {
            SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(CAINIAO_BRAND_PREFS, Context.MODE_PRIVATE);
            if (prefs.contains(digestKey)) {
                prefs.edit().putString(digestKey, brandCode + "@" + stamp).apply();
                return true;
            }
            return false;
        } catch (RuntimeException ignored) {
            // Best-effort LRU timestamp refresh.
            return false;
        }
    }

    public static synchronized void forgetBrandCode(Context context, String waybill) {
        String norm = normalizeWaybillKey(waybill);
        if (norm.isEmpty()) return;
        REMEMBERED_BRANDS.remove(norm);
        REMEMBERED_STAMPS.remove(norm);
        LAST_PERSISTED_TOUCH_MS.remove(norm);
        if (context == null) return;
        String digestKey = waybillDigestKey(norm);
        if (digestKey.isEmpty()) return;
        try {
            SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(CAINIAO_BRAND_PREFS, Context.MODE_PRIVATE);
            if (prefs.contains(digestKey)) {
                prefs.edit().remove(digestKey).apply();
            }
        } catch (RuntimeException ignored) {
            // Best-effort removal.
        }
    }

    public static synchronized void clearAllRememberedBrandCodes(Context context) {
        REMEMBERED_BRANDS.clear();
        REMEMBERED_STAMPS.clear();
        LAST_PERSISTED_TOUCH_MS.clear();
        if (context == null) return;
        try {
            context.getApplicationContext()
                    .getSharedPreferences(CAINIAO_BRAND_PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .apply();
        } catch (RuntimeException ignored) {
            // Best-effort clear.
        }
    }

    static synchronized void clearRememberedBrandCodesForTest() {
        REMEMBERED_BRANDS.clear();
        REMEMBERED_STAMPS.clear();
        LAST_PERSISTED_TOUCH_MS.clear();
        lastSavedBrandStamp = 0L;
    }

    private static String brandChainSetupCoreScript(String preferredBrandCode) {
        String safePreferred = asJtBrandCode(preferredBrandCode);
        return "      const cleanChain = (value) => String(value == null ? \"\" : value).trim();\n"
                + "      const normWaybill = (value) => cleanChain(value).toUpperCase().replace(/[^0-9A-Z]/g, \"\");\n"
                + "      const preferredBrandHint = \"" + safePreferred + "\";\n"
                + "      const isTrustedHost = (hostname) => {\n"
                + "        const host = cleanChain(hostname).toLowerCase();\n"
                + "        return host === \"cainiao.com\" || host.endsWith(\".cainiao.com\") ||\n"
                + "          host === \"taobao.com\" || host.endsWith(\".taobao.com\");\n"
                + "      };\n"
                + "      const joinRetParts = (payload) => {\n"
                + "        if (!payload || typeof payload !== \"object\") return cleanChain(payload);\n"
                + "        const parts = [];\n"
                + "        if (Array.isArray(payload.ret)) {\n"
                + "          for (const entry of payload.ret) parts.push(cleanChain(entry));\n"
                + "        } else if (payload.ret) {\n"
                + "          parts.push(cleanChain(payload.ret));\n"
                + "        }\n"
                + "        if (payload.data && typeof payload.data === \"object\") {\n"
                + "          parts.push(cleanChain(payload.data.errorCode));\n"
                + "          parts.push(cleanChain(payload.data.errorMsg));\n"
                + "          parts.push(cleanChain(payload.data.errorMessage));\n"
                + "        }\n"
                + "        parts.push(cleanChain(payload.message));\n"
                + "        parts.push(cleanChain(payload.errorMessage));\n"
                + "        return parts.join(\" | \");\n"
                + "      };\n"
                + "      const isRiskPayload = (payload) => {\n"
                + "        if (!payload || typeof payload !== \"object\") return false;\n"
                + "        const rawJoined = joinRetParts(payload);\n"
                + "        const joined = rawJoined.toUpperCase();\n"
                + "        return joined.includes(\"RGV587_ERROR\") ||\n"
                + "          joined.includes(\"FAIL_SYS_USER_VALIDATE\") ||\n"
                + "          joined.includes(\"ANTICREEP\") ||\n"
                + "          joined.includes(\"FAIL_BIZ_CROWDED\") ||\n"
                + "          rawJoined.includes(\"挤爆\") ||\n"
                + "          rawJoined.includes(\"滑块\");\n"
                + "      };\n"
                + "      const isTimeoutOrKeyMismatch = (payload) => {\n"
                + "        if (!payload || typeof payload !== \"object\") return false;\n"
                + "        const rawJoined = joinRetParts(payload);\n"
                + "        const joined = rawJoined.toUpperCase();\n"
                + "        return joined.includes(\"TIMEOUT\") ||\n"
                + "          joined.includes(\"TIMED_OUT\") ||\n"
                + "          rawJoined.includes(\"超时\") ||\n"
                + "          joined.includes(\"S47\") ||\n"
                + "          rawJoined.includes(\"密钥非法\") ||\n"
                + "          rawJoined.includes(\"渠道密钥\");\n"
                + "      };\n"
                + "      const isNormalNonErrorResponse = (res) => {\n"
                + "        if (!res || typeof res !== \"object\" || isRiskPayload(res) || isTimeoutOrKeyMismatch(res)) return false;\n"
                + "        if (res.ret !== undefined && !Array.isArray(res.ret)) return false;\n"
                + "        if (Array.isArray(res.ret) && res.ret.length > 0 &&\n"
                + "            !res.ret.some((entry) => cleanChain(entry).toUpperCase().startsWith(\"SUCCESS\"))) {\n"
                + "          return false;\n"
                + "        }\n"
                + "        const data = res.data;\n"
                + "        if (!data || typeof data !== \"object\" || data.success === false) return false;\n"
                + "        return true;\n"
                + "      };\n"
                + "      const hasNonEmptyTracks = (item) => {\n"
                + "        for (const key of [\"detailList\", \"detailInfoList\", \"traceList\", \"transitList\", \"steps\", \"feed\"]) {\n"
                + "          if (Array.isArray(item[key]) && item[key].length > 0) return true;\n"
                + "        }\n"
                + "        return false;\n"
                + "      };\n"
                + "      const hasMatchingWaybill = (res, expectedNorm) => {\n"
                + "        if (!isNormalNonErrorResponse(res)) return false;\n"
                + "        const data = res.data;\n"
                + "        const views = Array.isArray(data.detailViewList)\n"
                + "          ? data.detailViewList\n"
                + "          : Array.isArray(data.detailInfoList)\n"
                + "            ? data.detailInfoList\n"
                + "            : [];\n"
                + "        for (const item of views) {\n"
                + "          if (!item || typeof item !== \"object\") continue;\n"
                + "          const itemNorm = normWaybill(item.mailNo);\n"
                + "          if (expectedNorm && itemNorm !== expectedNorm) continue;\n"
                + "          if (!expectedNorm && !itemNorm) continue;\n"
                + "          if (hasNonEmptyTracks(item)) return true;\n"
                + "        }\n"
                + "        return false;\n"
                + "      };\n"
                + "      const installBrandChain = () => {\n"
                + "        let pageUrl = null;\n"
                + "        try {\n"
                + "          pageUrl = new URL(window.location.href);\n"
                + "          if (pageUrl.protocol !== \"https:\" || !isTrustedHost(pageUrl.hostname)) {\n"
                + "            return false;\n"
                + "          }\n"
                + "        } catch (_) {\n"
                + "          return false;\n"
                + "        }\n"
                + "        const urlCpCode = cleanChain(pageUrl.searchParams && pageUrl.searchParams.get(\"cpCode\")).toUpperCase();\n"
                + "        const urlMailNo = cleanChain(pageUrl.searchParams && pageUrl.searchParams.get(\"mailNo\"));\n"
                + "        const wrapRequest = (origRequest) => {\n"
                + "          if (typeof origRequest !== \"function\" || origRequest.__pipiBrandChainWrapped) {\n"
                + "            return origRequest;\n"
                + "          }\n"
                + "          const wrapped = function (opts, onSuccess, onFailure) {\n"
                + "            if (!opts || typeof opts !== \"object\" ||\n"
                + "                cleanChain(opts.api).toLowerCase() !== \"" + CAINIAO_H5_DETAIL_API + "\") {\n"
                + "              return origRequest.apply(this, arguments);\n"
                + "            }\n"
                + "            let parsedData = null;\n"
                + "            let dataWasString = false;\n"
                + "            if (typeof opts.data === \"string\") {\n"
                + "              dataWasString = true;\n"
                + "              try {\n"
                + "                const candidateObj = JSON.parse(opts.data);\n"
                + "                if (candidateObj && typeof candidateObj === \"object\" && !Array.isArray(candidateObj)) {\n"
                + "                  parsedData = candidateObj;\n"
                + "                }\n"
                + "              } catch (_) {\n"
                + "                parsedData = null;\n"
                + "              }\n"
                + "            } else if (opts.data && typeof opts.data === \"object\" && !Array.isArray(opts.data)) {\n"
                + "              parsedData = opts.data;\n"
                + "            }\n"
                + "            if (!parsedData) {\n"
                + "              return origRequest.apply(this, arguments);\n"
                + "            }\n"
                + "            const explicitBrand = cleanChain(parsedData.brandCode).toUpperCase();\n"
                + "            const rawBrand = explicitBrand || urlCpCode;\n"
                + "            if (rawBrand !== \"HTKY\" && rawBrand !== \"JTSD\" && rawBrand !== \"JT\") {\n"
                + "              return origRequest.apply(this, arguments);\n"
                + "            }\n"
                + "            const expectedNorm = normWaybill(parsedData.mailNo || urlMailNo);\n"
                + "            const baseCandidates = [\"JT\", \"HTKY\"];\n"
                + "            if (rawBrand === \"JTSD\" || urlCpCode === \"JTSD\") {\n"
                + "              baseCandidates.push(\"JTSD\");\n"
                + "            }\n"
                + "            const inPageRemembered = expectedNorm && window.__pipiRememberedBrandByWaybill\n"
                + "              ? cleanChain(window.__pipiRememberedBrandByWaybill[expectedNorm]).toUpperCase()\n"
                + "              : \"\";\n"
                + "            const preferred = (inPageRemembered === \"JT\" || inPageRemembered === \"HTKY\" || inPageRemembered === \"JTSD\")\n"
                + "              ? inPageRemembered\n"
                + "              : preferredBrandHint;\n"
                + "            const candidates = preferred\n"
                + "              ? [preferred].concat(baseCandidates.filter((code) => code !== preferred))\n"
                + "              : baseCandidates;\n"
                + "            const optSuccess = typeof opts.success === \"function\" ? opts.success : null;\n"
                + "            const optFailure = typeof opts.failure === \"function\" ? opts.failure : null;\n"
                + "            const self = this;\n"
                + "            const invokeOnce = (brandCode) => new Promise((resolve, reject) => {\n"
                + "              let settled = false;\n"
                + "              const finishOk = (val) => {\n"
                + "                if (settled) return;\n"
                + "                settled = true;\n"
                + "                resolve(val);\n"
                + "              };\n"
                + "              const finishErr = (err) => {\n"
                + "                if (settled) return;\n"
                + "                settled = true;\n"
                + "                reject(err);\n"
                + "              };\n"
                + "              const nextPayload = Object.assign({}, parsedData, { brandCode });\n"
                + "              const nextOpts = Object.assign({}, opts, {\n"
                + "                data: dataWasString ? JSON.stringify(nextPayload) : nextPayload,\n"
                + "              });\n"
                + "              if (optSuccess || optFailure) {\n"
                + "                nextOpts.success = finishOk;\n"
                + "                nextOpts.failure = finishErr;\n"
                + "              }\n"
                + "              try {\n"
                + "                const ret = origRequest.call(self, nextOpts, finishOk, finishErr);\n"
                + "                if (ret && typeof ret.then === \"function\") {\n"
                + "                  ret.then(finishOk, finishErr);\n"
                + "                }\n"
                + "              } catch (err) {\n"
                + "                finishErr(err);\n"
                + "              }\n"
                + "            });\n"
                + "            const chainPromise = (async () => {\n"
                + "              let hasFirstNormal = false;\n"
                + "              let firstNormalValue = undefined;\n"
                + "              let hasFirstResolved = false;\n"
                + "              let firstResolvedValue = undefined;\n"
                + "              let lastError = undefined;\n"
                + "              for (let idx = 0; idx < candidates.length; idx++) {\n"
                + "                const brandCode = candidates[idx];\n"
                + "                try {\n"
                + "                  const res = await invokeOnce(brandCode);\n"
                + "                  if (hasMatchingWaybill(res, expectedNorm)) {\n"
                + "                    window.__pipiMatchedCainiaoBrandCode = brandCode;\n"
                + "                    if (expectedNorm) {\n"
                + "                      if (!window.__pipiRememberedBrandByWaybill) window.__pipiRememberedBrandByWaybill = {};\n"
                + "                      window.__pipiRememberedBrandByWaybill[expectedNorm] = brandCode;\n"
                + "                    }\n"
                + "                    return res;\n"
                + "                  }\n"
                + "                  if (isRiskPayload(res)) {\n"
                + "                    return hasFirstNormal ? firstNormalValue : res;\n"
                + "                  }\n"
                + "                  if (isNormalNonErrorResponse(res) && !hasFirstNormal) {\n"
                + "                    hasFirstNormal = true;\n"
                + "                    firstNormalValue = res;\n"
                + "                  }\n"
                + "                  if (!hasFirstResolved) {\n"
                + "                    hasFirstResolved = true;\n"
                + "                    firstResolvedValue = res;\n"
                + "                  }\n"
                + "                } catch (err) {\n"
                + "                  if (isRiskPayload(err)) {\n"
                + "                    if (hasFirstNormal) return firstNormalValue;\n"
                + "                    throw err;\n"
                + "                  }\n"
                + "                  lastError = err;\n"
                + "                }\n"
                + "              }\n"
                + "              if (hasFirstNormal) {\n"
                + "                return firstNormalValue;\n"
                + "              }\n"
                + "              if (hasFirstResolved) {\n"
                + "                return firstResolvedValue;\n"
                + "              }\n"
                + "              throw lastError;\n"
                + "            })();\n"
                + "            if (typeof onSuccess === \"function\" || typeof onFailure === \"function\" || optSuccess || optFailure) {\n"
                + "              const outPromise = chainPromise.then(\n"
                + "                (res) => {\n"
                + "                  if (optSuccess) optSuccess(res);\n"
                + "                  if (typeof onSuccess === \"function\") onSuccess(res);\n"
                + "                  return res;\n"
                + "                },\n"
                + "                (err) => {\n"
                + "                  if (optFailure) optFailure(err);\n"
                + "                  if (typeof onFailure === \"function\") onFailure(err);\n"
                + "                  throw err;\n"
                + "                },\n"
                + "              );\n"
                + "              outPromise.catch(() => {});\n"
                + "              return outPromise;\n"
                + "            }\n"
                + "            return chainPromise;\n"
                + "          };\n"
                + "          try {\n"
                + "            Object.defineProperty(wrapped, \"__pipiBrandChainWrapped\", {\n"
                + "              value: true,\n"
                + "              configurable: true,\n"
                + "            });\n"
                + "          } catch (_) {\n"
                + "            wrapped.__pipiBrandChainWrapped = true;\n"
                + "          }\n"
                + "          return wrapped;\n"
                + "        };\n"
                + "        const isMtopRequestWrapped = () => Boolean(\n"
                + "          window.lib && window.lib.mtop && window.lib.mtop.request &&\n"
                + "          window.lib.mtop.request.__pipiBrandChainWrapped\n"
                + "        );\n"
                + "        const stopBrandChainObserver = () => {\n"
                + "          const activeObs = window.__pipiCainiaoBrandChainObserver;\n"
                + "          if (activeObs) {\n"
                + "            window.__pipiCainiaoBrandChainObserver = null;\n"
                + "            try { activeObs.disconnect(); } catch (_) {}\n"
                + "          }\n"
                + "        };\n"
                + "        const hookMtopObject = (mtopObj) => {\n"
                + "          if (!mtopObj || (typeof mtopObj !== \"object\" && typeof mtopObj !== \"function\")) return;\n"
                + "          if (typeof mtopObj.request === \"function\") {\n"
                + "            const wrapped = wrapRequest(mtopObj.request);\n"
                + "            if (wrapped !== mtopObj.request) {\n"
                + "              try {\n"
                + "                mtopObj.request = wrapped;\n"
                + "              } catch (_) {}\n"
                + "            }\n"
                + "          }\n"
                + "          if (mtopObj.__pipiMtopHooked) {\n"
                + "            if (isMtopRequestWrapped()) stopBrandChainObserver();\n"
                + "            return;\n"
                + "          }\n"
                + "          const desc = Object.getOwnPropertyDescriptor(mtopObj, \"request\");\n"
                + "          if (desc && desc.configurable === false) {\n"
                + "            if (isMtopRequestWrapped()) stopBrandChainObserver();\n"
                + "            return;\n"
                + "          }\n"
                + "          let currentReq = typeof mtopObj.request === \"function\" ? wrapRequest(mtopObj.request) : mtopObj.request;\n"
                + "          try {\n"
                + "            Object.defineProperty(mtopObj, \"__pipiMtopHooked\", { value: true, configurable: true });\n"
                + "            Object.defineProperty(mtopObj, \"request\", {\n"
                + "              configurable: true,\n"
                + "              enumerable: true,\n"
                + "              get() { return currentReq; },\n"
                + "              set(next) {\n"
                + "                currentReq = typeof next === \"function\" ? wrapRequest(next) : next;\n"
                + "                if (isMtopRequestWrapped()) stopBrandChainObserver();\n"
                + "              },\n"
                + "            });\n"
                + "          } catch (_) {}\n"
                + "          if (isMtopRequestWrapped()) stopBrandChainObserver();\n"
                + "        };\n"
                + "        const hookLibObject = (libObj) => {\n"
                + "          if (!libObj || (typeof libObj !== \"object\" && typeof libObj !== \"function\")) return;\n"
                + "          if (libObj.mtop) hookMtopObject(libObj.mtop);\n"
                + "          if (libObj.__pipiLibHooked) return;\n"
                + "          const desc = Object.getOwnPropertyDescriptor(libObj, \"mtop\");\n"
                + "          if (desc && desc.configurable === false) return;\n"
                + "          let currentMtop = libObj.mtop;\n"
                + "          try {\n"
                + "            Object.defineProperty(libObj, \"__pipiLibHooked\", { value: true, configurable: true });\n"
                + "            Object.defineProperty(libObj, \"mtop\", {\n"
                + "              configurable: true,\n"
                + "              enumerable: true,\n"
                + "              get() { return currentMtop; },\n"
                + "              set(next) {\n"
                + "                currentMtop = next;\n"
                + "                hookMtopObject(next);\n"
                + "              },\n"
                + "            });\n"
                + "          } catch (_) {}\n"
                + "        };\n"
                + "        const tryHookWindow = () => {\n"
                + "          if (window.lib) hookLibObject(window.lib);\n"
                + "          if (!window.__pipiWindowLibHooked) {\n"
                + "            const desc = Object.getOwnPropertyDescriptor(window, \"lib\");\n"
                + "            if (!desc || desc.configurable !== false) {\n"
                + "              let currentLib = window.lib;\n"
                + "              try {\n"
                + "                Object.defineProperty(window, \"__pipiWindowLibHooked\", { value: true, configurable: true });\n"
                + "                Object.defineProperty(window, \"lib\", {\n"
                + "                  configurable: true,\n"
                + "                  enumerable: true,\n"
                + "                  get() { return currentLib; },\n"
                + "                  set(next) {\n"
                + "                    currentLib = next;\n"
                + "                    hookLibObject(next);\n"
                + "                  },\n"
                + "                });\n"
                + "              } catch (_) {}\n"
                + "            }\n"
                + "          }\n"
                + "          if (isMtopRequestWrapped()) stopBrandChainObserver();\n"
                + "        };\n"
                + "        if (!window.__pipiCainiaoBrandChainInstalled) {\n"
                + "          window.__pipiCainiaoBrandChainInstalled = true;\n"
                + "          tryHookWindow();\n"
                + "          if (typeof document !== \"undefined\" && typeof document.addEventListener === \"function\") {\n"
                + "            document.addEventListener(\"load\", tryHookWindow, true);\n"
                + "            document.addEventListener(\"DOMContentLoaded\", tryHookWindow, true);\n"
                + "          }\n"
                + "          if (!isMtopRequestWrapped() && typeof MutationObserver === \"function\" && typeof document !== \"undefined\") {\n"
                + "            const rootNode = document.documentElement || document;\n"
                + "            if (rootNode) {\n"
                + "              try {\n"
                + "                const obs = new MutationObserver(() => tryHookWindow());\n"
                + "                window.__pipiCainiaoBrandChainObserver = obs;\n"
                + "                obs.observe(rootNode, { childList: true, subtree: true });\n"
                + "                if (isMtopRequestWrapped()) stopBrandChainObserver();\n"
                + "              } catch (_) {}\n"
                + "            }\n"
                + "          }\n"
                + "        } else {\n"
                + "          tryHookWindow();\n"
                + "        }\n"
                + "        return true;\n"
                + "      };\n";
    }

    static String brandChainScript() {
        return brandChainScript("");
    }

    static String brandChainScript(String preferredBrandCode) {
        return "(function(){\n"
                + brandChainSetupCoreScript(preferredBrandCode)
                + "      installBrandChain();\n"
                + "})();";
    }

    static String readScript() {
        return "(function(){\n    return (() => {\n"
                + "      const clean = (value) => String(value == null ? \"\" : value).trim().replace(/\\s+/g, \" \");\n"
                + "      const trustedHost = (hostname) => {\n"
                + "        const host = clean(hostname).toLowerCase();\n"
                + "        return host === \"cainiao.com\" || host.endsWith(\".cainiao.com\") ||\n"
                + "          host === \"taobao.com\" || host.endsWith(\".taobao.com\");\n"
                + "      };\n"
                + "      let page = null;\n"
                + "      try {\n"
                + "        page = new URL(window.location.href);\n"
                + "        if (page.protocol !== \"https:\" || !trustedHost(page.hostname)) {\n"
                + "          return { extractionSource: \"none\", statusText: \"\", matchedBrandCode: \"\", tracks: [] };\n"
                + "        }\n"
                + "      } catch (_) {\n"
                + "        return { extractionSource: \"none\", statusText: \"\", matchedBrandCode: \"\", tracks: [] };\n"
                + "      }\n"
                + "      const matchedBrandCode = clean(window.__pipiMatchedCainiaoBrandCode).toUpperCase();\n"
                + "      const domStatus = () => clean(\n"
                + "        document.querySelector(\".package-status\") &&\n"
                + "          document.querySelector(\".package-status\").textContent\n"
                + "      );\n"
                + "      const compactTracks = (values) => values\n"
                + "        .map((item) => ({\n"
                + "          timeText: clean(item && item.time),\n"
                + "          detail: clean(item && item.standerdDesc),\n"
                + "        }))\n"
                + "        .filter((item) => item.timeText && item.detail)\n"
                + "        .slice(0, 100);\n"
                + "      const roots = [\n"
                + "        document.body,\n"
                + "        document.querySelector(\".container\"),\n"
                + "        document.querySelector(\".mcn\"),\n"
                + "        document.querySelector(\"#app\"),\n"
                + "      ].filter(Boolean);\n"
                + "      const queue = [];\n"
                + "      const seen = new Set();\n"
                + "      for (const root of roots) {\n"
                + "        if (root && root.__vue__) queue.push(root.__vue__);\n"
                + "      }\n"
                + "      let vueStatus = \"\";\n"
                + "      for (let index = 0; index < queue.length && index < 32; index++) {\n"
                + "        const vm = queue[index];\n"
                + "        if (!vm || typeof vm !== \"object\" || seen.has(vm)) continue;\n"
                + "        seen.add(vm);\n"
                + "        const data = vm._data && typeof vm._data === \"object\" ? vm._data : vm;\n"
                + "        const cpInfo = data.cpInfo && typeof data.cpInfo === \"object\" ? data.cpInfo : null;\n"
                + "        if (!vueStatus && cpInfo) vueStatus = clean(cpInfo.statusDesc);\n"
                + "        const feed = Array.isArray(data.feed) ? data.feed : Array.isArray(vm.feed) ? vm.feed : null;\n"
                + "        if (feed) {\n"
                + "          const tracks = compactTracks(feed);\n"
                + "          if (tracks.length) {\n"
                + "            return {\n"
                + "              extractionSource: \"vue\",\n"
                + "              statusText: vueStatus || domStatus(),\n"
                + "              matchedBrandCode,\n"
                + "              tracks,\n"
                + "            };\n"
                + "          }\n"
                + "        }\n"
                + "        const children = Array.isArray(vm.$children) ? vm.$children : [];\n"
                + "        for (const child of children) queue.push(child);\n"
                + "      }\n"
                + "      const tracks = Array.from(document.querySelectorAll(\".feed-item\"))\n"
                + "        .map((item) => {\n"
                + "          const time = clean(item.querySelector(\".feed-item_time\") &&\n"
                + "            item.querySelector(\".feed-item_time\").textContent);\n"
                + "          const date = clean(item.querySelector(\".feed-item_date\") &&\n"
                + "            item.querySelector(\".feed-item_date\").textContent);\n"
                + "          const detail = clean(item.querySelector(\".feed-item_content\") &&\n"
                + "            item.querySelector(\".feed-item_content\").textContent);\n"
                + "          return { timeText: date && time ? date + \" \" + time : date || time, detail };\n"
                + "        })\n"
                + "        .filter((item) => item.timeText && item.detail)\n"
                + "        .slice(0, 100);\n"
                + "      return {\n"
                + "        extractionSource: tracks.length ? \"dom\" : \"none\",\n"
                + "        statusText: vueStatus || domStatus(),\n"
                + "        matchedBrandCode,\n"
                + "        tracks,\n"
                + "      };\n"
                + "    })();\n  })()";
    }

    static ExpressQueryResult parse(String payload, ExpressItem owner) {
        return parse(payload, owner, null);
    }

    static ExpressQueryResult parse(String payload, ExpressItem owner, Context context) {
        if (owner == null) return null;
        try {
            Object value = new JSONTokener(payload == null ? "" : payload).nextValue();
            if (value instanceof String) value = new JSONTokener((String) value).nextValue();
            if (!(value instanceof JSONObject)) return null;
            JSONObject packet = (JSONObject) value;
            String source = packet.optString("extractionSource");
            if (!source.equals("vue") && !source.equals("dom")) return null;
            JSONArray raw = packet.optJSONArray("tracks");
            if (raw == null) return null;
            JSONArray nodes = new JSONArray();
            for (int i = 0; i < Math.min(100, raw.length()); i++) {
                JSONObject node = raw.optJSONObject(i);
                if (node == null) continue;
                String time = node.optString("timeText").trim().replace('T', ' ')
                        .replace('/', '-').replace('.', '-');
                if (MINUTE_TIMESTAMP.matcher(time).matches()) time += ":00";
                String detail = node.optString("detail").trim();
                if (!Kuaidi100TimelinePolicy.isValidTrack(time, detail)) continue;
                nodes.put(new JSONObject().put("time", time).put("context", detail)
                        .put("_pipiStatusSource", "web"));
            }
            String tracks = ExpressTimeline.mergeJson("[]", nodes.toString());
            List<ExpressTimeline.Track> parsed = ExpressTimeline.parse(tracks, "", "");
            if (parsed.isEmpty()) return null;
            String matchedBrand = asJtBrandCode(packet.optString("matchedBrandCode"));
            if (!matchedBrand.isEmpty()) {
                rememberBrandCode(context, owner.displayWaybill(), matchedBrand);
            }
            ExpressTimeline.Track latest = parsed.get(0);
            return new ExpressQueryResult(owner.displayWaybill(), owner.courierCode,
                    owner.companyName, StatusSemantic.UNKNOWN, 0L, latest.time,
                    latest.detail, tracks, "", owner.phone, TimelineSlot.CN_H5,
                    "", "", owner.sourceProvider);
        } catch (JSONException invalid) {
            return null;
        }
    }
}
