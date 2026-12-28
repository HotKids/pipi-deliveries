import type { AbortSignal } from "scripting";
import type { Shipment } from "../models";
import type { PlatformEstimateRound } from "./platform-refresh-needs";
import { OperationTimeoutError, pauseWhileActive, waitForRefresh } from "./deadline";
import {
  cookieValue, cookiesForURL, currentPlatformSession, expirePlatformLogin, needsJdNickname, replacePlatformCookies, saveJdNickname,
  type PlatformSession, type WebPlatform,
} from "./platform-accounts";
import {
  jsForecastMatchesFunction, normalizeParcelDeliveryEstimate, objectList, pddParcelDetailPath, productTitle, uniqueDeliveryForecast,
  type PddOrderPhones, type PlatformParcel,
} from "./platform-parcel-data";
import { jdParcelURL } from "./account-app-links";
import { observeOfficialPage } from "./official-page-diagnostics";
import { deliveryEstimateApplies, displayedPlatformFields, hasLocalParcelTitle, jdOrderFor, jdShoppingOrder, mayDiscoverJdOrder } from "./platform-parcel-merge";
import {
  JD_ORDERS_PAGE, JD_ORDER_LIST_URL, jdLoginProof, jdSyncView, openProviderController, PlatformWireError, verifiedJdCookies,
} from "./platform-wire";
import { platformPickupCode } from "./fengchao-account";
import { pddProductImageURL } from "./product-image-url";
import { fetchPddOrdersDirect, fetchPddParcelDetailsDirect, pddOrdersFromRows, sanitizePddTraces, type PddOrderRead } from "./pdd-direct-http";
import { acquireProjectionViewport, projectionSceneActive, releaseProjectionViewport, type ProjectionViewportHost } from "./projection-viewport";
import { displayWaybill, unprojectedAccountOrder } from "./shipment-policy";
import { normalizeWaybill, shipmentPresentationStatus } from "./status";
import { runParcelWebRead } from "./sync";
import { asPlainObject, cleanScalarText, isPlainObject } from "./value-guards";
import { attachedProjectedOrders } from "./waybill-ownership";
import { isPddOrderFailureCode, jdDiagnosticPage, writeDiagnostic, type DiagnosticDetails, type PddOrderFailureCode } from "./logger";

const PDD_ORDERS = "https://mobile.yangkeduo.com/orders.html";
const PDD_ORDER_CONTROLS = ["待收货", "加载更多", "查看更多"];
type PddOrderInspection = {
  viewport: ProjectionViewportHost;
  signal: AbortSignal;
  onControl?: (label: string) => void;
};
class PddOrderReadError extends PlatformWireError {
  constructor(readonly code: PddOrderFailureCode, status?: number) {
    super("unavailable", status);
  }
}

function pddOrderResponseError(value: Record<string, unknown>): PddOrderReadError {
  const { failureCode, httpStatus } = value;
  return new PddOrderReadError(isPddOrderFailureCode(failureCode) ? failureCode : "pdd_capture_unavailable",
    typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : undefined);
}

type JdSyncStage = "jd_sync_queue" | "jd_sync_session" | "jd_sync_viewport" | "jd_sync_orders"
  | "jd_sync_document" | "jd_sync_load_failed" | "jd_sync_script" | "jd_sync_unexpected_page"
  | "jd_sync_order_navigation" | "jd_sync_order_entry" | "jd_sync_order_cards" | "jd_sync_detail" | "jd_sync_save";
type JdPageDetails = Pick<DiagnosticDetails, "jdPage" | "jdNativeLoad">;
type ReportStage = (stage: JdSyncStage, page?: JdPageDetails) => void;

const JD_ACCOUNT_PAGE_CHECK = String.raw`
  if (window !== window.top || location.protocol === 'about:') {
    return { state: 'pending', stage: 'jd_sync_document' };
  }
  if (location.protocol === 'https:' && !location.port &&
    ['plogin.m.jd.com','passport.jd.com','passport.m.jd.com'].includes(location.hostname)) {
    return { state: 'expired', scheme: location.protocol, hostname: location.hostname };
  }
`;

// Follow JdAccountActivity.READ_ORDERS: use the order cards or entry before classifying page text.
const READ_JD_PROFILE = String.raw`
  if (window !== window.top || location.protocol === 'about:') return null;
  if (!['https://my.m.jd.com','https://home.m.jd.com'].includes(location.origin)) return { nickname: '' };
  const nickname = (document.querySelector('.my_header_name')?.textContent || '').trim();
  return nickname && nickname !== '京东用户' ? { nickname } : null;
`;

// Keep a title paired with its own SKU. Among equally ranked products, the last name wins.
const JD_PRODUCT_READER = String.raw`
  const selectJdProduct = (wares, nodes) => {
    const marked = value => value === true || value === 1 || value === '1' ||
      (typeof value === 'string' && value.toLowerCase() === 'true');
    const skus = Array.isArray(wares) ? wares : [];
    const rows = nodes?.length ? nodes : skus;
    let last;
    for (let i = rows.length - 1; i >= 0; i--) {
      const node = nodes?.[i];
      const sku = rows.length === skus.length ? skus[i] || {} : {};
      if (marked(sku.isGift) || node?.closest?.('[class*="gift" i]')) continue;
      const title = [node?.textContent, sku.wname, sku.wareName]
        .find(v => typeof v === 'string' && v.trim() && v.trim().length <= 512)?.trim();
      if (!title || /^(?:【\s*赠品\s*】|\[\s*赠品\s*\]|\(\s*赠品\s*\)|（\s*赠品\s*）|赠品(?:[：:\s]|$))/.test(title)) continue;
      if (marked(sku.isMain)) return {title, sku};
      if (!last) last = {title, sku};
    }
    return last;
  };
`;

// Order progress and the document body can repeat historical scans. Read only JD's separate promises.
const JD_FORECAST_FIELDS = String.raw`
  const jdForecastValues = (record, orderId) => {
    const values = new Set();
    const visit = (row, depth) => {
      if (!row || typeof row !== 'object' || depth > 6) return;
      if (Array.isArray(row)) {
        if (row.length === 1) visit(row[0], depth + 1);
        return;
      }
      if (row.orderId != null && String(row.orderId) !== orderId) return;
      if (['crateTime', 'trackTime', 'opeTime', 'processTime', 'statusTime', 'msgTime', 'trackNodeState']
          .some(key => key in row)) return;
      if (['title', 'name', 'header', 'floorName', 'subTitle', 'text', 'label', 'mId', 'bId', 'moduleId']
          .some(key => typeof row[key] === 'string' && /可能您还想要|猜你喜欢|为你推荐|recommend|guessyoulike|diviner/i.test(row[key]))) return;
      // JD renders info.promiseTime as a window without the surrounding delivery label.
      const windowText = typeof row.promiseTime === 'string' ? row.promiseTime.trim() : '';
      if (windowText) {
        const start = windowText.startsWith('预计') ? '' : '预计';
        const end = windowText.endsWith('送达') ? '' : '送达';
        values.add(start + windowText + end);
      }
      for (const key of ['promiseTip', 'promiseText', 'promise', 'deliveryTip', 'arrival', 'deliveryEstimate', 'arriveTime']) {
        const value = row[key];
        if (typeof value !== 'string') continue;
        const text = value.split(/可能您还想要|猜你喜欢|为你推荐/, 1)[0].trim();
        if (text.includes('预计')) values.add(text);
      }
      for (const key of ['body', 'data', 'result', 'snapshot', 'address', 'addressDetail']) visit(row[key], depth + 1);
    };
    visit(record, 0);
    return [...values];
  };
`;

const READ_JD_ORDERS = JD_ACCOUNT_PAGE_CHECK + JD_PRODUCT_READER + JD_FORECAST_FIELDS + String.raw`
  // One order can appear in both the active tab and the preloaded delivery tab.
  const cards = new Map();
  const addCard = (row, virtual) => {
    const first = cards.get(row.orderId);
    if (!first) {
      cards.set(row.orderId, {row, virtual});
      return;
    }
    const prior = first.row;
    if (first.virtual || virtual ||
        (prior.shopId && row.shopId && prior.shopId !== row.shopId) ||
        (prior.skuId && row.skuId && prior.skuId !== row.skuId)) return;
    if (row.forecast && prior.forecast && row.forecast !== prior.forecast) first.conflict = true;
    if (row.forecast) prior.forecast = first.conflict ? '' : row.forecast;
    if (prior.title || !row.title) return;
    prior.title = row.title;
    if (row.skuId) prior.skuId = row.skuId;
    if (row.shopId) prior.shopId = row.shopId;
  };
  const collected = () => Array.from(cards.values(), item => item.row);
  const jdOrderForecast = (row, orderId) => {
    const values = new Set(jdForecastValues(row, orderId));
    const prompt = row.promptInfo;
    if (typeof prompt?.content === 'string') {
      const parts = prompt.content.split('%%%');
      const variables = Array.isArray(prompt.variableList) ? prompt.variableList : [];
      const slots = variables.slice(0, parts.length - 1);
      if (slots.length === parts.length - 1 && slots.every(v => typeof v === 'string' && v.trim())) {
        const text = slots.reduce((value, v, i) => value + v.trim() + parts[i + 1], parts[0]);
        if (text.includes('送达')) {
          for (const value of jdForecastValues({...prompt, promiseText:text}, orderId)) values.add(value);
        }
      }
    }
    return values.size === 1 ? [...values][0] : '';
  };
  if (!['https://my.m.jd.com','https://trade.m.jd.com','https://home.m.jd.com','https://o.m.jd.com'].includes(location.origin)) {
    return { state: 'pending', stage: 'jd_sync_unexpected_page', scheme: location.protocol, hostname: location.hostname };
  }
  if (location.origin === 'https://o.m.jd.com') {
    const readState = value => typeof value?.state === 'function' ? value.state() :
      typeof value?.getState === 'function' ? value.getState() : null;
    const isOrderStore = value => {
      try { return Boolean(readState(value)?.orderList); } catch (_) { return false; }
    };
    const appRoot = typeof document.getElementById === 'function' ? document.getElementById('app') : document.querySelector?.('#app');
    let store = null;
    if (appRoot) {
      const rootKeys = Object.keys(appRoot).filter(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
      const queue = rootKeys.map(k => appRoot[k]).filter(Boolean);
      if (appRoot._reactRootContainer?._internalRoot?.current) queue.push(appRoot._reactRootContainer._internalRoot.current);
      const visited = new Set();
      let steps = 0;
      while (queue.length && steps < 300 && !store) {
        const fiber = queue.shift();
        if (!fiber || typeof fiber !== 'object' || visited.has(fiber)) continue;
        visited.add(fiber);
        steps++;
        const candidates = [fiber.memoizedProps?.value];
        let contextSteps = 0;
        for (let ctx = fiber.dependencies?.firstContext; ctx && contextSteps++ < 32; ctx = ctx.next) {
          candidates.push(ctx.memoizedValue, ctx.context?._currentValue, ctx.context?._currentValue2);
        }
        for (const val of candidates) {
          if (isOrderStore(val)) {
            store = val;
            break;
          }
        }
        if (!store) {
          if (fiber.child) queue.push(fiber.child);
          if (fiber.sibling) queue.push(fiber.sibling);
          if (fiber.current) queue.push(fiber.current);
        }
      }
    }
    if (store) {
      const storeState = readState(store);
      const ol = storeState?.orderList;
      const fnId = ol?.params?.functionId || 'newUserAllOrderList';
      const raw = Array.isArray(ol?.data?.orderList?.[fnId]) ? ol.data.orderList[fnId] : [];
      const hasBusinessDom = Boolean(document.querySelector?.('[class*="order_state"], [class*="order_item"], [class*="Summary-module__m___"]'));
      if (ol?.status === 3 && !raw.length && !hasBusinessDom) {
        const body = document.body?.innerText || '';
        if (/快速验证|验证一下|滑动验证|人机验证|安全验证/.test(body)) return { state: 'verification' };
        if (/大促异常火爆|稍后再试/.test(body)) return { state: 'unavailable' };
        const authMissing = ol?.isLogin === false || storeState?.isLogin === false ||
          ol?.notLogin === true || storeState?.notLogin === true || ol?.needLogin === true || storeState?.needLogin === true ||
          [ol?.errCode, ol?.errorCode, ol?.code, ol?.data?.errCode, ol?.data?.code].some(code => String(code ?? '') === '731') ||
          /^(?:not[-_]?login|unlogin|need[-_]?login|login[-_]?expired)$/i.test(String(ol?.subCode || ol?.data?.subCode || ''));
        const errorText = [ol?.errMsg, ol?.msg, ol?.message, ol?.data?.errMsg, ol?.data?.msg]
          .filter(value => typeof value === 'string').join(' ');
        const loginMarker = document.querySelector?.('input[type="password"], [class*="login"], [id*="login"], a[href*="plogin.m.jd.com"], a[href*="passport"]');
        if (authMissing || /未登录|请先登录|登录已过期/.test(errorText) ||
          (loginMarker && /未登录|请先登录|登录已过期|重新登录/.test(errorText + ' ' + body))) {
          return { state: 'expired', scheme: location.protocol, hostname: location.hostname };
        }
        return { state: 'unavailable' };
      }
      if ((ol?.status === 0 || raw.length > 0) && (
        Number(ol?.listQurTime?.[fnId]) > 0 || raw.length > 0 ||
        (!ol?.loading && Array.isArray(ol?.data?.orderList?.[fnId]) && ol?.subTabMap?.[fnId]?.isLoading === false)
      )) {
        // The new order page can preload its official delivery tab beside the active list.
        const deliveryTab = 'wait4Delivery';
        const deliveryRows = fnId === deliveryTab ? raw :
          Array.isArray(ol?.data?.orderList?.[deliveryTab]) && Number(ol?.listQurTime?.[deliveryTab]) > 0
            ? ol.data.orderList[deliveryTab] : [];
        const deliveryIds = new Set(deliveryRows.map(item => String(item?.orderId || '').trim()));
        for (const item of (deliveryRows === raw ? raw : [...raw, ...deliveryRows])) {
          const orderId = String(item?.orderId || '').trim();
          if (!/^[0-9]{8,32}$/.test(orderId)) continue;
          const nested = item?.orderMsg?.wareInfoList;
          const root = item?.wareInfoList;
          const product = !item?.isVirtualOrder && (selectJdProduct(nested) || selectJdProduct(root));
          const title = product?.title || '';
          const sku = product?.sku || nested?.[0] || root?.[0] || {};
          const state = String(item?.orderStatusShow || item?.orderStatusInfo?.stateTip || '').trim();
          addCard({
            orderId,
            title,
            forecast: jdOrderForecast(item, orderId),
            state,
            ...(deliveryIds.has(orderId) ? { awaitingDelivery: true } : {}),
            skuId: String(sku.wareId || sku.skuId || ''),
            shopId: String(item?.shopId || item?.shopInfo?.shopId || ''),
          }, item?.isVirtualOrder);
        }
        return { orders: collected() };
      }
    }
  }
  const text = el => (el?.textContent || '').trim();
  const states = Array.from(document.querySelectorAll('[class*="order_state"]'));
  if (!states.length) {
    const entry = document.querySelector('.my_order_entrance.type_orders') ||
      Array.from(document.querySelectorAll('div,span,a,button')).filter(el =>
        text(el) === '全部订单' && el.children.length < 3 && el.getClientRects().length).pop();
    if (entry && !window.__pipiDeliveriesJDOpened) {
      window.__pipiDeliveriesJDOpened = true;
      // The account-page action can choose a regional order host from the exit IP.
      location.assign(${JSON.stringify(JD_ORDER_LIST_URL)});
      return { state: 'pending', stage: 'jd_sync_order_navigation' };
    }
    const body = document.body?.innerText || '';
    if (/暂时没有相关订单|暂无相关订单|没有找到相关订单|没有相关订单|没有筛选到相关订单/.test(body)) return { orders: [] };
    if (/快速验证|验证一下|滑动验证|人机验证|安全验证/.test(body)) return { state: 'verification' };
    if (/大促异常火爆|稍后再试/.test(body)) return { state: 'unavailable' };
    return { state: 'pending', stage: window.innerWidth === 0 || window.innerHeight === 0
      ? 'jd_sync_viewport' : window.__pipiDeliveriesJDOpened
        ? 'jd_sync_order_navigation' : document.readyState === 'complete' ? 'jd_sync_order_entry' : 'jd_sync_orders' };
  }
  for (const state of states) {
    let card = state.parentElement;
    while (card && !card.querySelector('[class*="order_item"]')) card = card.parentElement;
    if (!card || card.querySelectorAll('[class*="order_state"]').length !== 1) continue;
    const data = Array.from(card.querySelectorAll('[data-eparam]')).map(el => {
      try { return JSON.parse(el.getAttribute('data-eparam').replace(/&quot;/g,'"')); }
      catch (_) { return null; }
    }).find(entry => /^[0-9]{8,32}$/.test(String(entry?.orderid || '')));
    if (!data) continue;
    const nodes = card.querySelectorAll('[class*="order_item"] [class*="desc"]');
    const product = !data.isVirtualOrder && selectJdProduct(data.orderSkus, nodes);
    const sku = product?.sku || data.orderSkus?.[0] || {};
    addCard({ orderId: String(data.orderid), title: product?.title || '',
      forecast: jdOrderForecast(data, String(data.orderid)), state: text(state),
      skuId: String(sku.skuid || sku.skuId || data.skuid || ''), shopId: String(data.shopId || sku.shopid || data.shopid || '') }, data.isVirtualOrder);
  }
  return cards.size ? { orders: collected() }
    : { state: 'pending', stage: 'jd_sync_order_cards' };
`;

