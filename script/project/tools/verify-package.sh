#!/bin/sh
set -eu

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
SCRIPT_DIR=$(CDPATH= cd -- "$PROJECT_DIR/.." && pwd)
TEMP_ROOT=$(python3 "$PROJECT_DIR/tools/package-files.py" --temp-root)
ARCHIVE=${1:-"$SCRIPT_DIR/pipi-deliveries.scripting"}
EXPECTED_TRACK=${2:-}
PURPOSE=${3:-source}
WORKER_ARTIFACT=${4:-}
case "$PURPOSE" in
  source|delivery) ;;
  *) printf 'Package purpose must be source or delivery\n' >&2; exit 2 ;;
esac
# 下面两道扫描（禁止材料、网络地址白名单）全靠 rg；缺工具时 `if rg …` 会当成「没匹配到」
# 静默放行，成品包照样打印 verified（2026-09-07 审计）。缺工具必须硬失败。
if ! command -v rg >/dev/null 2>&1; then
  printf 'verify-package.sh requires ripgrep (rg) in PATH\n' >&2
  exit 127
fi

mkdir -p "$TEMP_ROOT"
TEMP_DIR=$(mktemp -d "$TEMP_ROOT/pipi-deliveries-package-check.XXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT HUP INT TERM

case "$EXPECTED_TRACK" in
  ""|beta|formal) ;;
  *)
    printf 'Expected package track must be beta or formal\n' >&2
    exit 2
    ;;
esac

unzip -tq "$ARCHIVE" >/dev/null
unzip -q "$ARCHIVE" -d "$TEMP_DIR"

SOURCE_LIST="$TEMP_DIR/.expected-files"
ARCHIVE_LIST="$TEMP_DIR/.archive-files"
python3 "$PROJECT_DIR/tools/package-files.py" > "$SOURCE_LIST"
LC_ALL=C sort -o "$SOURCE_LIST" "$SOURCE_LIST"

find "$TEMP_DIR" -type f \
  ! -name '.expected-files' \
  ! -name '.archive-files' \
  | sed "s#^$TEMP_DIR/##" \
  | LC_ALL=C sort > "$ARCHIVE_LIST"

if ! cmp -s "$SOURCE_LIST" "$ARCHIVE_LIST"; then
  printf 'Package file list does not match the current source tree\n' >&2
  diff -u "$SOURCE_LIST" "$ARCHIVE_LIST" >&2 || true
  exit 1
fi

while IFS= read -r relative; do
  if [ "$relative" = README.md ]; then
    SOURCE_FILE="$SCRIPT_DIR/README.md"
  else
    SOURCE_FILE="$PROJECT_DIR/$relative"
  fi
  if ! cmp -s "$SOURCE_FILE" "$TEMP_DIR/$relative"; then
    printf 'Packaged file is stale: %s\n' "$relative" >&2
    exit 1
  fi
done < "$SOURCE_LIST"

if [ -e "$TEMP_DIR/services/kuaidi100-h5.ts" ]; then
  echo "The retired K100 direct query must not ship" >&2
  exit 1
fi

