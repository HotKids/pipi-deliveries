#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  printf 'Usage: %s PATH_TO_SYNCED_SCRIPTING_TSCONFIG\n' "$0" >&2
  exit 2
fi

project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
temp_root=$(python3 "$project/tools/package-files.py" --temp-root)
mkdir -p "$temp_root"
temp_dir=$(mktemp -d "$temp_root/pipi-deliveries-typecheck.XXXXXX")
trap 'rm -f "$temp_dir/tsconfig.json" "$temp_dir/inputs"; rmdir "$temp_dir"' EXIT HUP INT TERM

python3 - "$project" "$1" "$temp_dir/tsconfig.json" <<'PY'
import json
import sys
from pathlib import Path

project, sdk_config, output = [Path(value).resolve() for value in sys.argv[1:]]
declarations = sdk_config.parent / "dts"
for required in (sdk_config, declarations / "global.d.ts", declarations / "scripting.d.ts"):
    if not required.is_file():
        raise SystemExit(f"Missing Scripting workspace file: {required}")
config = {
    "extends": str(sdk_config),
    "compilerOptions": {"noEmit": True, "strict": True, "allowImportingTsExtensions": True},
    "files": [str(project / "tools/scripting-web-globals.d.ts")],
    "include": [str(declarations / "global.d.ts"), str(project / "**/*.ts"), str(project / "**/*.tsx")],
    "exclude": [str(project / "tests"), str(project / "tools")],
}
output.write_text(json.dumps(config), encoding="utf-8")
PY

if ! "${TSC:-tsc}" --project "$temp_dir/tsconfig.json" --listFiles >"$temp_dir/inputs"; then
  grep 'error TS' "$temp_dir/inputs" >&2 || true
  exit 1
fi
python3 - "$temp_dir/inputs" "$1" <<'PYTHON'
import hashlib
import sys
from pathlib import Path

files = Path(sys.argv[1]).read_text().splitlines()
sdk = Path(sys.argv[2]).resolve().parent / "dts"
declarations = [Path(line).resolve() for line in files if line.endswith((".d.ts", ".d.mts", ".d.cts"))]
if sdk / "global.d.ts" not in declarations or sdk / "scripting.d.ts" not in declarations:
    raise SystemExit("Scripting SDK declarations were not loaded")
digest = hashlib.sha256()
for name, sha in sorted((path.name, hashlib.sha256(path.read_bytes()).digest()) for path in declarations):
    digest.update(name.encode() + bytes(1) + sha)
print(f"ios-typecheck passed ({len(declarations)} declarations, SHA-256 {digest.hexdigest()})")
PYTHON
