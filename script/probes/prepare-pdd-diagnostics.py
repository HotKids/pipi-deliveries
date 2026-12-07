import argparse
import json
from pathlib import Path
import runpy
import shutil


def main():
    parser = argparse.ArgumentParser(description="Prepare Pipi PDD Diagnostics in a Scripting workspace.")
    parser.add_argument("scripts_directory", type=Path)
    args = parser.parse_args()
    probe = Path(__file__).resolve().parent / "Pipi PDD Diagnostics"
    project = probe.parent.parent / "project"
    scripts = args.scripts_directory.resolve()
    if any((parent / "script.json").is_file() for parent in (scripts, *scripts.parents)):
        parser.error("Select the scripts directory outside a Scripting project.")
    destination = scripts / probe.name
    manifest = destination / "script.json"
    if destination.is_symlink() or (manifest.exists() and json.loads(manifest.read_text()).get("name") != probe.name):
        parser.error("The destination must be the separate Pipi PDD Diagnostics project.")

    files = runpy.run_path(str(project / "tools/package-files.py"))["package_files"](project)
    sources = {name: file for name, file in files.items()
               if name == "models.ts" or name.startswith(("contracts/", "services/"))}
    sources["index.tsx"] = probe / "index.tsx"
    if not manifest.exists():
        sources["script.json"] = probe / "script.json"
    for name, source in sources.items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)


if __name__ == "__main__":
    main()