const CAPTURE_JD_FORECASTS = `(() => {
  if (window !== window.top || location.origin !== 'https://trade.m.jd.com') return;
  if (window.__pipiDeliveriesJdForecastHooked) return;
  window.__pipiDeliveriesJdForecastHooked = true;
  window.__pipiDeliveriesJdForecastDealId = new URLSearchParams(location.search).get('dealId') || '';
  const output = window.__pipiDeliveriesJdForecasts = [];
  ${JD_FORECAST_FIELDS}
  let bytes = 0;
  ${jsForecastMatchesFunction("extractForecastMatches")}
  function bodyHintFrom(rawBody) {
    if (!rawBody) return '';
    if (typeof rawBody === 'string') return rawBody.slice(0, 4096);
    if (typeof URLSearchParams === 'function' && rawBody instanceof URLSearchParams) {
      return rawBody.toString().slice(0, 4096);
    }
    if (typeof FormData === 'function' && rawBody instanceof FormData && typeof rawBody.get === 'function') {
      const fn = rawBody.get('functionId');
      return typeof fn === 'string' ? 'functionId=' + fn : '';
    }
    if (typeof rawBody === 'object' && typeof rawBody.functionId === 'string') {
      return 'functionId=' + rawBody.functionId;
    }
    return '';
  }
  function extractFunctionId(url, bodyHint) {
    const fromUrl = url.searchParams.get('functionId') || '';
    if (fromUrl) return fromUrl;
    if (typeof bodyHint !== 'string' || !bodyHint) return '';
    const encoded = /(?:^|[?&])functionId=([^&#]+)/i.exec(bodyHint);
    if (encoded) {
      try { return decodeURIComponent(encoded[1]); } catch (_) { return encoded[1]; }
    }
    if (bodyHint.includes('functionId')) {
      const jsonMatch = /"functionId"\\s*:\\s*"([^"]+)"/i.exec(bodyHint);
      if (jsonMatch) return jsonMatch[1];
    }
    return '';
  }
  function hasExcludedToken(text) {
    if (!text) return false;
    if (/(?:recommend|diviner|guess|youlike|maylike|banner|advert|marketing|coupon|comment|browse)/i.test(text)) {
      return true;
    }
    if (/(?:(?:^|[^A-Za-z])(?:ad|ads)|(?<=[a-z])(?:Ad|Ads))(?=$|[^a-z])/.test(text)) {
      return true;
    }
    if (/(?:(?:^|[^A-Za-z])hot|(?<=[a-z])Hot)(?=$|[^a-z])/.test(text)) {
      return true;
    }
    return false;
  }
  function approved(address, bodyHint) {
    try {
      const url = new URL(address, location.href);
      if (url.protocol !== 'https:' || url.username || url.password) return false;
      if (url.hostname !== 'trade.m.jd.com' && url.hostname !== 'api.m.jd.com') return false;
      const full = url.pathname + url.search;
      const fnId = extractFunctionId(url, bodyHint);
      if (hasExcludedToken(full) || hasExcludedToken(fnId)) return false;
      const target = fnId ? full + '&functionId=' + fnId : full;
      if (url.hostname === 'trade.m.jd.com') {
        return /(?:order|wuliu|track|logistics|waybill|deal|detail|parcel|express|delivery|promise|snapshot)/i.test(target);
      }
      return /(?:order|track|wuliu|logistics|waybill|promise|delivery|express|parcel|union|deal|detail|progress|snapshot)/i.test(target);
    } catch (_) {
      return false;
    }
  }
  function keep(address, text, bodyHint) {
    const currentDealId = new URLSearchParams(location.search).get('dealId') || '';
    if (window.__pipiDeliveriesJdForecastDealId !== currentDealId) {
      window.__pipiDeliveriesJdForecastDealId = currentDealId;
      output.length = 0;
      bytes = 0;
    }
    if (!approved(address, bodyHint) || typeof text !== 'string' || !text || text.length > 1048576 || bytes + text.length > 2097152) return;
    bytes += text.length;
    const trimmed = text.trim();
    const jsonp = /^[A-Za-z0-9_$]+\\(([\\s\\S]*)\\)\\s*;?$/.exec(trimmed);
    let payload;
    try { payload = JSON.parse(jsonp ? jsonp[1] : trimmed); } catch (_) { return; }
    for (const value of jdForecastValues(payload, currentDealId)) {
      for (const hit of extractForecastMatches(value)) {
        if (hit && !output.includes(hit) && output.length < 32) output.push(hit);
      }
    }
  }
  if (typeof window.fetch === 'function') {
    const fetchPage = window.fetch;
    window.fetch = function (...args) {
      const first = args[0];
      const init = args[1];
      const reqUrl = typeof first === 'string' ? first : (first?.url || '');
      const reqHint = bodyHintFrom(init?.body) || bodyHintFrom(first?.body);
      return fetchPage.apply(this, args).then(response => {
        const targetUrl = response?.url || reqUrl;
        if (response?.ok && approved(targetUrl, reqHint) && typeof response.clone === 'function') {
          response.clone().text().then(text => keep(targetUrl, text, reqHint)).catch(() => {});
        }
        return response;
      });
    };
  }
  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype?.send) {
    const open = XMLHttpRequest.prototype.open;
    if (typeof open === 'function') {
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__pipiJdUrl = typeof url === 'string' ? url : String(url || '');
        return open.call(this, method, url, ...rest);
      };
    }
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      const reqHint = bodyHintFrom(args[0]);
      if (typeof this.addEventListener === 'function') {
        this.addEventListener('load', () => {
          const targetUrl = this.responseURL || this.__pipiJdUrl || '';
          if (this.status >= 200 && this.status < 300 && approved(targetUrl, reqHint)) {
            if (this.responseType === '' || this.responseType === 'text') keep(targetUrl, this.responseText, reqHint);
            else if (this.responseType === 'json') {
              try { keep(targetUrl, JSON.stringify(this.response), reqHint); } catch (_) {}
            }
          }
        }, { once: true });
      }
      return send.apply(this, args);
    };
  }
})();`;

function readJdParcel(order: string, orderOnly = false) {
  return JD_ACCOUNT_PAGE_CHECK + JD_PRODUCT_READER + String.raw`
    if (location.origin !== 'https://trade.m.jd.com' || location.pathname !== '/order/deal_wuliu_jdm.shtml') return null;
    const orderIds = new URLSearchParams(location.search).getAll('dealId');
    const orderId = ` + JSON.stringify(order) + String.raw`;
    const orderOnly = ` + orderOnly + String.raw`;
    if (orderIds.length !== 1 || orderIds[0] !== orderId) return null;
    const text = (document.body?.innerText || '').split(/可能您还想要|猜你喜欢|为你推荐/)[0];
    const summary = document.querySelector?.('[class*="Summary-module__m___"]') || null;
    const copies = summary?.querySelectorAll?.('[class*="Summary-module__copy___"][data-copy-cont]') || [];
    const waybills = new Set(Array.from(copies, node => (node.getAttribute('data-copy-cont') || '').trim())
      .filter(value => /^[A-Za-z0-9-]{8,}$/.test(value)));
    const structured = waybills.size > 0;
    if (!structured) {
      for (const item of text.matchAll(/(?:运单号|快递单号|物流单号)\s*[:：]?\s*([A-Za-z0-9-]{8,})/g)) {
        waybills.add(item[1]);
      }
    }
    const nodes = summary?.querySelectorAll?.(
      '[class*="Summary-module__single___"] [class*="Summary-module__text___"],' +
      '[class*="Summary-module__multi"] [class*="Summary-module__text___"]');
    const estimates = new Set();
    ` + jsForecastMatchesFunction("extractForecastMatches") + String.raw`
    const collectEstimates = raw => {
      if (typeof raw !== 'string') return;
      for (const candidate of extractForecastMatches(raw.split(/可能您还想要|猜你喜欢|为你推荐/, 1)[0])) {
        estimates.add(candidate);
      }
    };
    if (Array.isArray(window.__pipiDeliveriesJdForecasts) &&
        (!window.__pipiDeliveriesJdForecastDealId || window.__pipiDeliveriesJdForecastDealId === orderId)) {
      for (const item of window.__pipiDeliveriesJdForecasts) collectEstimates(item);
    }
    const excluded = '[class*="timeline" i], [class*="trace" i], [class*="trackList" i], [class*="trackItem" i], '
      + '[class*="progress" i], [class*="message" i], [class*="order_wuliubar" i], [class*="recommend" i]';
    const callouts = document.querySelectorAll?.(
      '[class*="bubble" i], [class*="callout" i]'
    ) || [];
    for (const node of Array.from(callouts).slice(0, 40)) {
      if (node.closest?.(excluded) || node.querySelector?.(excluded)) continue;
      collectEstimates(node.innerText || node.textContent || '');
    }
    const forecast = estimates.size === 1 ? [...estimates][0] : '';
    if (orderOnly) {
      const ids = Array.from(text.matchAll(/(?:订单编号|订单号)\s*[:：]?\s*([A-Za-z0-9_-]+)/g), item => item[1]);
      if (ids.length !== 1 || ids[0] !== orderId || waybills.size > 1) return null;
      const line = text.match(/我要催单\s*([^\r\n]{2,160}?)\s*(?:(?:\d+\s*件\s*)?(?:国内承运人|承运人|运单号)|\d+\s*件\s*$)/);
      const candidate = (nodes?.length ? selectJdProduct([], nodes) : selectJdProduct([{wname:line?.[1]}]))?.title;
      const title = candidate && !/^(?:预计|温馨提示|您的订单|订单编号|取件码|收货地址|运单号)/.test(candidate) ? candidate : '';
      return title || forecast ? {orderId, waybill:'', title, ...(forecast ? {forecast} : {})} : null;
    }
    const product = structured ? selectJdProduct([], nodes)
      : selectJdProduct([{ wname: text.match(/我要催单\s*([\s\S]{4,160}?)\s*(?:\d+\s*件|国内承运人|承运人|运单号|$)/)?.[1] }]);
    const title = product?.title || '';
    const codes = new Set(Array.from(text.matchAll(/(?:取件码|提货码|取货码|凭码|自提码)[:：\s]*([A-Za-z0-9-]{3,12})(?![A-Za-z0-9-])/g), item => item[1]));
    return waybills.size === 1 && (structured || title || forecast || estimates.size > 0 || codes.size === 1) ?
      { waybill: [...waybills][0], title, forecast, forecasts: [...estimates], code: codes.size === 1 ? [...codes][0] : '' } : null;
  `;
}

