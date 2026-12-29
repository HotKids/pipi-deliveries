// Shared with the Android WebView via tools/sync_pdd_capture.py.
export const pddCaptureRules = String.raw`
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
  function pddDetailFields(shipping, container) {
    const valid = row => !row || !(
      [row.tracking_number, row.trackingNumber].some(x => x != null &&
        String(x).toUpperCase().replace(/[^A-Z0-9]/g, '') !== waybill) ||
      [row.shipping_id, row.shippingId].some(x => x != null && String(x) !== shippingId) ||
      order && [row.order_sn, row.orderSn, row.order_id, row.orderId].some(x => x != null && x !== order));
    if (!matches(shipping) || !valid(shipping) || !valid(container)) return;
    const pick = (a, b) => shipping[a] ?? shipping[b] ?? container?.[a] ?? container?.[b];
    const code = pick('signCodeInfo', 'sign_code_info'), man = pick('postmanInfo', 'postman_info');
    const sign = valid(code) ? code : undefined, courier = valid(man) ? man : undefined;
    const details = {};
    for (const [key, value] of Object.entries({
      signCode: sign?.signCode ?? sign?.sign_code, signImageUrl: sign?.picUrl ?? sign?.pic_url,
      courierName: courier?.name, courierPhone: courier?.phone,
      packageInfoJumpUrl: pick('packageInfoJumpUrl', 'package_info_jump_url')
    })) {
      if ((typeof value === 'string' || typeof value === 'number') && String(value).length <= 4096 &&
          String(value).trim()) details[key] = String(value).trim();
    }
    return details;
  }
  function waybillTraces(shipping, container) {
    if (byOrder) {
      if (!pddDetailFields(shipping, container)) return [];
    } else if (!byBill || !matches(shipping) || String(shipping.shipping_id ?? shipping.shippingId) !== shippingId) {
      return [];
    }
    if (!Array.isArray(shipping.traces) || shipping.traces.length > 100) return [];
    const field = v => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
    return shipping.traces.flatMap(row => {
      const time = field(row?.time), info = field(row?.info);
      const traceStatusTip = byOrder ? field(row?.traceStatusTip ?? row?.trace_status_tip) : '';
      return time && info && time.length <= 64 && info.length <= 2000
        ? [{ time, info, ...(traceStatusTip ? { traceStatusTip } : {}) }] : [];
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