for required in \
  script.json \
  README.md \
  index.tsx \
  widget.tsx \
  intent.tsx \
  app_intents.tsx \
  live_activity.tsx \
  notification.tsx \
  assets/parcel-activity/box.png \
  assets/parcel-activity/box-lock-screen.png \
  assets/parcel-activity/box-frames.png \
  assets/parcel-activity/cainiao.png \
  assets/parcel-activity/pinduoduo.png \
  assets/parcel-activity/pipi.png \
  assets/parcel-activity/fengchao.png \
  assets/platform-accounts/cainiao.png \
  assets/platform-accounts/jingdong.png \
  assets/platform-accounts/pinduoduo.png \
  assets/platform-accounts/fengchao.png \
  assets/platform-accounts/samsung.png \
  assets/platform-accounts/taobao.png \
  components/EmptyDeliveryVehicle.tsx \
  components/PickupTabCard.tsx \
  components/SettingsRowIcon.tsx \
  components/ShipmentRow.tsx \
  pages/HomePage.tsx \
  pages/PickupPage.tsx \
  pages/DetailPage.tsx \
  pages/PhoneBindingPage.tsx \
  pages/DiagnosticLogPage.tsx \
  pages/PhoneManagerPage.tsx \
  pages/PlatformAccountPages.tsx \
  pages/SamsungAssistantPage.tsx \
  pages/PrivacyPage.tsx \
  pages/SettingsPage.tsx \
  pages/StationIdentityPage.tsx \
  services/account-api.ts \
  services/account-carrier-normalization.ts \
  services/account-identity.ts \
  services/account-order-projection.ts \
  services/account-parser.ts \
  services/account-sync.ts \
  services/account-sync-policy.ts \
  services/binding-backup.ts \
  services/build-track.ts \
  services/cainiao-h5.ts \
  services/carrier-presentation.ts \
  services/carrier-query.ts \
  services/code128.ts \
  services/credentials.ts \
  services/deadline.ts \
  services/durable-files.ts \
  services/fengchao-account.ts \
  services/fengchao-reminders.ts \
  services/fengchao-rsa.ts \
  services/kuaidi100-carrier-detection.ts \
  services/manual-preview.ts \
  services/manual-query-order.ts \
  services/manual-query-parser.ts \
  services/manual-query.ts \
  services/meal/merchant-brand.generated.ts \
  services/diagnostic-error.ts \
  services/logger.ts \
  services/parcel-cloud-sync.ts \
  services/pdd-cloud-records.ts \
  services/platform-accounts.ts \
  services/platform-parcel-data.ts \
  services/platform-parcel-merge.ts \
  services/platform-parcel-sync.ts \
  services/platform-web-parcels.ts \
  services/platform-wire.ts \
  services/cainiao-goods.ts \
  services/jd-express-enhancement.ts \
  services/pdd-direct-http.ts \
  services/refresh-coordination.ts \
  services/routes.ts \
  services/script-source.ts \
  services/scripting-data.ts \
  services/shipment-policy.ts \
  services/shipment-policy/account-merge.ts \
  services/shipment-policy/alignment.ts \
  services/shipment-policy/automatic.ts \
  services/shipment-policy/cainiao.ts \
  services/shipment-policy/details.ts \
  services/shipment-policy/headline-history.ts \
  services/shipment-policy/manual.ts \
  services/shipment-policy/ownership.ts \
  services/shipment-policy/quality.ts \
  services/shipment-policy/ranking.ts \
  services/shipment-policy/refresh.ts \
  services/shipment-policy/selection.ts \
  services/shipment-policy/status.ts \
  services/shipment-policy/timelines.ts \
  services/storage.ts \
  services/storage/account-state.ts \
  services/storage/accounts.ts \
  services/storage/envelope.ts \
  services/storage/migration.ts \
  services/storage/pickup-merge.ts \
  services/storage/pickup.ts \
  services/storage/platform-parcels.ts \
  services/storage/refresh.ts \
  services/storage/reminders.ts \
  services/storage/retention.ts \
  services/storage/shipment-migration.ts \
  services/storage/shipments.ts \
  services/storage/sidecars.ts \
  services/storage/signing.ts \
  services/storage/transaction.ts \
  services/sync.ts \
  services/sync/account-list-sync.ts \
  services/sync/cainiao-v5-supplement.ts \
  services/sync/detail-refresh.ts \
  services/sync/enrichment-scheduler.ts \
  services/sync/h5-capture.ts \
  services/sync/jd-order-projection.ts \
  services/sync/manual-chain-runner.ts \
  services/sync/route-publications.ts \
  services/sync/shared.ts \
  services/time-presentation.ts \
  widget/SmallWidget.tsx \
  widget/MediumWidget.tsx \
  widget/WidgetLineArt.tsx \
  widget/WidgetSenderTag.tsx \
  widget/layout.ts \
  contracts/express-policy.v1.json \
  contracts/express-policy.generated.ts \
  contracts/fixtures/status-packages.v1.json \
  assets/widget/empty-delivery-vehicle.png \
  assets/widget/empty-small-light.png \
  assets/widget/empty-small-dark.png \
  assets/widget/empty-medium-light.png \
  assets/widget/empty-medium-dark.png \
  assets/couriers/default.png \
  assets/couriers/sf.png \
  assets/couriers/zto.png \
  assets/meal-pickup/aod_static_coffee_common_cold.png \
  assets/meal-pickup/aod_static_coffee_common_cold-watch.png \
  assets/meal-pickup/aod_static_coffee_common_hot.png \
  assets/meal-pickup/aod_static_coffee_common_hot-watch.png \
  assets/meal-pickup/aod_static_coffee_latte.png \
  assets/meal-pickup/aod_static_coffee_latte-watch.png \
  assets/meal-pickup/aod_static_coffee_milk.png \
  assets/meal-pickup/aod_static_coffee_milk-watch.png \
  assets/meal-pickup/aod_static_coffee_xingbake_hot.png \
  assets/meal-pickup/aod_static_coffee_xingbake_hot-watch.png \
  assets/meal-pickup/aod_static_coffee_xingbake_xingbingle.png \
  assets/meal-pickup/aod_static_coffee_xingbake_xingbingle-watch.png \
  assets/meal-pickup/aod_static_takeout_common.png \
  assets/meal-pickup/aod_static_takeout_common-watch.png \
  assets/meal-pickup/aod_static_takeout_kendeji.png \
  assets/meal-pickup/aod_static_takeout_kendeji-watch.png \
  assets/meal-pickup/aod_static_takeout_maidanglao.png \
  assets/meal-pickup/aod_static_takeout_maidanglao-watch.png \
  assets/meal-pickup/aod_static_takeout_tustin.png \
  assets/meal-pickup/aod_static_takeout_tustin-watch.png \
  assets/meal-pickup/aod_static_tea_common_cold.png \
  assets/meal-pickup/aod_static_tea_common_cold-watch.png \
  assets/meal-pickup/aod_static_tea_common_hot.png \
  assets/meal-pickup/aod_static_tea_common_hot-watch.png \
  assets/meal-pickup/aod_static_tea_grap.png \
  assets/meal-pickup/aod_static_tea_grap-watch.png \
  assets/meal-pickup/aod_static_tea_green.png \
  assets/meal-pickup/aod_static_tea_green-watch.png \
  assets/meal-pickup/aod_static_tea_milk.png \
  assets/meal-pickup/aod_static_tea_milk-watch.png \
  assets/meal-pickup/aod_static_tea_oolong.png \
  assets/meal-pickup/aod_static_tea_oolong-watch.png \
  assets/meal-pickup/aod_static_tea_orange.png \
  assets/meal-pickup/aod_static_tea_orange-watch.png \
  assets/meal-pickup/aod_static_tea_peach.png \
  assets/meal-pickup/aod_static_tea_peach-watch.png \
  assets/meal-pickup/aod_static_tea_red.png \
  assets/meal-pickup/aod_static_tea_red-watch.png \
  assets/meal-pickup/aod_static_tea_yellow.png \
  assets/meal-pickup/aod_static_tea_yellow-watch.png