const PDD_WAYBILL_FIELDS = ["tracking_number", "trackingNumber", "tracking_no", "mailNo", "mail_no",
  "express_no", "expressNo", "logistics_no", "waybillNo", "waybill_no", "delivery_no"];
const PDD_ORDER_FIELDS = ["order_sn", "orderSn", "order_id", "orderId", "mall_order_sn"];
const pddForecastScript = `
  function forecastValues(row) {
    const forecast = row.time_forecast ?? row.timeForecast;
    const fields = forecast && typeof forecast === 'object' ? Object.values(forecast).slice(0, 24) : [forecast];
    return fields.filter(value => typeof value === 'string').map(value => value.slice(0, 256));
  }
`;
const capturePddOrders = (accountId: string) => `(() => {
  if (window !== window.top || location.origin !== 'https://mobile.yangkeduo.com') return;
  ${pddForecastScript}
  const account = ${JSON.stringify(accountId)};
  const waybillKeys = ${JSON.stringify(PDD_WAYBILL_FIELDS)};
  const orderKeys = ${JSON.stringify(PDD_ORDER_FIELDS)};
  const orderPaths = new Set(['/proxy/api/api/aristotle/order_list_v3','/proxy/api/api/aristotle/order_list_v4']);
  const trackboxPath = '/proxy/api/api/express_trackbox/list';
  const paths = new Set([...orderPaths, trackboxPath, '/proxy/api/api/express/shipping/track']);
  const output = [];
  const field = (object, keys) => {
    for (const key of keys) {
      const value = object?.[key];
      if (typeof value === 'string' || typeof value === 'number') {
        const text = String(value).trim();
        if (text) return text;
      }
    }
    return '';
  };
  let bytes = 0;
  let responseCount = 0, rounds = 0, idle = 0, previousCount = 0, nextAdvance = 0, orderListRead = false;
  let pendingReads = 0, sawOrderControl = false;
  let observedOrdersDocument = false;
  let failureCode = 'pdd_no_order_response', httpStatus;
  let anti = '', probe = 'idle', active = true;
  let receiptAttempts = 0, nextReceiptAttempt = 0, waitingForReceipt = false;
  const [receiptLabel, ...pageLabels] = ${JSON.stringify(PDD_ORDER_CONTROLS)};
  function shippingId(row, waybill) {
    if (typeof row.jump_url === 'string') {
      const jump = new URL(row.jump_url, location.href);
      if (jump.origin === location.origin && !jump.username && !jump.password &&
        jump.pathname === '/psnl_goods_help.html' && jump.searchParams.getAll('shipping_id').length === 1 &&
        jump.searchParams.getAll('tracking_number').length === 1 &&
        (jump.searchParams.get('tracking_number') || '').toUpperCase().replace(/[^A-Z0-9]/g, '') ===
          waybill.toUpperCase().replace(/[^A-Z0-9]/g, '')) {
        const id = jump.searchParams.get('shipping_id');
        if (/^[1-9][0-9]{0,19}$/.test(id)) return id;
      }
    }
    const raw = field(row, ['shipping_id', 'shippingId']);
    return /^[1-9][0-9]{0,19}$/.test(raw) ? raw : '';
  }
  function extractTraces(row) {
    const raw = row?.shipping?.traces ?? row?.traces ?? row?.express_traces ?? row?.track_list;
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (const item of raw.slice(0, 100)) {
      const time = field(item, ['time', 'ftime', 'accept_time', 'status_time']);
      const info = field(item, ['info', 'context', 'desc', 'status_desc', 'detail']);
      if (time && info) out.push({ time: time.slice(0, 64), info: info.slice(0, 2000) });
    }
    return out.length ? out : undefined;
  }
  function jumpOrderId(row) {
    if (typeof row?.jump_url !== 'string') return '';
    try {
      const jump = new URL(row.jump_url, location.href);
      if (jump.origin !== location.origin || jump.username || jump.password) return '';
      for (const key of orderKeys) {
        const values = jump.searchParams.getAll(key).map(v => v.trim()).filter(Boolean);
        if (values.length === 1) return values[0];
      }
    } catch (_) {}
    return '';
  }
  const normWaybill = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  function distinctSubtreeWaybills(node, depth, seen) {
    if (!node || typeof node !== 'object' || depth > 32 || seen.size > 1) return;
    if (!Array.isArray(node)) {
      const candidate = field(node, waybillKeys);
      const canonical = normWaybill(candidate);
      if (candidate.length >= 5 && candidate.length <= 64 && canonical.length >= 5) {
        seen.add(canonical);
        if (seen.size > 1) return;
      }
    }
    for (const child of Object.values(node)) {
      distinctSubtreeWaybills(child, depth + 1, seen);
      if (seen.size > 1) return;
    }
  }
  function scan(value, order, inheritedShipping, inheritedWaybill, depth) {
    if (!value || typeof value !== 'object' || depth > 32) return;
    if (Array.isArray(value)) {
      if (inheritedShipping && !inheritedWaybill) {
        const arrayWaybills = new Set();
        distinctSubtreeWaybills(value, depth, arrayWaybills);
        if (arrayWaybills.size > 1) inheritedShipping = '';
      }
      value.forEach(child => scan(child, order, inheritedShipping, inheritedWaybill, depth + 1));
      return;
    }
    order = field(value, orderKeys) || jumpOrderId(value) || order;
    const waybill = field(value, waybillKeys);
    const ownShipping = field(value, ['shipping_id', 'shippingId']);
    if (/^[1-9][0-9]{0,19}$/.test(ownShipping)) {
      if (waybill) {
        inheritedShipping = ownShipping;
        inheritedWaybill = normWaybill(waybill);
      } else {
        const subtreeWaybills = new Set();
        distinctSubtreeWaybills(value, depth, subtreeWaybills);
        if (subtreeWaybills.size === 1) {
          inheritedShipping = ownShipping;
          inheritedWaybill = [...subtreeWaybills][0];
        } else {
          inheritedShipping = '';
          inheritedWaybill = '';
        }
      }
    }
    if (waybill.length >= 5 && waybill.length <= 64) {
      let title = '';
      let image = '';
      if (Array.isArray(value.order_goods)) {
        for (let gi = value.order_goods.length - 1; gi >= 0; gi--) {
          const item = value.order_goods[gi];
          if (!item || typeof item !== 'object') continue;
          const rawThumb = item.thumb_url ?? item.thumbUrl;
          const thumb = typeof rawThumb === 'string' && rawThumb.trim() && rawThumb.length <= 2048
            ? rawThumb.trim() : '';
          if (!image && thumb) image = thumb;
          if (!title) {
            const candidate = field(item, ['goods_name','goods_title']).slice(0, 512);
            if (candidate) {
              title = candidate;
              if (thumb) image = thumb;
            }
          }
          if (title && image) break;
        }
      }
      let id = '';
      try { id = shippingId(value, waybill); } catch (_) {}
      if (!id && inheritedShipping && (!inheritedWaybill || inheritedWaybill === normWaybill(waybill))) {
        id = inheritedShipping;
      }
      const traces = extractTraces(value);
      const forecast = forecastValues(value);
      const shippedAt = field(value, ['shipping_time']);
      output.push({ waybill, orderId: order, shippingId: id, title, image, forecast, shippedAt, ...(traces ? { traces } : {}) });
    }
    Object.values(value).forEach(child => scan(child, order, inheritedShipping, inheritedWaybill, depth + 1));
  }
  function approvedPath(address) {
    try {
      const url = new URL(address, location.href);
      return url.origin === location.origin && paths.has(url.pathname) && !url.username && !url.password ? url.pathname : '';
    } catch (_) { return ''; }
  }
  function noteOrderFailure(path, code, status) {
    if (!active || !orderPaths.has(path)) return;
    failureCode = code;
    httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  }
  function keep(address, text, status) {
    const path = approvedPath(address);
    if (!active || !path) return;
    if (typeof text !== 'string') return noteOrderFailure(path, 'pdd_order_body', status);
    if (bytes + text.length > 2097152 || responseCount >= 24) return noteOrderFailure(path, 'pdd_capture_limit', status);
    let value;
    try { value = JSON.parse(text); } catch (_) { return noteOrderFailure(path, 'invalid_json', status); }
    const code = String(value?.error_code ?? '');
    if (value?.success === false || !['', '0', '1000000'].includes(code)) {
      return noteOrderFailure(path, 'upstream_business_error', status);
    }
    noteOrderFailure(path, 'pdd_order_shape', status);
    try {
      bytes += text.length;
      scan(value, '', '', '', 0);
      if (orderPaths.has(path) && Array.isArray(value?.orders)) orderListRead = true;
      responseCount++;
    } catch (_) {}
  }
  function noteRequest(address, method, body) {
    if (!active || !account || probe !== 'idle' || String(method).toUpperCase() !== 'POST' ||
      typeof body !== 'string' || body.length > 2097152) return;
    try {
      const url = new URL(address, location.href);
      if (!approvedPath(address) || !orderPaths.has(url.pathname)) return;
      const data = JSON.parse(body);
      const token = data.anti_content ?? data.antiContent;
      if (typeof token === 'string' && token.trim()) anti = token;
    } catch (_) {}
  }
  function showsEmptyOrderList() {
    const type = new URL(location.href).searchParams.get('type') || '0';
    if (type !== '0' && type !== '3') return false;
    // The compact empty panel and the footer of a populated list share their text.
    // Only the empty panel is a direct child of the orders container.
    const hints = document.querySelectorAll('.orders-content > div > p:first-child, .orders-content > .loading-text > span:first-child');
    for (const hint of hints) {
      const compact = hint.tagName === 'SPAN';
      if ((hint.innerText || '').trim() !== (compact ? '没找到订单？试试' : '您还没有相关的订单')) continue;
      const next = hint.nextElementSibling;
      if (!next?.matches(compact ? 'span.go-all-order' : 'p')) continue;
      const link = compact ? next : next.querySelector('span');
      if (link?.innerText.trim() === '查看全部' && hint.getClientRects().length &&
          getComputedStyle(hint).visibility === 'visible') return true;
    }
    return false;
  }
  const availableTabNode = node => Boolean(node) && !node.hidden && !node.disabled &&
    node.getAttribute?.('aria-disabled') !== 'true' &&
    !node.closest?.('[hidden],[inert],[aria-hidden="true"]') &&
    (!node.getClientRects || node.getClientRects().length > 0) &&
    (typeof getComputedStyle !== 'function' || (
      getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).display !== 'none'
    ));
  function receiptTab() {
    const labels = Array.from(document.querySelectorAll('div.fixed-nav-item-orders > span'))
      .filter(label => availableTabNode(label) && (!label.parentElement || availableTabNode(label.parentElement)));
    if (!labels.length) return;
    const receipt = labels.find(label => /^待收货(?:\\s*[（(]?[0-9]+[+]?[）)]?)?$/.test((label.innerText || label.textContent || '').trim()));
    if (!receipt) return { active: false };
    const siblings = labels.filter(label => label.parentElement?.parentElement === receipt.parentElement?.parentElement);
    const classes = siblings.map(label => (label.className || '').split(/\\s+/).filter(Boolean));
    // The selected title has one extra class. Its generated name changes between site builds.
    const selected = siblings.filter((_, index) => siblings.length > 1 && classes[index].some(name =>
      classes.every((other, i) => i === index || !other.includes(name))));
    const type = new URL(location.href).searchParams.get('type');
    const active = selected.length ? selected.length === 1 && selected[0] === receipt && (!type || type === '3') : type === '3';
    return { button: receipt.parentElement, active };
  }
  function advance(onControl) {
    const previousY = window.scrollY;
    window.scrollTo?.(0, document.body?.scrollHeight || 0);
    let scrolled = window.scrollY !== previousY;
    for (const node of document.querySelectorAll('.orders-content, .orders-content *')) {
      if (node.scrollHeight > node.clientHeight + 80) {
        const previousTop = node.scrollTop;
        node.scrollTop = node.scrollHeight;
        if (node.scrollTop !== previousTop) scrolled = true;
      }
    }
    const page = new URL(location.href);
    const hits = [];
    for (const node of document.querySelectorAll('div,span,button,a,li')) {
      const text = (node.innerText || '').trim();
      if (pageLabels.includes(text)) hits.push({ node, label: text });
    }
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      if (hits[i + 1] && hit.node.contains(hits[i + 1].node)) continue;
      // A promotional link can supply the entire caption of its wrapper.
      const link = hit.node.closest?.('a[href]');
      if (link) {
        const href = (link.getAttribute('href') || '').trim();
        let target;
        try { target = new URL(href, document.baseURI || location.href); } catch (_) { continue; }
        if (!href || href.startsWith('#') || (link.target && link.target.toLowerCase() !== '_self') ||
          target.username || target.password || target.origin !== page.origin || target.pathname !== page.pathname ||
          target.search === page.search || target.searchParams.get('type') !== '3' ||
          ['express_tab_id','express_type'].some(key => target.searchParams.get(key) !== page.searchParams.get(key))) continue;
      } else if (!hit.node.closest?.(hit.label === '加载更多' ? '.orders-content' : '.orders-content > .loading-text')) {
        continue;
      }
      sawOrderControl = true;
      hit.node.scrollIntoView?.();
      onControl?.(hit.label);
      hit.node.click();
      return true;
    }
    return scrolled;
  }
  const fetchPage = window.fetch;
  window.__pipiDeliveriesPddRead = (onControl) => {
    if (!active) return null;
    if (anti && probe === 'idle') {
      const token = anti;
      anti = '';
      probe = 'running';
      const address = location.origin + trackboxPath + '?pdduid=' + encodeURIComponent(account);
      Promise.resolve().then(() => fetchPage.call(window, address, {
        method: 'POST', credentials: 'include', redirect: 'error',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'anti-content': token },
        body: JSON.stringify({ offset: 0, count: 20, status_type: 0, query_type: 0, entry_source: null, anti_content: token }),
      })).then(async (response) => {
        if (response.ok && approvedPath(response.url) === trackboxPath) keep(response.url, await response.clone().text(), response.status);
      }).catch(() => {}).finally(() => { probe = 'done'; });
    }
    const now = Date.now();
    const onOrdersPage = location.pathname === '/orders.html';
    const mounted = onOrdersPage && document.readyState !== 'loading';
    const receipt = mounted ? receiptTab() : undefined;
    if (receipt) {
      sawOrderControl = true;
      waitingForReceipt = !receipt.active;
    } else if (mounted) {
      waitingForReceipt = false;
    }
    if (waitingForReceipt) {
      // The previous list and its empty panel can remain visible while the tab click is ignored.
      observedOrdersDocument = false;
      const code = failureCode === 'pdd_no_order_response' || (orderListRead && failureCode === 'pdd_order_shape')
        ? 'pdd_receipt_tab_unconfirmed' : failureCode;
      const status = code === 'pdd_receipt_tab_unconfirmed' ? undefined : httpStatus;
      if (receipt?.button && receiptAttempts < 3 && now >= nextReceiptAttempt) {
        receiptAttempts++;
        nextReceiptAttempt = now + 2500;
        onControl?.(receiptLabel);
        receipt.button.click();
      }
      return { state: 'pending', waitingForReceipt: true, failureCode: code, httpStatus: status };
    }
    const emptyPanel = mounted && showsEmptyOrderList();
    const loadedEmptyPanel = emptyPanel && document.readyState === 'complete';
    if ((!receipt || receipt.active) && mounted && !emptyPanel && rounds < 10 && idle < 3 && now >= nextAdvance) {
      if (rounds) idle = responseCount === previousCount ? idle + 1 : 0;
      if (idle < 3) {
        previousCount = responseCount;
        nextAdvance = now + 2500;
        const advanced = advance(onControl);
        if (rounds || advanced || responseCount || failureCode !== 'pdd_no_order_response') rounds++;
      }
    }
    const paginationDone = loadedEmptyPanel || !onOrdersPage || idle >= 3 || (rounds >= 10 && now >= nextAdvance);
    const settled = paginationDone && probe !== 'running' && !pendingReads;
    let detail = failureCode;
    if (pendingReads) detail = 'pdd_order_pending';
    else if (failureCode === 'pdd_no_order_response') {
      if (responseCount) detail = 'pdd_no_usable_parcel';
      else if (!onOrdersPage) detail = 'pdd_order_unexpected_page';
      else if (!sawOrderControl) detail = 'pdd_order_no_controls';
    }
    const status = pendingReads ? undefined : httpStatus;
    // The first paint can show an empty panel before the list starts loading.
    const confirmedEmpty = observedOrdersDocument && loadedEmptyPanel && settled && failureCode === 'pdd_no_order_response';
    if (onOrdersPage && document.readyState !== 'loading') observedOrdersDocument = true;
    if (orderListRead || output.length || confirmedEmpty) {
      return { state: settled ? 'complete' : 'pending', orders: output, orderListRead: orderListRead || confirmedEmpty,
        failureCode: detail, httpStatus: status };
    }
    // An idle page stops advancing. Its first order response can still arrive within the host deadline.
    const awaitingFirstResponse = !responseCount && failureCode === 'pdd_no_order_response';
    return { state: settled && !awaitingFirstResponse ? 'unavailable' : 'pending', failureCode: detail, httpStatus: status };
  };
  window.addEventListener?.('pagehide', () => { active = false; anti = ''; }, { once: true });
  window.fetch = function (...args) {
    const [input, init] = args;
    const requestUrl = typeof input === 'string' ? input : input?.url ?? input?.href;
    noteRequest(requestUrl, init?.method || input?.method, init?.body);
    const path = approvedPath(requestUrl);
    const request = fetchPage.apply(this, args);
    if (!path) return request;
    pendingReads++;
    request.then(async response => {
      if (path !== approvedPath(response.url)) return noteOrderFailure(path, 'pdd_order_redirect');
      if (!response.ok) return noteOrderFailure(path, 'pdd_order_http', response.status);
      try { keep(response.url, await response.clone().text(), response.status); }
      catch (_) { noteOrderFailure(path, 'pdd_order_body', response.status); }
    }, () => noteOrderFailure(path, 'pdd_order_request')).finally(() => { pendingReads--; });
    return request;
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, address, ...args) {
    this.__pipiPddRequest = [address, method];
    return open.call(this, method, address, ...args);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__pipiPddRequest) noteRequest(...this.__pipiPddRequest, args[0]);
    const path = approvedPath(this.__pipiPddRequest?.[0]);
    if (!path) return send.apply(this, args);
    const finished = () => {
      pendingReads--;
      if (!this.status) return noteOrderFailure(path, 'pdd_order_request');
      if (path !== approvedPath(this.responseURL)) return noteOrderFailure(path, 'pdd_order_redirect');
      if (this.status < 200 || this.status >= 300) return noteOrderFailure(path, 'pdd_order_http', this.status);
      if (this.responseType === '' || this.responseType === 'text') keep(this.responseURL, this.responseText, this.status);
      else if (this.responseType === 'json') keep(this.responseURL, JSON.stringify(this.response), this.status);
      else noteOrderFailure(path, 'pdd_order_body', this.status);
    };
    this.addEventListener('loadend', finished, { once: true });
    pendingReads++;
    try { return send.apply(this, args); }
    catch (error) {
      this.removeEventListener('loadend', finished);
      pendingReads--;
      noteOrderFailure(path, 'pdd_order_request');
      throw error;
    }
  };
})();`;

