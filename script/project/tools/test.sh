#!/bin/sh
set -eu
export TZ=Asia/Shanghai

NODE_VERSION=$(node --version)
case "$NODE_VERSION" in
  v24.*) ;;
  *)
    printf 'Node.js 24 is required for Deliveries tests (found %s).\n' "$NODE_VERSION" >&2
    exit 2
    ;;
esac

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

cd "$PROJECT_DIR"
node "$PROJECT_DIR/tools/generate-contract.mjs" --check
# The loader transforms TypeScript itself when the native flag is unavailable.
TRANSFORM_TYPES=""
if node --experimental-transform-types -e "" >/dev/null 2>&1; then
  TRANSFORM_TYPES="--experimental-transform-types"
fi

total=0
failed=0
failures=""
for test_file in tests/*.test.ts; do
  total=$((total + 1))
  node \
    --no-warnings \
    $TRANSFORM_TYPES \
    --experimental-loader "$PROJECT_DIR/tools/ts-loader.mjs" \
    "$test_file" || {
      status=$?
      failed=$((failed + 1))
      failures="$failures
  $test_file (exit $status)"
    }
done

summary="Deliveries test files ($total total, $((total - failed)) passed, $failed failed)"
if [ "$failed" -ne 0 ]; then
  printf '%s\nFailed test files%s\n' "$summary" "$failures" >&2
  exit 1
fi
printf '%s\n' "$summary"