do
  test -f "$TEMP_DIR/$required" || {
    printf 'Missing package file: %s\n' "$required" >&2
    exit 1
  }
done

WATCH_CUP_COUNT=0
for meal_cup in "$TEMP_DIR"/assets/meal-pickup/aod_static_*.png; do
  test -f "$meal_cup" || {
    printf 'Missing meal pickup cup assets in package\n' >&2
    exit 1
  }
  case "$meal_cup" in
    *-frames.png|*-watch.png) continue ;;
  esac
  watch_cup="${meal_cup%.png}-watch.png"
  test -f "$watch_cup" || {
    printf 'Missing watch meal pickup asset in package: %s\n' "${watch_cup#$TEMP_DIR/}" >&2
    exit 1
  }
  WATCH_CUP_COUNT=$((WATCH_CUP_COUNT + 1))
done
WATCH_STICKER_COUNT=0
for meal_sticker in "$TEMP_DIR"/assets/meal-pickup/*.png; do
  case "${meal_sticker##*/}" in
    aod_static_*|brand-*|*-frames.png|*-watch.png) continue ;;
  esac
  watch_sticker="${meal_sticker%.png}-watch.png"
  test -f "$watch_sticker" || {
    printf 'Missing watch meal sticker asset in package: %s\n' "${watch_sticker#$TEMP_DIR/}" >&2
    exit 1
  }
  python3 -c '
import struct, sys
file = sys.argv[1]
with open(file, "rb") as fh:
    buf = fh.read(24)
if len(buf) < 24 or buf[:8] != b"\x89PNG\r\n\x1a\n" or buf[12:16] != b"IHDR":
    sys.stderr.write(f"Invalid PNG IHDR header for watch meal sticker: {file}\n")
    sys.exit(1)
width, height = struct.unpack(">II", buf[16:24])
if (width, height) != (52, 52):
    sys.stderr.write(f"Expected 52x52 watch meal sticker, got {width}x{height}: {file}\n")
    sys.exit(1)
' "$watch_sticker" || exit 1
  WATCH_STICKER_COUNT=$((WATCH_STICKER_COUNT + 1))
done
test "$WATCH_STICKER_COUNT" -ge 34 || {
  printf 'Expected at least 34 watch meal sticker assets in package, found %s\n' "$WATCH_STICKER_COUNT" >&2
  exit 1
}
test "$WATCH_CUP_COUNT" -ge 20 || {
  printf 'Expected at least 20 watch meal pickup cup assets in package, found %s\n' "$WATCH_CUP_COUNT" >&2
  exit 1
}