export type PlatformBackgroundRun = Readonly<{
  signal: AbortSignal;
  deadlineAtMs: number;
  isCurrent: () => boolean;
}>;

function assertCurrent(platform: WebPlatform, session: PlatformSession, signal?: AbortSignal, background?: PlatformBackgroundRun) {
  if (signal?.aborted || !(background ? background.isCurrent() : projectionSceneActive()) ||
      !currentPlatformSession(platform, session.generation)) throw new PlatformWireError("changed");
}

const JD_EMPTY_DISCOVERY_COOLDOWN_MS = 10 * 60_000;
const JD_WAYBILL_DISCOVERY_COOLDOWN_MS = 60 * 60_000;
const JD_MISMATCHED_ORDER_EXPIRY_MS = 60 * 60_000;
const JD_DISCOVERY_STORAGE_KEY = "pipi.deliveries.jd.discovery.v1";
const JD_ESTIMATE_READS_PER_ROUND_CAP = 4;
const JD_MANUAL_DISCOVERY_LIMIT = 16;
const JD_FORECAST_SETTLE_MAX_POLLS = 3;
const JD_FORECAST_SETTLE_MAX_MS = 1_200;

type JdCheckedOrderEntry = { waybill: string; atMs: number; fieldsAtMs?: number };
function lastJdOrderRead(entry?: JdCheckedOrderEntry): number {
  return Math.max(entry?.atMs ?? 0, entry?.fieldsAtMs ?? 0);
}
type JdPersistedDiscoveryState = {
  generation: string;
  waybillCooldowns: Record<string, number>;
  checkedOrders: Record<string, JdCheckedOrderEntry>;
};
let jdDiscoveryMemoryState: JdPersistedDiscoveryState | undefined;

function readJdDiscoveryState(generation: string): JdPersistedDiscoveryState {
  if (!generation) return { generation: "", waybillCooldowns: {}, checkedOrders: {} };
  if (typeof Storage !== "undefined" && typeof Storage.get === "function") {
    try {
      const raw = Storage.get<string>(JD_DISCOVERY_STORAGE_KEY, { shared: true });
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<JdPersistedDiscoveryState>;
        if (parsed?.generation === generation) {
          const waybillCooldowns: Record<string, number> = {};
          if (isPlainObject(parsed.waybillCooldowns)) {
            for (const [wb, at] of Object.entries(parsed.waybillCooldowns)) {
              if (typeof at === "number" && Number.isFinite(at)) waybillCooldowns[wb] = at;
            }
          }
          // Every writer since this key was introduced (563dfc92) stores `{ waybill, atMs }` per order; an entry in
          // any other shape is unreadable and the order is simply read again.
          const checkedOrders: Record<string, JdCheckedOrderEntry> = {};
          if (isPlainObject(parsed.checkedOrders)) {
            for (const [oid, entry] of Object.entries(parsed.checkedOrders)) {
              if (isPlainObject(entry) && typeof entry.waybill === "string" &&
                  typeof entry.atMs === "number" && Number.isFinite(entry.atMs)) {
                checkedOrders[oid] = { waybill: entry.waybill, atMs: entry.atMs,
                  ...(typeof entry.fieldsAtMs === "number" && Number.isFinite(entry.fieldsAtMs)
                    ? { fieldsAtMs: entry.fieldsAtMs } : {}) };
              }
            }
          }
          return { generation, waybillCooldowns, checkedOrders };
        }
      }
    } catch {
      // Fall back to empty state if shared Storage read fails.
    }
    return { generation, waybillCooldowns: {}, checkedOrders: {} };
  }
  return jdDiscoveryMemoryState?.generation === generation
    ? {
        generation,
        waybillCooldowns: { ...jdDiscoveryMemoryState.waybillCooldowns },
        checkedOrders: { ...jdDiscoveryMemoryState.checkedOrders },
      }
    : { generation, waybillCooldowns: {}, checkedOrders: {} };
}

function writeJdDiscoveryState(state: JdPersistedDiscoveryState): void {
  const orderEntries = Object.entries(state.checkedOrders)
    .sort((a, b) => lastJdOrderRead(b[1]) - lastJdOrderRead(a[1]))
    .slice(0, 256);
  const waybillEntries = Object.entries(state.waybillCooldowns)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 256);
  const bounded: JdPersistedDiscoveryState = {
    generation: state.generation,
    waybillCooldowns: Object.fromEntries(waybillEntries),
    checkedOrders: Object.fromEntries(orderEntries),
  };
  jdDiscoveryMemoryState = bounded;
  if (typeof Storage !== "undefined" && typeof Storage.set === "function") {
    try {
      Storage.set(JD_DISCOVERY_STORAGE_KEY, JSON.stringify(bounded), { shared: true });
    } catch {
      // Keep in-memory state if shared Storage write fails.
    }
  }
}

