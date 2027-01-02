import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const verifier = process.env.PAPER_BOOGIE;

function invoke(command, args, dir) {
  const result = spawnSync(command, args, {
    cwd: dir, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, PAPER_CLANG: join(dir, "no-clang-needed") },
  });
  if (result.error) throw result.error;
  return result;
}

function workspace(t) {
  const dir = mkdtempSync(join(root, "build", "paper-boogie-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function build(dir, file, ...args) {
  const runner = process.env.PAPER_TEST_NATIVE_DRIVER;
  const command = runner ?? process.execPath;
  const prefix = runner ? [] : [join(root, "bin", "paper.mjs")];
  return invoke(command, [...prefix, "build", file, "--emit", "boogie", ...args], dir);
}

test("Boogie output lowers typed locals, branches and bounded arithmetic from MIR", t => {
  const dir = workspace(t);
  const source = join(dir, "input.paper");
  writeFileSync(source, `
    pure function guarded(value: u64, adjust: bool): u64 {
        let result = value;
        if (adjust === true) {
            if (value < 18446744073709551615) { result = result + 1; }
        }
        return result;
    }`);
  const result = build(dir, source);
  assert.equal(result.status, 0, result.stderr);
  const boogie = readFileSync(join(dir, "input.bpl"), "utf8");
  assert.match(boogie, /procedure paper_fn_\d+\(v1_value: int, v2_adjust: bool\)/);
  assert.match(boogie, /requires 0 <= v1_value && v1_value <= 18446744073709551615;/);
  assert.match(boogie, /assume !e\d+;/);
  assert.match(boogie, /input\.paper:5:\d+: integer overflow/);
  assert.match(boogie, /v3_result := e\d+;/);
});

test("unsupported programs fail without publishing partial Boogie output", t => {
  const dir = workspace(t);
  const file = join(dir, "input.paper");
  for (const [source, diagnostic] of [
    ["function run(n: i32): i32 { return n as i16 as i32; }", /unsupported expression/],
    ["function run(n: i32): i32 { while (n > 0) { return n; } return 0; }", /unsupported statement/],
    ["function run(n: i32): i32 { unsafe { return n; } }", /unsupported statement/],
    ["function run(): bool { return false && true; }", /unsupported binary operator/],
    ["function helper(): i32 { return 1; } function run(): i32 { return helper(); }", /calls are unsupported/],
    ["function run(): void { print(1); }", /unsupported (expression|operation)|only integer and bool values/],
  ]) {
    writeFileSync(file, source);
    const result = build(dir, file);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.equal(existsSync(join(dir, "input.bpl")), false);
  }
});

test("Boogie verifies guarded arithmetic and reports counterexamples at the Paper source", { skip: !verifier }, t => {
  const dir = workspace(t);
  const source = join(dir, "verify.paper");
  writeFileSync(source, [
    "pure function checkedSigns(): bool {",
    "    const quotient = -7 / 3;",
    "    const remainder = -7 % 3;",
    "    if (quotient != -2) { const failure = 1 / 0; }",
    "    if (remainder != -1) { const failure = 1 / 0; }",
    "    return true;",
    "}",
    "pure function increment(value: i32): i32 { return value + 1; }",
    "pure function divide(divisor: i32): i32 { return 10 / divisor; }",
    "pure function minimum(value: i32): i32 { return value % -1; }",
    "pure function negate(value: i32): i32 { return -value; }",
  ].join("\n"));
  const output = join(dir, "verify.bpl");
  const compiled = build(dir, source, "-o", output);
  assert.equal(compiled.status, 0, compiled.stderr);
  const command = verifier.endsWith(".dll") ? "dotnet" : verifier;
  const args = verifier.endsWith(".dll") ? [verifier] : [];
  if (process.env.PAPER_Z3) args.push("/proverOpt:PROVER_PATH=" + process.env.PAPER_Z3);
  const checked = invoke(command, [...args, "/printModel:1", "/errorLimit:5", output], dir);
  const report = checked.stdout + checked.stderr;
  assert.match(report, /1 verified, 4 errors/, report);
  assert.match(report, /verify\.paper:8:\d+: integer overflow/);
  assert.match(report, /verify\.paper:9:\d+: integer division by zero/);
  assert.match(report, /verify\.paper:10:\d+: integer overflow/);
  assert.match(report, /verify\.paper:11:\d+: integer overflow/);
  assert.match(report, /v1_divisor -> 0/);
  assert.match(report, /v1_value -> 2147483647/);
});