if find "$TEMP_DIR" -path '*/tests/*' -o -path '*/tools/*' -o -name 'KDBOT_TOKEN_INTEGRATION.md' | grep -q .; then
  printf 'Development-only files were included in the package\n' >&2
  exit 1
fi

VERSION=$(sed -E -n 's/^[[:space:]]*"version": "([0-9]+(\.[0-9]+)*(-beta[0-9]+)?)",$/\1/p' "$TEMP_DIR/script.json")
BUILD_TRACK=$(sed -E -n 's/^export const SCRIPT_BUILD_TRACK = "([a-z]+)" as const;$/\1/p' "$TEMP_DIR/services/build-track.ts")
SOURCE_VERSION=$(sed -E -n 's/^export const SCRIPT_VERSION = "([0-9]+(\.[0-9]+)*(-beta[0-9]+)?)";$/\1/p' "$TEMP_DIR/services/build-track.ts")
GATEWAY_ORIGIN=$(sed -E -n 's/^export const GATEWAY_ORIGIN = "(https:\/\/[^" ]+)";$/\1/p' "$TEMP_DIR/services/build-track.ts")
test -n "$VERSION" \
  && test "$VERSION" = "$SOURCE_VERSION" || {
  printf 'Package and source versions differ\n' >&2
  exit 1
}

case "$BUILD_TRACK" in
  beta)
    case "$VERSION" in
      *-beta[0-9]*) ;;
      *)
        printf 'Beta package version must end with -beta followed by a number\n' >&2
        exit 1
        ;;
    esac
    test "$GATEWAY_ORIGIN" = 'https://beta.pipiassistant.app' || {
      printf 'Beta package must use the beta gateway\n' >&2
      exit 1
    }
    ;;
  formal)
    case "$VERSION" in
      *-beta[0-9]*)
        printf 'Formal package version must not use a beta suffix\n' >&2
        exit 1
        ;;
    esac
    test "$GATEWAY_ORIGIN" = 'https://pipiassistant.app' || {
      printf 'Formal package must use the formal gateway\n' >&2
      exit 1
    }
    ;;
  *)
    printf 'Unknown package build track\n' >&2
    exit 1
    ;;
esac

if [ -n "$EXPECTED_TRACK" ] && [ "$BUILD_TRACK" != "$EXPECTED_TRACK" ]; then
  printf 'Package track is %s, expected %s\n' "$BUILD_TRACK" "$EXPECTED_TRACK" >&2
  exit 1
fi

FORBIDDEN_MATERIAL='sct1\.|SCRIPTING_TEST_TOKEN|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY'
if rg -n -i "$FORBIDDEN_MATERIAL" "$TEMP_DIR" >/dev/null; then
  printf 'Forbidden upstream or credential material found in package\n' >&2
  exit 1
fi