export function resetJdEstimateCooldownsForTests(): void {
  jdDiscoveryMemoryState = undefined;
  if (typeof Storage !== "undefined" && typeof Storage.remove === "function") {
    try { Storage.remove(JD_DISCOVERY_STORAGE_KEY, { shared: true }); } catch { /* ignore */ }
  } else if (typeof Storage !== "undefined" && typeof Storage.set === "function") {
    try { Storage.set(JD_DISCOVERY_STORAGE_KEY, "", { shared: true }); } catch { /* ignore */ }
  }
}

export function isJdWaybillDiscoveryCoolingDown(waybill: string, generation: string, now = Date.now()): boolean {
  const normalized = normalizeWaybill(waybill);
  if (!normalized || !generation) return false;
  const atMs = readJdDiscoveryState(generation).waybillCooldowns[normalized];
  return typeof atMs === "number" && now - atMs < JD_WAYBILL_DISCOVERY_COOLDOWN_MS;
}

function emptyJdDiscoveryCoolingDown(entry: JdCheckedOrderEntry | undefined, now: number): boolean {
  return !!entry && !entry.waybill && entry.atMs > 0 && now >= entry.atMs && now - entry.atMs < JD_EMPTY_DISCOVERY_COOLDOWN_MS;
}

export function isJdOrderEstimateCoolingDown(orderId: string, generation: string, now = Date.now()): boolean {
  return emptyJdDiscoveryCoolingDown(readJdDiscoveryState(generation).checkedOrders[orderId], now);
}

export function missingJdDeliveryEstimate(shipment: Shipment, now = Date.now()): boolean {
  if (!deliveryEstimateApplies(shipment)) return false;
  return !displayedPlatformFields(shipment, now).estimate;
}

function resolveJdParcelEstimate(row: Record<string, unknown>, now: number): string {
  const candidates = Array.isArray(row.forecasts) ? row.forecasts : [row.forecast];
  return uniqueDeliveryForecast(candidates, now) || normalizeParcelDeliveryEstimate(row.forecast, now);
}

async function ensureJdForecastCapture(web: WebViewController, deadline: number, signal?: AbortSignal): Promise<void> {
  const supported = web as WebViewController & {
    __pipiJdForecastHookInstalled?: boolean;
    addUserScript?: (options: { source: string; injectionTime: "documentStart"; forMainFrameOnly: boolean }) => Promise<string>;
  };
  if (supported.__pipiJdForecastHookInstalled || typeof supported.addUserScript !== "function") return;
  await waitForRefresh(
    supported.addUserScript({ source: CAPTURE_JD_FORECASTS, injectionTime: "documentStart", forMainFrameOnly: true }),
    deadline,
    signal,
  );
  supported.__pipiJdForecastHookInstalled = true;
}

async function readJdParcelPage(
  session: PlatformSession,
  web: WebViewController,
  url: string,
  order: string,
  deadline: number,
  fields: { forecast?: boolean; title: boolean; orderOnly?: boolean },
  signal?: AbortSignal,
  background?: PlatformBackgroundRun,
): Promise<Record<string, unknown>> {
  const { forecast: waitForForecast, title: waitForTitle, orderOnly = false } = fields;
  if (!orderOnly || waitForForecast) await ensureJdForecastCapture(web, deadline, signal);
  const settleDeadline = Math.min(deadline, Date.now() + 12_000);
  let waybillSeenAt = 0;
  let settlePolls = 0;
  const raw = await pageResult(
    "jingdong",
    session,
    web,
    url,
    readJdParcel(order, orderOnly),
    deadline,
    undefined,
    undefined,
    signal,
    waitForForecast || waitForTitle
      ? (value) => {
          const item = asPlainObject(value);
          if (orderOnly ? item.orderId !== order : !normalizeWaybill(cleanScalarText(item.waybill))) return false;
          const nowMs = Date.now();
          if ((!waitForForecast || resolveJdParcelEstimate(item, nowMs)) && (!waitForTitle || productTitle(item.title))) return false;
          if (!waybillSeenAt) waybillSeenAt = nowMs;
          settlePolls += 1;
          return (
            settlePolls <= JD_FORECAST_SETTLE_MAX_POLLS &&
            nowMs - waybillSeenAt < JD_FORECAST_SETTLE_MAX_MS &&
            nowMs + 250 < settleDeadline
          );
        }
      : undefined,
    undefined, background,
  );
  return asPlainObject(raw);
}

function jdOrderFields(order: string, row: Record<string, unknown>): PlatformParcel | undefined {
  if (row.orderId !== order) return;
  const title = productTitle(row.title);
  const estimate = resolveJdParcelEstimate(row, Date.now());
  if (!title && !estimate) return;
  return { source: "jingdong", waybill: "", orderIds: [order], title, estimate };
}

export function fetchJdParcelDetails(session: PlatformSession, order: string, waybill: string,
  eligible: () => boolean, signal?: AbortSignal, needsTitle = true, needsEstimate = true): Promise<PlatformParcel | undefined> {
  if (!/^\d{8,32}$/.test(order) || (!needsEstimate && !needsTitle)) return Promise.resolve(undefined);
  return withProviderPage("jingdong", session, async (web, deadline, reportStage) => {
    if (!eligible()) return undefined;
    const card = async () => {
      const listRes = asPlainObject(await pageResult("jingdong", session, web, JD_ORDER_LIST_URL, READ_JD_ORDERS,
        deadline, reportStage, undefined, signal).catch((error) => {
        if (error instanceof PlatformWireError && error.reason !== "unavailable") throw error;
        if (!(error instanceof OperationTimeoutError) && !(error instanceof PlatformWireError)) throw error;
        return null;
      }));
      return objectList(listRes.orders).find(item => cleanScalarText(item.orderId) === order);
    };
    if (!waybill) {
      const matched = await card();
      if (!eligible()) return;
      const fromList = matched && jdOrderFields(order, matched);
      const title = needsTitle && !fromList?.title;
      const forecast = needsEstimate && !fromList?.estimate;
      if ((!title && !forecast) || Date.now() >= deadline) return fromList;
      const row = await readJdParcelPage(session, web, jdParcelURL(order), order, deadline,
        { title, forecast, orderOnly: true }, signal).catch(error => {
          if (fromList && (error instanceof OperationTimeoutError ||
              error instanceof PlatformWireError && error.reason === "unavailable")) return {};
          throw error;
        });
      const detail = jdOrderFields(order, row);
      if (!detail) return fromList;
      return { ...detail, title: fromList?.title || detail.title, estimate: fromList?.estimate || detail.estimate };
    }
    const row = await readJdParcelPage(session, web, jdParcelURL(order), order, deadline,
      { forecast: needsEstimate, title: needsTitle }, signal);
    if (normalizeWaybill(cleanScalarText(row.waybill)) !== waybill) return undefined;
    let title = needsTitle ? productTitle(row.title) : "";
    let estimate = resolveJdParcelEstimate(row, Date.now());
    if ((needsTitle && !title || needsEstimate && !estimate) && Date.now() < deadline && eligible()) {
      const matched = await card();
      if (matched) {
        if (needsTitle && !title) title = productTitle(matched.title);
        if (!estimate) estimate = normalizeParcelDeliveryEstimate(matched.forecast, Date.now());
      }
    }
    return { source: "jingdong", waybill, title, estimate };
  }, signal);
}

async function saveJdCookies(web: WebViewController, generation: string, deadline: number, background?: PlatformBackgroundRun): Promise<void> {
  const current = currentPlatformSession("jingdong", generation);
  if (current?.credentials.kind !== "web") throw new PlatformWireError("changed");
  const cookies = await verifiedJdCookies(web, current, deadline, background?.signal);
  if (background && !background.isCurrent()) throw new PlatformWireError("changed");
  replacePlatformCookies("jingdong", generation, current.credentials.cookies, cookies);
}

async function withProviderPage<T>(
  platform: WebPlatform, session: PlatformSession,
  read: (controller: WebViewController, deadline: number, reportStage: ReportStage) => Promise<T>,
  signal?: AbortSignal,
  viewport: ProjectionViewportHost = { mount: acquireProjectionViewport, unmount: releaseProjectionViewport },
  background?: PlatformBackgroundRun,
): Promise<T> {
  const deadline = Math.min(Date.now() + 30_000, background?.deadlineAtMs ?? Infinity);
  let stage: JdSyncStage = "jd_sync_queue";
  let pageDetails: JdPageDetails | undefined;
  try {
    return await runParcelWebRead(async () => {
      assertCurrent(platform, session, signal, background);
      if (session.credentials.kind !== "web") throw new PlatformWireError("changed");
      stage = "jd_sync_session";
      // An extension owns and disposes its offscreen browser. It must never take over the app's login view.
      const retained = platform === "jingdong" && !background;
      const web = retained ? await jdSyncView(session, deadline, signal)
        : await openProviderController(platform, session.credentials.cookies, background ? "background" : "default", deadline, signal);
      try {
        if (background) {
          if (platform === "jingdong") await verifiedJdCookies(web, session, deadline, signal);
          assertCurrent(platform, session, signal, background);
        } else {
          stage = "jd_sync_viewport";
          if (!await waitForRefresh(viewport.mount(web), deadline, signal)) throw new PlatformWireError("unavailable");
        }
        const capture = read(web, deadline, (next, page) => {
          stage = next;
          pageDetails = page;
        });
        if (!retained) return await capture;
        return await capture.finally(async () => {
          // A failed order read can still renew cookies in the native browser.
          // Commit them before the isolated controller is lost at script exit.
          const saveDeadline = Math.min(deadline, Date.now() + 1_000);
          if (!projectionSceneActive() || Date.now() >= saveDeadline) return;
          try {
            await saveJdCookies(web, session.generation, saveDeadline);
          } catch (error) {
            if (error instanceof PlatformWireError && error.reason === "changed") return;
            writeDiagnostic("platform.jingdong.session.save_failed", {
              stage: "jd_sync_session",
              result: error instanceof OperationTimeoutError ? "timeout" : "unavailable",
            }, "warning");
          }
        });
      } finally {
        if (!background) viewport.unmount();
        if (!retained) web.dispose();
      }
    }, deadline, signal, signal && !background ? "interactive" : "background");
  } catch (error) {
    if (platform === "jingdong" && !signal?.aborted) {
      writeDiagnostic("platform.jingdong.sync.failed", {
        stage,
        ...pageDetails,
        ...(error instanceof OperationTimeoutError ? error.waitDetails : undefined),
        result: error instanceof OperationTimeoutError ? "timeout"
          : error instanceof PlatformWireError ? error.reason : "failed",
      }, "warning");
    }
    throw error;
  }
}

