import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "deliveries-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = join(root, "tools");
  mkdirSync(tools);
  mkdirSync(join(root, "tests"));
  for (const file of ["test.sh", "ts-loader.mjs"]) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(tools, file));
  }
  writeFileSync(join(tools, "generate-contract.mjs"), `
    import { writeFileSync } from "node:fs";
    if (process.argv.slice(2).join(" ") !== "--check") process.exit(91);
    writeFileSync("checked", "");
  `);
  function add(name, status) {
    writeFileSync(join(root, "tests", `${name}.test.ts`), `
      import { existsSync } from "node:fs";
      if (!existsSync("checked")) process.exit(92);
      const status: number = ${status};
      console.log("ran ${name}");
      process.exitCode = status;
    `);
  }
  function run(bin = dirname(process.execPath)) {
    const result = spawnSync("sh", [join(tools, "test.sh")], {
      cwd: tools,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
      encoding: "utf8",
      timeout: 15_000,
    });
    if (result.error) throw result.error;
    return result;
  }
  return { root, tools, add, run };
}

test("Node 22 is rejected before contract generation or test discovery", (t) => {
  const { root, tools, run } = fixture(t);
  writeFileSync(join(tools, "node"), `#!/bin/sh
[ "$1" = "--version" ] || exit 93
echo v22.18.0
`, { mode: 0o755 });
  const result = run(tools);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Node\.js 24.*v22\.18\.0/);
  assert.equal(existsSync(join(root, "checked")), false);
});

test("Node 24 runs every file and summarizes each failure after the last file", (t) => {
  const { add, run } = fixture(t);
  add("a", 7);
  add("b", 0);
  add("c", 9);
  add("d", 0);
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), ["ran a", "ran b", "ran c", "ran d"]);
  assert.match(result.stderr, /4 total.*2 passed.*2 failed/);
  assert.match(result.stderr, /tests\/a\.test\.ts \(exit 7\)/);
  assert.match(result.stderr, /tests\/c\.test\.ts \(exit 9\)/);
  assert.doesNotMatch(result.stderr, /tests\/[bd]\.test\.ts/);
});

test("Node 24 checks the contract before running a successful suite", (t) => {
  const { add, run } = fixture(t);
  add("ok", 0);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ran ok\n.*1 passed.*0 failed/);
});

test("a failed contract check stops before the test files", (t) => {
  const { tools, add, run } = fixture(t);
  writeFileSync(join(tools, "generate-contract.mjs"), "process.exit(8);");
  add("unexpected", 0);
  const result = run();
  assert.equal(result.status, 8);
  assert.equal(result.stdout, "");
});