NETWORK_URLS=$(rg -I -o --no-filename "https?://[^[:space:]\"'<>)]+" "$TEMP_DIR" || true)
while IFS= read -r network_url; do
  test -n "$network_url" || continue
  case "$network_url" in
    'https://www.icloud.com/shortcuts/'*)
      if ! printf '%s\n' "$network_url" | rg -q '^https://www\.icloud\.com/shortcuts/[a-f0-9]{32}$' ||
        rg -l -F "$network_url" "$TEMP_DIR" | rg -v '/services/shortcut-capture\.ts$' >/dev/null; then
        printf 'iCloud shortcut URL is reserved for the bundled Pipi recipe\n' >&2
        exit 1
      fi
      ;;
    'https://example.com/v1')
      if rg -l -F "$network_url" "$TEMP_DIR" |
        rg -v '/pages/RecognitionSettingsPage\.tsx$' >/dev/null; then
        printf 'Example Base URL is reserved for the settings placeholder\n' >&2
        exit 1
      fi
      ;;
    'https://main.m.taobao.com/'|'https://main.m.taobao.com/olist/index.html'|'https://pages-g.m.taobao.com/')
      if rg -l -F "$network_url" "$TEMP_DIR" | grep -Fvx "$TEMP_DIR/services/platform-wire.ts" >/dev/null; then
        printf 'Taobao order Referers and verification fallback are reserved for the platform account reader\n' >&2
        exit 1
      fi
      ;;
    'https://api.m.jd.com/api?appid=order&functionId=orderTrackBusiness')
      if rg -l -F "$network_url" "$TEMP_DIR" | grep -Fvx "$TEMP_DIR/services/jd-order-history.ts" >/dev/null; then
        printf 'JD shopping history is reserved for the order reader\n' >&2
        exit 1
      fi
      ;;
    'https://lop-proxy.jd.com'|'https://logistics-mrd.jd.com'|'https://m.jd.com')
      if rg -l -F "$network_url" "$TEMP_DIR" | grep -Fvx "$TEMP_DIR/services/jd-express-enhancement.ts" >/dev/null; then
        printf 'JD Express origins are reserved for the JD Express reader\n' >&2
        exit 1
      fi
      ;;
    'https://mobile.yangkeduo.com/personal.html'|\
    'https://mobile.yangkeduo.com/proxy/api/api/apollo/user/me/simplify'|\
    'https://mobile.pinduoduo.com/'|\
    'https://m.pinduoduo.com/')
      if rg -l -F "$network_url" "$TEMP_DIR" | rg -v '/services/platform-wire\.ts$' >/dev/null; then
        printf 'PDD profile URLs are reserved for the platform account reader\n' >&2
        exit 1
      fi
      ;;
    "$GATEWAY_ORIGIN"|\
    'https://api.openai.com/v1'|\
    'https://generativelanguage.googleapis.com/v1beta'|\
    'http://www.apache.org/licenses/'|\
    'http://www.apache.org/licenses/LICENSE-2.0'|\
    'http://en.wikipedia.org/wiki/Bresenham'|\
    'https://m.kuaidi100.com'|\
    'https://m.kuaidi100.com/query'|\
    'https://m.kuaidi100.com/app/query/?nu='|\
    'https://jtsd.jtexpress.com.cn/pipi#/pages/checkGoods/sendDetail?waybillNo='|\
    'https://h5.m.taobao.com/'|\
    'https://main.m.taobao.com/mytaobao/index.html'|\
    'https://h5api.m.taobao.com'|\
    'https://h5api.m.taobao.com/h5/'|\
    'https://page.cainiao.com/mcn/fulfill_new/index.html?from=tbcn'|\
    'https://page.cainiao.com/cn-app-web/identity-code/index.html'|\
    'https://login.m.taobao.com/login.htm'|\
    'https://pages-fast.m.taobao.com/wow/z/uniapp/1011717/last-mile-fe/end-collect-platform/identity-code'|\
    'https://home.m.jd.com'|\
    'https://home.m.jd.com/myJd/newhome.action'|\
    'https://plogin.m.jd.com/login/login?appid=0&returnurl=https%3A%2F%2Fhome.m.jd.com%2FmyJd%2Fnewhome.action'|\
    'https://my.m.jd.com'|\
    'https://my.m.jd.com/index.html'|\
    'https://my.m.jd.com/index.html?sceneval=2'|\
    'https://trade.m.jd.com'|\
    'https://trade.m.jd.com/order/deal_wuliu_jdm.shtml?from=orderdetail&dealState=7&dealId='|\
    'https://o.m.jd.com'|\
    'https://o.m.jd.com/list'|\
    'https://mobile.yangkeduo.com'|\
    'https://img.pddpic.com'|\
    'https://mobile.yangkeduo.com/login.html'|\
    'https://mobile.yangkeduo.com/orders.html'|\
    'https://mobile.yangkeduo.com/order.html?order_sn='|\
    'https://mobile.yangkeduo.com/psnl_goods_help.html?_t_module_name=assistant_waybill'|\
    'https://mobile.yangkeduo.com/psnl_goods_help.html?_t_module_name=goods_express&order_sn='|\
    'https://api.pinduoduo.com'|\
    'https://m.pinduoduo.net'|\
    'https://m.pinduoduo.net/mdkd/identificationCode'|\
    'https://m.pinduoduo.net/mdkd/package?pr_page_from=scheme'|\
    'https://consumer.fcbox.com'|\
    'https://www.kuaidi100.com/autonumber/autoComNum'|\
    'https://github.com/HotKids'|\
    'https://github.com/HotKids/'*|\
    'https://raw.githubusercontent.com/HotKids/pipi-deliveries/main/script/pipi-deliveries.scripting'|\
    'http://www.w3.org/2000/svg') ;;
    *)
      printf 'Unexpected network URL found in package: %s\n' "$network_url" >&2
      exit 1
      ;;
  esac
done <<EOF
$NETWORK_URLS
EOF

if [ "$PURPOSE" = delivery ]; then
  if [ -n "$WORKER_ARTIFACT" ]; then
    python3 "$PROJECT_DIR/tools/verify-gateway-protocol.py" "$ARCHIVE" --worker-artifact "$WORKER_ARTIFACT"
  else
    python3 "$PROJECT_DIR/tools/verify-gateway-protocol.py" "$ARCHIVE"
  fi
fi

printf 'Package verified: %s (%s, %s)\n' "$ARCHIVE" "$VERSION" "$BUILD_TRACK"