async function pageResult(platform: WebPlatform, session: PlatformSession, web: WebViewController,
  url: string, script: string, deadline: number, reportStage?: ReportStage,
  keepPartial?: (value: unknown) => boolean, signal?: AbortSignal,
  settlePartial?: (value: unknown) => boolean, onPddControl?: (label: string) => void,
  background?: PlatformBackgroundRun): Promise<unknown> {
  assertCurrent(platform, session, signal, background);
  const pddOrders = platform === "pinduoduo" && url === PDD_ORDERS;
  const pageDeadline = pddOrders ? deadline : Math.min(deadline, Date.now() + 12_000);
  let nativeLoad: NonNullable<DiagnosticDetails["jdNativeLoad"]> = "pending";
  const loadRejected = () => nativeLoad === "returned_false" || nativeLoad === "rejected";
  let committedDocument = false;
  if (platform === "jingdong") {
    // The same browser can still display the previous order page until navigation commits.
    await waitForRefresh(web.evaluateJavaScript("window.__pipiDeliveriesPreviousJDPage = true; return true;"),
      Math.min(pageDeadline, Date.now() + 1_000), signal).catch(() => undefined);
    assertCurrent(platform, session, signal, background);
    script = "if (window.__pipiDeliveriesPreviousJDPage === true) return {state:'pending',stage:'jd_sync_document'};\n" + script;
    reportStage?.("jd_sync_document");
  }
  if (platform === "jingdong" || pddOrders) {
    // A provider can commit the order page while the original native navigation is cancelled.
    void (async () => {
      try {
        nativeLoad = await web.loadURL(url) ? "returned_true" : "returned_false";
      } catch {
        nativeLoad = "rejected";
      }
    })();
  } else if (!await waitForRefresh(web.loadURL(url), pageDeadline, signal)) {
    throw new PlatformWireError("unavailable");
  }
  let partial: unknown;
  let lastPddProgress: Record<string, unknown> | undefined;
  const pddFailure = () => lastPddProgress ? pddOrderResponseError(lastPddProgress)
    : new PddOrderReadError(loadRejected() ? "pdd_order_navigation" : "pdd_capture_unavailable");
  while (Date.now() < pageDeadline) {
    assertCurrent(platform, session, signal, background);
    let value: unknown;
    try {
      value = await waitForRefresh(web.evaluateJavaScript<unknown>(script), pageDeadline, signal);
    } catch (error) {
      assertCurrent(platform, session, signal, background);
      if (platform === "jingdong") {
        reportStage?.(loadRejected() && !committedDocument ? "jd_sync_load_failed" : "jd_sync_script", { jdNativeLoad: nativeLoad });
      }
      if (error instanceof OperationTimeoutError) {
        if (partial !== undefined) return partial;
        if (pddOrders && (lastPddProgress || loadRejected())) throw pddFailure();
        throw error;
      }
      value = null;
    }
    if (value != null) {
      assertCurrent(platform, session, signal, background);
      const page = asPlainObject(value);
      if (pddOrders && onPddControl && typeof page.selectedControl === "string" && PDD_ORDER_CONTROLS.includes(page.selectedControl)) {
        onPddControl(page.selectedControl);
      }
      const { state, stage, scheme, hostname } = page;
      if (state === "expired") {
        if (platform === "jingdong") reportStage?.("jd_sync_session", { jdNativeLoad: nativeLoad, jdPage: jdDiagnosticPage(scheme, hostname) });
        await expirePlatformLogin(platform, session.generation);
        throw new PlatformWireError("expired");
      }
      if (state === "unavailable" && pddOrders) throw pddOrderResponseError(page);
      if (state === "verification" || state === "unavailable") throw new PlatformWireError(state);
      if (pddOrders && state === "pending") {
        lastPddProgress = page;
        if (page.waitingForReceipt === true) partial = undefined;
      }
      if (state !== "pending") {
        if (settlePartial?.(value)) {
          partial = value;
        } else {
          return value;
        }
      } else if (keepPartial?.(value)) {
        partial = value;
      }
      if (stage === "jd_sync_document") {
        reportStage?.(loadRejected() ? "jd_sync_load_failed" : stage, { jdNativeLoad: nativeLoad });
      } else if (stage === "jd_sync_viewport" || stage === "jd_sync_orders" || stage === "jd_sync_order_navigation" ||
        stage === "jd_sync_order_entry" || stage === "jd_sync_order_cards" || stage === "jd_sync_unexpected_page") {
        committedDocument = true;
        reportStage?.(stage, {
          jdNativeLoad: nativeLoad,
          ...(stage === "jd_sync_unexpected_page" ? { jdPage: jdDiagnosticPage(scheme, hostname) } : undefined),
        });
      }
    }
    const pollMs = platform === "pinduoduo" && !pddOrders ? Math.min(250, pageDeadline - Date.now()) : 250;
    if (pollMs > 0) await pauseWhileActive(pollMs, signal);
  }
  if (partial !== undefined) {
    assertCurrent(platform, session, signal, background);
    return partial;
  }
  if (platform === "jingdong") {
    if (loadRejected() && !committedDocument) reportStage?.("jd_sync_load_failed", { jdNativeLoad: nativeLoad });
    throw new OperationTimeoutError();
  }
  if (pddOrders) throw pddFailure();
  throw new PlatformWireError("unavailable");
}

export async function fetchJdParcels(
  session: PlatformSession,
  shipments: readonly Shipment[],
  saveOrderFields: (fields: PlatformParcel[]) => void,
  options?: {
    allShipments?: readonly Shipment[];
    estimateShipments?: readonly Shipment[];
    requested?: ReadonlyMap<Shipment, { title: boolean; estimate: boolean; pickup: boolean }>;
    estimateRound?: PlatformEstimateRound;
    bypassEstimateCooldown?: boolean;
    background?: PlatformBackgroundRun;
  },
) {
  const background = options?.background;
  const jdOrders = new Map<string, Shipment>();
  const splitOrders = new Set<string>();
  const orderOnlyRows = new Set<Shipment>();
  const allRows = options?.allShipments ?? shipments;
  for (const shipment of shipments) {
    const id = jdOrderFor(shipment, attachedProjectedOrders(allRows, shipment), session.generation);
    if (!id) continue;
    if (unprojectedAccountOrder(shipment)) {
      // Existing carrier rows can use the waybill itself as the source ID. In that case
      // normalizedProjectedWaybill is empty even though the order has a real waybill.
      const bill = displayWaybill(shipment);
      if (jdShoppingOrder(shipment) === id) orderOnlyRows.add(shipment);
      else if (!bill || bill === id || bill !== normalizeWaybill(shipment.identity.sourceId) ||
          shipment.identity.orderId !== id) continue;
    }
    if (jdOrders.has(id)) splitOrders.add(id);
    jdOrders.set(id, shipment);
  }
  const requested = options?.requested;
  const needsProduct = (row: Shipment) => requested ? requested.get(row)?.title === true : !hasLocalParcelTitle(row);
  const waiting = new Set(shipments.filter((shipment) => requested
    ? requested.get(shipment)?.pickup : shipmentPresentationStatus(shipment).semantic === "WAITING_PICKUP")
    .map((shipment) => normalizeWaybill(displayWaybill(shipment))).filter(Boolean));
  const estimateTargets = options?.estimateShipments ?? [];
  return withProviderPage("jingdong", session, async (web, deadline, reportStage) => {
    const now = Date.now();
    const missingEstimate = new Set(
      estimateTargets
        .filter((shipment) => missingJdDeliveryEstimate(shipment, now))
        .map((shipment) => orderOnlyRows.has(shipment) ? jdShoppingOrder(shipment) : normalizeWaybill(displayWaybill(shipment)))
        .filter(Boolean),
    );
    const active = currentPlatformSession("jingdong", session.generation);
    if (!background && active?.credentials.kind === "web" && needsJdNickname(active.label)) {
      // Pipi reads the nickname on the account page. Give it its own brief window
      // so an unavailable profile never sends the order read to a regional host.
      const profileDeadline = Math.min(deadline, now + 3_000);
      const profile = asPlainObject(await pageResult("jingdong", session, web,
        JD_ORDERS_PAGE, READ_JD_PROFILE, profileDeadline).catch((error) => {
        if (error instanceof OperationTimeoutError) return null;
        throw error;
      }));
      const nickname = cleanScalarText(profile.nickname);
      if (nickname && nickname !== jdLoginProof(active.credentials.cookies)?.id) {
        const verified = await verifiedJdCookies(web, active, profileDeadline).catch((error) => {
          if (error instanceof OperationTimeoutError ||
            (error instanceof PlatformWireError && error.reason === "unavailable")) return null;
          throw error;
        });
        if (verified && nickname !== jdLoginProof(verified)?.id) saveJdNickname(active.generation, nickname);
      }
    }
    reportStage("jd_sync_orders");
    const result = asPlainObject(await pageResult("jingdong", session, web, JD_ORDER_LIST_URL, READ_JD_ORDERS, deadline,
      reportStage, undefined, background?.signal, undefined, undefined, background));
    reportStage("jd_sync_session");
    await saveJdCookies(web, session.generation, deadline, background);
    const orders = objectList(result.orders).flatMap((row) => {
      const order = cleanScalarText(row.orderId);
      if (!/^\d{8,32}$/.test(order)) return [];
      const split = splitOrders.has(order);
      return [{ row, order, associated: jdOrders.get(order), title: split ? "" : productTitle(row.title),
        listEstimate: split ? "" : normalizeParcelDeliveryEstimate(row.forecast, now) }];
    });
    const discoveryState = readJdDiscoveryState(session.generation);
    let discoveryStateDirty = false;
    const isConfirmedMismatchedOrder = (orderId: string, expectedWaybill: string) => {
      const entry = expectedWaybill ? discoveryState.checkedOrders[orderId] : undefined;
      if (!entry?.waybill || entry.waybill === expectedWaybill || !(entry.atMs > 0)) return false;
      const elapsed = Date.now() - entry.atMs;
      return elapsed >= 0 && elapsed < JD_MISMATCHED_ORDER_EXPIRY_MS;
    };
    const discoveryLimit = options?.bypassEstimateCooldown ? JD_MANUAL_DISCOVERY_LIMIT : JD_ESTIMATE_READS_PER_ROUND_CAP;
    const associatedRows = new Set(jdOrders.values());
    const discoveryTargets = new Map<string, Shipment>();
    const ambiguous = new Set<string>();
    for (const shipment of shipments) {
      const need = requested?.get(shipment);
      if (requested && (!need || !(need.title || need.estimate || need.pickup))) continue;
      if (associatedRows.has(shipment) || !mayDiscoverJdOrder(shipment, now)) continue;
      const waybill = normalizeWaybill(displayWaybill(shipment));
      if (!waybill) continue;
      if (discoveryTargets.has(waybill)) ambiguous.add(waybill);
      discoveryTargets.set(waybill, shipment);
    }
    for (const waybill of ambiguous) discoveryTargets.delete(waybill);
    if (!options?.bypassEstimateCooldown) {
      for (const waybill of [...discoveryTargets.keys()]) {
        const atMs = discoveryState.waybillCooldowns[waybill];
        if (typeof atMs === "number" && now - atMs < JD_WAYBILL_DISCOVERY_COOLDOWN_MS) {
          discoveryTargets.delete(waybill);
        }
      }
    }
    const initialDiscoveryWaybills = [...discoveryTargets.keys()];
    // A carrier row can have a verified JD order without being an account-order row.
    // Only a unique association lets us target it by waybill before opening the detail page.
    const orderFields = orders.flatMap(({ order, associated, title, listEstimate }) => {
      if (!associated || splitOrders.has(order)) return [];
      const waybill = orderOnlyRows.has(associated) ? "" : normalizeWaybill(displayWaybill(associated));
      if (isConfirmedMismatchedOrder(order, waybill)) return [];
      return [{ source: "jingdong", waybill: associated.identity.accountOrder ? "" : waybill,
        orderIds: [order], title, estimate: deliveryEstimateApplies(associated) ? listEstimate : "" } as const];
    });
    if (orderFields.length) {
      // As in Pipi, a slower logistics page must not hold up verified order-card fields.
      reportStage("jd_sync_save");
      saveOrderFields(orderFields);
      for (const field of orderFields) {
        const order = field.orderIds[0];
        const associated = jdOrders.get(order);
        if (associated && field.estimate) {
          missingEstimate.delete(orderOnlyRows.has(associated) ? order : normalizeWaybill(displayWaybill(associated)));
          options?.estimateRound?.observe(associated, true);
        }
      }
    }
    const listed = new Set(orders.map(({ order }) => order));
    const unlisted = [...jdOrders].filter(([order, shipment]) => {
      if (listed.has(order)) return false;
      if (orderOnlyRows.has(shipment)) return needsProduct(shipment) || missingEstimate.has(order);
      const waybill = normalizeWaybill(displayWaybill(shipment));
      return waybill &&
        !isConfirmedMismatchedOrder(order, waybill) &&
        (waiting.has(waybill) || missingEstimate.has(waybill) || needsProduct(shipment));
    });
    const detailOrders = [...unlisted.map(([order, associated]) => ({
      row: {} as Record<string, unknown>, order, associated, title: "",
    })), ...orders];
    const pendingDetailOrders = new Set<string>();
    const completedDetailOrders = new Set<string>();
    const demands = detailOrders.map(({ row, order, associated, title }) => {
      const activeState = row.awaitingDelivery === true || /待收货|待取件|等待收货|配送中|派送中|运输中/.test(cleanScalarText(row.state));
      const orderOnly = !!associated && orderOnlyRows.has(associated);
      const associatedWaybill = associated && !orderOnly ? normalizeWaybill(displayWaybill(associated)) : "";
      const confirmedMismatch = isConfirmedMismatchedOrder(order, associatedWaybill);
      const needsTitle = Boolean(associated && !title && !confirmedMismatch && needsProduct(associated));
      const needsWaitingCode = !orderOnly && (associatedWaybill
        ? waiting.has(associatedWaybill) && !confirmedMismatch : !requested && activeState && waiting.size > 0);
      const wantsEstimate = associated
        ? missingEstimate.has(orderOnly ? order : associatedWaybill) && !confirmedMismatch
        : !requested && activeState && missingEstimate.size > 0;
      if (associated && (needsTitle || needsWaitingCode || wantsEstimate)) {
        pendingDetailOrders.add(order);
      }
      return { row, order, associated, title, associatedWaybill, orderOnly, needsTitle, needsWaitingCode, wantsEstimate,
        priority: activeState, lastRead: lastJdOrderRead(discoveryState.checkedOrders[order]) };
    });
    // Apply the page budget after ordering. A repeated empty response must not displace an unread order.
    demands.sort((first, second) => Number(second.needsWaitingCode) - Number(first.needsWaitingCode)
      || first.lastRead - second.lastRead || Number(second.priority) - Number(first.priority));
    const parcels: PlatformParcel[] = [];
    let unlistedReads = 0;
    let estimateDetailReads = 0;
    let discoveryReads = 0;
    let discoveryInterrupted = false;
    let uninspectedDiscoveryRemains = false;
    let discoveryReadFailed = false;
    for (const { row, order, associated, title, associatedWaybill, orderOnly, needsTitle, needsWaitingCode, wantsEstimate } of demands) {
      if (Date.now() >= deadline) {
        discoveryInterrupted = true;
        break;
      }
      const needsEstimate = wantsEstimate && estimateDetailReads < JD_ESTIMATE_READS_PER_ROUND_CAP;
      const checkedOrder = discoveryState.checkedOrders[order];
      const knownOtherWaybill = Boolean(!associated && checkedOrder?.waybill && !discoveryTargets.has(checkedOrder.waybill));
      const persistedEmptyCooldown = !options?.bypassEstimateCooldown && emptyJdDiscoveryCoolingDown(checkedOrder, Date.now());
      const canAttemptDiscovery = !associated && discoveryTargets.size > 0 && !knownOtherWaybill;
      if (canAttemptDiscovery && (persistedEmptyCooldown || discoveryReads >= discoveryLimit)) {
        if (!needsTitle && !needsWaitingCode && !needsEstimate) {
          uninspectedDiscoveryRemains = true;
          continue;
        }
      }
      const discover = canAttemptDiscovery && discoveryReads < discoveryLimit && !persistedEmptyCooldown;
      if (!needsTitle && !needsWaitingCode && !needsEstimate && !discover) continue;
      if (orderOnly && estimateDetailReads >= discoveryLimit) continue;
      if (!listed.has(order)) {
        if (unlistedReads >= discoveryLimit) continue;
        unlistedReads++;
      }
      if (discover) discoveryReads++;
      const estimateOnly = needsEstimate && !needsTitle && !needsWaitingCode;
      if (orderOnly) {
        // Keep fairness separate from verified mappings and delivery-window availability.
        discoveryState.checkedOrders[order] = { ...(checkedOrder ?? { waybill: "", atMs: 0 }), fieldsAtMs: Date.now() };
        discoveryStateDirty = true;
      }
      if (estimateOnly || orderOnly) {
        estimateDetailReads += 1;
      }
      const url = needsTitle ? jdParcelURL(order) : jdParcelURL(order, row.skuId, row.shopId);
      reportStage("jd_sync_detail");
      let readFailed = false;
      const match = await readJdParcelPage(
        session,
        web,
        url,
        order,
        deadline,
        {
          forecast: Boolean(wantsEstimate || discover && [...discoveryTargets.values()].some((target) => deliveryEstimateApplies(target))),
          title: needsTitle || discover && !title,
          orderOnly: orderOnly,
        },
        background?.signal, background,
      ).catch((error) => {
        if (error instanceof PlatformWireError && error.reason !== "unavailable") throw error;
        readFailed = true;
        return {} as Record<string, unknown>;
      });
      if (readFailed) {
        if (discover) discoveryReadFailed = true;
        continue;
      }
      if (orderOnly) {
        const field = jdOrderFields(order, match);
        if (field) saveOrderFields([{ ...field, title: needsTitle ? field.title : undefined }]);
        if (associated && match.orderId === order) {
          if (needsEstimate || field?.estimate) options?.estimateRound?.observe(associated, !!field?.estimate);
          if (field || !needsTitle) completedDetailOrders.add(order);
        }
        continue;
      }
      const waybill = normalizeWaybill(cleanScalarText(match.waybill));
      discoveryState.checkedOrders[order] = { waybill, atMs: Date.now() };
      discoveryStateDirty = true;
      if (associatedWaybill && waybill && waybill !== associatedWaybill) {
        completedDetailOrders.add(order);
        continue;
      }
      if (!waybill || (associatedWaybill && waybill !== associatedWaybill)) continue;
      completedDetailOrders.add(order);
      const discovered = discover ? discoveryTargets.get(waybill) : undefined;
      const parcelTitle = discovered && needsProduct(discovered) ? title || productTitle(match.title) :
        needsTitle && associatedWaybill === waybill ? productTitle(match.title) : "";
      const target = associated ?? discovered;
      const parcelEstimate = target && deliveryEstimateApplies(target)
        ? (!splitOrders.has(order) && normalizeParcelDeliveryEstimate(row.forecast, now)) || resolveJdParcelEstimate(match, Date.now()) : "";
      if (target && (needsEstimate || parcelEstimate || discovered && requested?.get(discovered)?.estimate)) {
        options?.estimateRound?.observe(target, !!parcelEstimate);
      }
      const code = waiting.has(waybill) ? platformPickupCode(match.code, waybill) : "";
      if (parcelTitle || parcelEstimate || code || discovered) {
        parcels.push({
          source: "jingdong",
          waybill,
          title: parcelTitle,
          code,
          ...(parcelEstimate ? { estimate: parcelEstimate } : {}),
          ...(discovered ? { jdOrder: { id: order, generation: session.generation } } : {}),
        });
        if (discovered) {
          discoveryTargets.delete(waybill);
          discoveryState.waybillCooldowns[waybill] = Date.now();
          discoveryStateDirty = true;
        }
        if (code) waiting.delete(waybill);
        if (parcelEstimate) missingEstimate.delete(waybill);
      }
    }
    if (initialDiscoveryWaybills.length && !discoveryInterrupted && !uninspectedDiscoveryRemains && !discoveryReadFailed) {
      const settledAt = Date.now();
      for (const wb of initialDiscoveryWaybills) {
        discoveryState.waybillCooldowns[wb] = settledAt;
        discoveryStateDirty = true;
      }
    }
    if (background) assertCurrent("jingdong", session, background.signal, background);
    if (discoveryStateDirty) writeJdDiscoveryState(discoveryState);
    const uncompletedShipments = new Set<Shipment>();
    for (const order of pendingDetailOrders) {
      if (!completedDetailOrders.has(order)) {
        const associated = jdOrders.get(order);
        if (associated) uncompletedShipments.add(associated);
      }
    }
    return { parcels, uncompletedShipments };
  }, background?.signal, undefined, background);
}

async function addPddCapture(web: WebViewController, source: string, deadline: number, signal?: AbortSignal) {
  const supported = web as WebViewController & {
    addUserScript?: (options: { source: string; injectionTime: "documentStart"; forMainFrameOnly: boolean }) => Promise<string>;
  };
  if (!supported.addUserScript) throw new PlatformWireError("unavailable");
  await waitForRefresh(supported.addUserScript({ source, injectionTime: "documentStart", forMainFrameOnly: true }), deadline, signal);
}

export async function presentPddParcelH5(appURL: string, session: PlatformSession,
  isCurrent: () => boolean, signal: AbortSignal): Promise<boolean> {
  const route = new URL(appURL);
  const waybill = route.searchParams.get("tracking_number") ?? "";
  const shippingId = route.searchParams.get("shipping_id") ?? "";
  const path = pddParcelDetailPath(shippingId, waybill);
  if (!path || session.credentials.kind !== "web" || !isCurrent()) throw new PlatformWireError("changed");
  const deadline = Date.now() + 10_000;
  const origin = "https://mobile.yangkeduo.com";
  const web = await openProviderController("pinduoduo", session.credentials.cookies, "default", deadline, signal);
  const stopObserving = observeOfficialPage(web, "pinduoduo");
  try {
    const allowsRequest = web.shouldAllowRequest;
    web.shouldAllowRequest = async (request) => !signal.aborted &&
      !!currentPlatformSession("pinduoduo", session.generation) && !!await allowsRequest?.(request);
    // Match the recommendations and expansion controls in Pipi's PddAccountActivity.
    await addPddCapture(web, `(() => {
      if (window !== window.top || location.origin !== '${origin}' ||
          location.pathname !== '/psnl_goods_help.html' ||
          new URLSearchParams(location.search).get('_t_module_name') !== 'assistant_waybill') return;
      const install = () => {
        const style = document.createElement('style');
        style.textContent = '.assistant-waybill .subject-comp-wrap, ' +
          '.assistant-waybill .express-show:has(> .icon-unfold) { display: none !important; }';
        document.head.appendChild(style);
        const expand = () => {
          const buttons = Array.from(document.querySelectorAll(
            '.express-traces-container .express-show > .label-show.icon-folded')).filter(element =>
              (element.innerText || '').trim() === '展开' && element.getClientRects().length &&
              getComputedStyle(element).visibility === 'visible' && !element.closest('a[href]'));
          if (buttons.length !== 1) return;
          observer.disconnect();
          buttons[0].click();
        };
        const observer = new MutationObserver(expand);
        observer.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => observer.disconnect(), 10000);
        expand();
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
      else install();
    })()`, deadline, signal);
    const loaded = await waitForRefresh(web.loadURL(origin + path), deadline, signal);
    if (!isCurrent()) throw new PlatformWireError("changed");
    assertCurrent("pinduoduo", session, signal);
    const shown = new URL(web.url ?? "about:blank");
    if (shown.origin === origin && shown.pathname === "/login.html") {
      await expirePlatformLogin("pinduoduo", session.generation);
      return false;
    }
    if (!loaded || shown.origin !== origin || shown.pathname !== route.pathname ||
        shown.searchParams.get("_t_module_name") !== "assistant_waybill" ||
        shown.searchParams.get("tracking_number") !== waybill || shown.searchParams.get("shipping_id") !== shippingId) {
      throw new PlatformWireError("unavailable");
    }
    await web.present({ fullscreen: true, navigationTitle: "物流详情" });
    return true;
  } finally {
    stopObserving();
    web.dispose();
  }
}

// Shared with PddH5Client via tools/sync_pdd_capture.py.
const pddCaptureRules = String.raw`
  const doc = new URL(location.href);
  const trusted = (!window.top || window === window.top) && !doc.username && !doc.password &&
    doc.origin === 'https://mobile.yangkeduo.com' && doc.pathname === '/psnl_goods_help.html';
  const single = (key, value) => doc.searchParams.getAll(key).length === 1 && doc.searchParams.get(key) === value;
  const byOrder = trusted && !!order && single('_t_module_name', 'goods_express') && single('order_sn', order);
  const byBill = trusted && single('_t_module_name', 'assistant_waybill') &&
    single('tracking_number', waybill) && single('shipping_id', shippingId);
  function orderPhones() {
    if (window !== window.top || doc.origin !== 'https://mobile.yangkeduo.com' || doc.username || doc.password ||
        doc.pathname !== '/order.html' || !/^[0-9]{6}-[0-9]{8,24}$/.test(order) || !single('order_sn', order) ||
        !/^[A-Z0-9]{6,64}$/.test(waybill) || /安全验证|滑动验证/.test(document.body?.innerText || '')) return {};
    const initial = window.__NEXT_DATA__?.props?.pageProps?.initialState;
    const data = window.rawData?.data ?? initial?.data ?? initial;
    const ids = [data?.orderSn, data?.order_sn].filter(x => x != null);
    const bills = [data?.trackingNumber, data?.tracking_number, data?.expressInfo?.trackingNumber,
      data?.express_info?.tracking_number].filter(x => x != null);
    if (!ids.length || ids.some(x => x !== order) || !bills.length ||
        bills.some(x => typeof x !== 'string' || x.trim().toUpperCase() !== waybill)) return {};
    const address = data.addressModule ?? data.address_module;
    const value = address?.privacyNumberCellBar?.typeValue;
    let extension = '', relay = '';
    if (typeof value === 'string' && value.length <= 8192) {
      try {
        const dialog = JSON.parse(value);
        if (dialog.title === '隐私号码保护中' && typeof dialog.text === 'string') {
          const matches = [...dialog.text.matchAll(/隐私号码\s*(1[0-9]{10})\s*[-－]\s*([0-9]{4})(?![0-9])/g)];
          if (matches.length === 1) [relay, extension] = matches[0].slice(1);
        }
      } catch (_) { /* A missing protection dialog does not invalidate the delivery address. */ }
    }
    const tails = new Set();
    for (const source of [address, data]) {
      for (const phone of [source?.mobile, source?.maskedMobile, source?.masked_mobile]) {
        if (typeof phone !== 'string' && typeof phone !== 'number') continue;
        const digits = String(phone).replace(/[\s-]/g, '').replace(/^\+?86(?=1)/, '');
        if (/^1\d{2}[\d*]{4}\d{4}$/.test(digits) && digits !== relay) tails.add(digits.slice(-4));
      }
    }
    return { extension, recipientTail: tails.size === 1 ? [...tails][0] : '', matched: true,
      addressPresent: !!(address || data.shippingAddress || data.shipping_address) };
  }
  function firstShipping() {
    return (byOrder ? window.rawData?.store : window.rawData?.stores?.store)?.traceData?.shipping;
  }
  function matches(shipping) {
    const bill = shipping?.tracking_number ?? shipping?.trackingNumber;
    const carrier = shipping?.shipping_id ?? shipping?.shippingId;
    const sn = shipping?.order_sn ?? shipping?.orderSn;
    return String(bill || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === waybill &&
      (carrier == null || String(carrier) === shippingId) && (!order || !sn || sn === order);
  }
  function waybillTraces(shipping) {
    if (!byBill || !matches(shipping) || String(shipping.shipping_id ?? shipping.shippingId) !== shippingId ||
        !Array.isArray(shipping.traces) || shipping.traces.length > 100) return [];
    const field = v => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
    return shipping.traces.flatMap(row => {
      const time = field(row?.time), info = field(row?.info);
      return time && info && time.length <= 64 && info.length <= 2000 ? [{ time, info }] : [];
    });
  }
  function matchesRequest(rawUrl) {
    try {
      const request = new URL(rawUrl, location.href);
      if (request.origin !== doc.origin || request.username || request.password) return false;
      if (byOrder) return request.pathname === '/proxy/api/order/' + order + '/shipping';
      return byBill && request.pathname === '/proxy/api/api/express/shipping/track' &&
        request.searchParams.getAll('shipping_id').length === 1 && request.searchParams.get('shipping_id') === shippingId &&
        request.searchParams.getAll('tracking_number').length === 1 &&
        (request.searchParams.get('tracking_number') || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === waybill;
    } catch (_) { return false; }
  }
`;

export function fetchPddOrderPhones(session: PlatformSession, order: string, waybill: string,
  eligible: () => boolean, signal?: AbortSignal, background?: PlatformBackgroundRun): Promise<PddOrderPhones> {
  if (!/^[0-9]{6}-[0-9]{8,24}$/.test(order) || !/^[A-Z0-9]{6,64}$/.test(waybill) || !eligible()) return Promise.resolve({});
  return withProviderPage("pinduoduo", session, async (web, deadline) => {
    if (!eligible()) return {};
    const result = asPlainObject(await pageResult("pinduoduo", session, web,
      "https://mobile.yangkeduo.com/order.html?order_sn=" + order, String.raw`
      const waybill = ${JSON.stringify(waybill)}, order = ${JSON.stringify(order)}, shippingId = "";
      ${pddCaptureRules}
      if (document.readyState !== 'complete' && !window.rawData?.data) return null;
      return { state: 'complete', ...orderPhones() };
    `, Math.min(deadline, Date.now() + 5000), undefined, undefined, signal, undefined, undefined, background));
    if (!eligible() || signal?.aborted || !result.matched) return {};
    const four = (value: unknown): value is string => typeof value === "string" && /^\d{4}$/.test(value);
    return { ...(four(result.extension) ? { privacyExtension: result.extension } : {}),
      ...(four(result.recipientTail) ? { recipientTail: result.recipientTail } : {}) };
  }, signal, undefined, background);
}

export async function fetchPddParcelDetails(session: PlatformSession, shippingId: string, waybill: string,
  needsTitle: boolean, needsEstimate: boolean, needsImage: boolean,
  eligible: () => boolean, signal?: AbortSignal, needsTraces = false,
  background?: PlatformBackgroundRun, orderId?: string,
  commitPartial?: (fields: PlatformParcel) => void): Promise<PlatformParcel | undefined> {
  const detailPath = pddParcelDetailPath(shippingId, waybill);
  if (!detailPath || !eligible() || signal?.aborted) return undefined;
  const direct = await fetchPddParcelDetailsDirect(
    session, shippingId, waybill, needsTitle, needsEstimate, needsImage, needsTraces, signal, orderId);
  if (!eligible() || signal?.aborted) return undefined;
  if (direct) {
    needsTitle &&= !direct.title;
    needsEstimate &&= !direct.estimate;
    needsImage &&= !direct.productImageURL;
    needsTraces &&= !direct.traces?.length;
    if (!needsTitle && !needsEstimate && !needsImage && !needsTraces) return direct;
    commitPartial?.(direct);
    if (!eligible() || signal?.aborted) return undefined;
  }
  // Discovery has no saved row yet. Keep its verified fields until the import can commit them together.
  const pending = commitPartial ? undefined : direct;
  const url = "https://mobile.yangkeduo.com" + detailPath;
  const expectedOrder = orderId && /^[0-9]{6}-[0-9]{8,24}$/.test(orderId) ? orderId : "";
  const order = needsEstimate ? expectedOrder : "";
  const orderURL = "https://mobile.yangkeduo.com/psnl_goods_help.html?_t_module_name=goods_express&order_sn=" + order;
  const route = String.raw`
    const waybill = ${JSON.stringify(waybill)}, shippingId = ${JSON.stringify(shippingId)}, order = ${JSON.stringify(expectedOrder)};
    ${pddCaptureRules}
    if (!byOrder && !byBill) return;
    ${pddForecastScript}
  `;
  const page = await withProviderPage<PlatformParcel | undefined>("pinduoduo", session, async (web, deadline) => {
    if (!eligible()) return undefined;
    if (needsEstimate || needsImage || needsTraces) await addPddCapture(web, `(() => { ${route}` + String.raw`
      function keep(body) {
        if (typeof body !== 'string' || body.length > 2097152) return;
        const shipping = JSON.parse(body).shipping;
        if (!matches(shipping)) return;
        if (byOrder) {
          window.__pipiDeliveriesParcelForecast = forecastValues(shipping);
          return;
        }
        if (String(shipping.shipping_id ?? shipping.shippingId) !== shippingId) return;
        const thumb = shipping.thumb_url ?? shipping.thumbUrl;
        if (${needsImage} && typeof thumb === 'string' && thumb.trim() && thumb.length <= 2048)
          window.__pipiDeliveriesPddProductImage = thumb;
        if (${needsEstimate}) window.__pipiDeliveriesParcelForecast = forecastValues(shipping);
        if (${needsTraces}) {
          const traces = waybillTraces(shipping);
          if (traces.length >= (window.__pipiDeliveriesPddTraces?.length || 0))
            window.__pipiDeliveriesPddTraces = traces;
        }
      }
      const fetchPage = window.fetch;
      window.fetch = function (...args) {
        return fetchPage.apply(this, args).then(response => {
          if (response.ok && matchesRequest(response.url)) {
            try { response.clone().text().then(keep).catch(() => {}); } catch (_) {}
          }
          return response;
        });
      };
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener('load', () => {
          if (this.status < 200 || this.status >= 300 || !matchesRequest(this.responseURL)) return;
          try { keep(this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText); } catch (_) {}
        }, { once: true });
        return send.apply(this, args);
      };
    })();`, deadline, signal);
    if (!eligible()) return undefined;
    const end = Math.min(deadline, Date.now() + 8_000);
    // Only the waybill page has title, image and traces. Reserve the last two seconds for the order estimate.
    const waybillEnd = order ? Math.min(end, Date.now() + (needsTitle || needsImage || needsTraces ? 6_000 : 3_000)) : end;
    const readPage = async (orderPage: boolean) => asPlainObject(await pageResult("pinduoduo", session, web,
      orderPage ? orderURL : url, String.raw`
      if (location.origin === 'https://mobile.yangkeduo.com' && /login\.html|passport/.test(location.pathname)) return { state: 'expired' };
    ` + route + String.raw`
      if (/安全验证|滑动验证/.test(document.body?.innerText || '')) return { state: 'verification' };
      if (byOrder !== ${orderPage}) return;
      const initial = firstShipping();
      const forecasts = !${needsEstimate} ? [] : window.__pipiDeliveriesParcelForecast?.length ? window.__pipiDeliveriesParcelForecast :
        matches(initial) ? forecastValues(initial) : [];
      if (byOrder) return { state: forecasts.length ? 'complete' : 'pending', waybill, shippingId, forecasts };
      const titles = !${needsTitle} ? [] : Array.from(document.querySelectorAll('.assistant-waybill .move-order-goods .goods-name'),
        node => (node.textContent || '').trim()).filter(Boolean);
      const title = titles.length ? titles[titles.length - 1] : '';
      const initialImage = ${needsImage} && matches(initial) &&
        String(initial?.shipping_id ?? initial?.shippingId) === shippingId
        ? (initial?.thumb_url ?? initial?.thumbUrl) : '';
      const image = window.__pipiDeliveriesPddProductImage ||
        (typeof initialImage === 'string' && initialImage.trim() && initialImage.length <= 2048 ? initialImage.trim() : '');
      const embedded = ${needsTraces} ? waybillTraces(initial) : [];
      const captured = window.__pipiDeliveriesPddTraces || [];
      const traces = embedded.length > captured.length ? embedded : captured;
      if (!title && !forecasts.length && !image && !traces?.length && (!order || document.readyState !== 'complete')) return null;
      const pending = (${needsTitle} && !title) || (${needsEstimate} && !forecasts?.length) || (${needsImage} && !image) || (${needsTraces} && !traces?.length);
      return { state: pending ? 'pending' : 'complete', waybill, shippingId, title, forecasts, image, traces };
    `, orderPage ? end : waybillEnd, undefined, (value) => {
      const row = asPlainObject(value);
      return row.waybill === waybill && row.shippingId === shippingId &&
        (Boolean(order) || Boolean(productTitle(row.title) || pddProductImageURL(row.image)) ||
          Array.isArray(row.forecasts) && row.forecasts.length > 0 ||
          Array.isArray(row.traces) && row.traces.length > 0);
    }, signal, undefined, undefined, background));
    const canReadOrder = () => order && !signal?.aborted && eligible() && Date.now() < end;
    let row: Record<string, unknown> = {};
    let primaryTimeout: OperationTimeoutError | PlatformWireError | undefined;
    try {
      row = await readPage(false);
      if (row.waybill !== waybill || row.shippingId !== shippingId) return undefined;
    } catch (error) {
      // A poll that expires between evaluations ends as unavailable, unlike a timed-out navigation.
      if (!(error instanceof OperationTimeoutError || error instanceof PlatformWireError &&
          error.reason === "unavailable" && Date.now() >= waybillEnd) || !canReadOrder()) throw error;
      primaryTimeout = error;
    }
    let estimate = uniqueDeliveryForecast(Array.isArray(row.forecasts) ? row.forecasts : [], Date.now());
    if (!estimate && canReadOrder()) {
      try {
        const other = await readPage(true);
        if (other.waybill === waybill && other.shippingId === shippingId && eligible()) {
          estimate = uniqueDeliveryForecast(Array.isArray(other.forecasts) ? other.forecasts : [], Date.now());
        }
      } catch (error) {
        if (signal?.aborted || !eligible() || !(error instanceof OperationTimeoutError ||
          error instanceof PlatformWireError && error.reason === "unavailable")) throw error;
      }
    }
    if (primaryTimeout && !estimate) throw primaryTimeout;
    return { source: "pinduoduo", waybill, shippingId,
      ...(needsTitle ? { title: productTitle(row.title) } : {}),
      ...(needsEstimate ? { estimate } : {}),
      ...(needsImage ? { productImageURL: pddProductImageURL(row.image) } : {}),
      ...(needsTraces ? { traces: sanitizePddTraces(row.traces) } : {}) };
  }, signal, undefined, background).catch(error => {
    if (!pending || !eligible() || signal?.aborted) throw error;
    return undefined;
  });
  if (!eligible() || signal?.aborted) return undefined;
  return pending ? { ...pending, ...page } : page;
}

export async function fetchPddOrders(session: PlatformSession, inspection?: PddOrderInspection,
  background?: PlatformBackgroundRun): Promise<PlatformParcel[]> {
  return (await fetchPddOrderList(session, background, inspection)).orders;
}

export async function fetchPddOrderList(session: PlatformSession, background?: PlatformBackgroundRun,
  inspection?: PddOrderInspection): Promise<PddOrderRead> {
  const signal = background?.signal ?? inspection?.signal;
  if (!inspection) {
    const direct = await fetchPddOrdersDirect(session, signal,
      () => assertCurrent("pinduoduo", session, signal, background), background?.deadlineAtMs);
    if (direct) return direct;
  }
  return withProviderPage("pinduoduo", session, async (web, deadline) => {
    const account = session.credentials.kind === "web"
      ? cookieValue(cookiesForURL(session.credentials.cookies, PDD_ORDERS), "pdd_user_id") : "";
    await addPddCapture(web, capturePddOrders(account), deadline, signal).catch(error => {
      if (signal?.aborted) throw new PlatformWireError("changed");
      if (error instanceof OperationTimeoutError) throw error;
      throw new PddOrderReadError("pdd_capture_unavailable");
    });
    const response = await pageResult("pinduoduo", session, web, PDD_ORDERS, String.raw`
      if (window !== window.top || location.origin !== 'https://mobile.yangkeduo.com') return null;
      if (/login\.html|passport/.test(location.pathname)) return { state: 'expired' };
      if (/安全验证|滑动验证/.test(document.body?.innerText || '')) return { state: 'verification' };
    ` + (inspection?.onControl ? `
      let selectedControl;
      const result = window.__pipiDeliveriesPddRead?.(label => { selectedControl = label; });
      return result && selectedControl ? { ...result, selectedControl } : result ?? null;
    ` : "return window.__pipiDeliveriesPddRead?.() ?? null;"),
    deadline, undefined, (value) => Array.isArray(asPlainObject(value).orders), signal, undefined, inspection?.onControl, background);
    const capture = asPlainObject(response);
    const matched = pddOrdersFromRows(objectList(Array.isArray(response) ? response : capture.orders));
    if (!matched.length && capture.orderListRead !== true) throw pddOrderResponseError(capture);
    return { orders: matched, partial: false };
  }, signal, inspection?.viewport, background).catch(error => {
    if (signal?.aborted) throw new PlatformWireError("changed");
    if (error instanceof PlatformWireError && error.reason === "unavailable" && !(error instanceof PddOrderReadError)) {
      throw new PddOrderReadError("pdd_capture_unavailable");
    }
    throw error;
  });
}
