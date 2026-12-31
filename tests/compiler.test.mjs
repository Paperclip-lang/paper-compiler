import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "paper-selfhost-"));
const reference = resolve(process.env.PAPER_REFERENCE ?? join(root, "../paper-lang"));
const cli = join(root, "bin/paper");
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args, extra = {}) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8", timeout: 30_000, ...extra });
  if (result.error) throw result.error;
  return result;
}

function source(name, content) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, content);
  return path;
}

function paper(...args) { return invoke(cli, args, { cwd: dir }); }

test("independently built compiler generations emit identical code", () => {
  const main = join(root, "src/main.paper");
  const env = { ...process.env, PAPER_BOOT_SOURCE: main };
  const cwd = join(root, "build");
  const options = { cwd, env, maxBuffer: 16 * 1024 * 1024 };
  const second = invoke(join(cwd, "stage2"), [], options);
  const third = invoke(join(cwd, "stage3"), [], options);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(third.status, 0, third.stderr);
  assert.match(second.stdout, /^#include "target.h"/);
  assert.equal(third.stdout, second.stdout);
});

test("matches the reference compiler on arithmetic, modules, arrays, structs and computational benchmarks", () => {
  const files = [
    "examples/arithmetic.paper", "examples/points.paper", "examples/modules/main.paper",
    "benchmarks/fibonacci.paper", "benchmarks/pi.paper", "benchmarks/matrix.paper",
  ].map(name => join(reference, name));
  files.push(join(root, "examples/stdlib.paper"));
  for (const file of files) {
    const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "run", file, "-O2"]);
    const actual = paper("run", file, "-O2");
    assert.equal(expected.status, 0, file + ": " + expected.stderr);
    assert.equal(actual.status, expected.status, file + ": " + actual.stderr);
    assert.equal(actual.stdout, expected.stdout, file);
    assert.equal(actual.stderr, expected.stderr, file);
  }
  const legacyJson = join(reference, "examples/json.paper");
  const expectedJson = invoke(process.execPath, [join(reference, "dist/cli.js"), "run", legacyJson, "-O2"]);
  const actualJson = paper("run", join(root, "examples/json.paper"), "-O2");
  assert.equal(expectedJson.status, 0, expectedJson.stderr);
  assert.equal(actualJson.status, 0, actualJson.stderr);
  assert.equal(actualJson.stdout, expectedJson.stdout);
  assert.equal(actualJson.stderr, expectedJson.stderr);

  const clock = paper("run", join(root, "examples/time.paper"), "-O2");
  assert.equal(clock.status, 0, clock.stderr);
  assert.match(clock.stdout, /^fib\(36\) 14930352\nelapsed ms [\d.]+\n$/);
});

test("standard math, console and time match the reference compiler", () => {
  const file = source("stdlib-compatibility", `
    import { Math as math } from "std:math";
    import { console as terminal } from "std:console";
    import { Duration as Span, Instant as Stamp, Time as Clock } from "std:time";

    pure function transcendental(): bool {
      return math.sin(0) == 0.0 && math.cos(0) == 1.0 && math.tan(0) == 0.0 &&
             math.asin(0) == 0.0 && math.acos(1) == 0.0 && math.atan(0) == 0.0 &&
             math.atan2(0, 1) == 0.0 && math.exp(0) == 1.0 && math.log(1) == 0.0 &&
             math.log2(8) == 3.0 && math.log10(100) == 2.0;
    }

    pure function delta(start: Stamp, end: Stamp): Span { return Clock.between(start, end); }

    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const single: f32 = -3;
        terminal.log("é\\0漢", transcendental(), math.abs(-4), single, math.sqrt(9), math.pow(2, 3));
        terminal.info(math.floor(-1.25), math.ceil(-1.25), math.trunc(-1.25), math.round(-1.5));
        terminal.warn(1.0 / math.min(-0.0, 0.0) < 0.0,
                      1.0 / math.max(-0.0, 0.0) > 0.0, 1.0 / math.round(-0.5) < 0.0);
        terminal.error(math.E > 2.0, math.LN2 > 0.0, math.LN10 > 0.0,
                       math.LOG2E > 1.0, math.LOG10E > 0.0, math.PI > 3.0,
                       math.SQRT1_2 > 0.0, math.SQRT2 > 1.0);
        terminal.log();
      }
      const start = Clock.now();
      const elapsed = Clock.elapsed(start);
      const budget = Span.fromSeconds(1) + Span.fromMilliseconds(250) - Span.fromNanoseconds(125000000);
      terminal.log(Clock.now() >= start, delta(start, start) == zero(), Clock.elapsed(start) >= elapsed);
      terminal.log(Span.toSeconds(budget), Span.toMilliseconds(budget), Span.toNanoseconds(budget));
    }`);
  for (const opt of ["-O0", "-O2"]) {
    const actual = paper("run", file, opt);
    const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "run", file, opt]);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.stdout, "é\0漢 true 4 -3 3 8\n-2 -1 -1 -1\n\ntrue true true\n1.125 1125 1125000000\n");
    assert.equal(actual.stderr, "true true true\ntrue true true true true true true true\n");
  }
});

test("infers local and function types across control flow and modules", () => {
  source("dependency", `
    export struct Pair { a: i32; b: i32; }
    export function forward(flag: bool): auto { return other(flag); }
    function other(flag: bool) {
      let result: i32;
      if (flag) result = 5;
      else result = 7;
      return result;
    }
  `);
  const main = source("inference", `
    import { forward as choose, Pair } from "./dependency";
    import { Duration, Time, Instant } from "std:time";
    pure function exact(start: Instant, finish: Instant): Duration {
      return Time.between(start, finish);
    }
    function main(): i32 {
      const pair: Pair = { b: choose(false), a: choose(true) };
      const cells = [[pair.a, pair.b], [1, 2]];
      let result: i32;
      if (cells[0][0] == 5) { result = cells[0][1]; }
      else { return 1; }
      print(result);
      const start = Time.now();
      print(Duration.toNanoseconds(exact(start, start)));
      let span = Duration.fromSeconds(1);
      span += Duration.fromMilliseconds(250);
      print(Duration.toMilliseconds(span));
      return 0;
    }
  `);
  const actual = paper("run", main, "-O0");
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout, "7\n0\n1250\n");
});

test("honors left-to-right evaluation, short-circuiting and source-located checked traps", () => {
  const main = source("sequence", `
    function value(n: i32): i32 { print(n); return n; }
    function effect(): bool { print(99); return true; }
    function combine(a: i32, b: i32): i32 { return a * 10 + b; }
    function main(): void {
      print(combine(value(1), value(2)) + value(3));
      print(false && effect());
      print(true || effect());
      let data: i32[2] = [3, 5];
      data[value(1)] += value(7);
      print(data[1]);
    }`);
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", main, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1\n2\n3\n15\nfalse\ntrue\n1\n7\n12\n");
    for (const [index, [content, diagnostic]] of [
      ["let x: i8 = 127; x += 1;", /integer overflow/],
      ["let x: u16 = 0; x -= 1;", /integer overflow/],
      ["print(8 % 0);", /integer division by zero/],
      ["let a: i32[2] = zero(); print(a[-1]);", /array index out of bounds/],
      ["const x: u64 = 18446744073709551615; print(x as i64);", /integer conversion out of range/],
    ].entries()) {
      const file = source("trap-" + index, "function main(): void {\n" + content + "\n}");
      const trap = paper("run", file, opt);
      assert.equal(trap.status, 1, trap.stderr);
      assert.match(trap.stderr, /trap-\d+\.paper:2:\d+: runtime error:/);
      assert.match(trap.stderr, diagnostic);
    }
  }
});

test("reports invalid source before native compilation", () => {
  const failures = [
    ["function main(): void { let x: i8 = 128; }", /integer literal is out of range/],
    ["function main(): void { const x = 1; x = 2; }", /cannot rebind a const/],
    ["function main(): void { if (1) return; }", /incompatible type/],
    ["function main(): void { print(missing); }", /unknown value/],
    ["function main(): void { let x: i32; if (true) x = 1; print(x); }", /may be uninitialized/],
    ["function recursive(): auto { return recursive(); } function main(): void {}", /explicit return type/],
    ["struct Loop { other: Loop; } function main(): void {}", /recursive aggregate layout/],
    ["function main(): void { let x: i64[200000] = zero(); }", /aggregate exceeds the 1 MiB value limit/],
    ["function main(): void { break; }", /enclosing loop/],
    ['import { nope } from "./missing.paper"; function main(): void {}', /cannot resolve source file/],
    ["enum Choice { One } function main(): void {}", /supported module declaration/],
    ['import { Instant } from "std:time"; struct Snapshot { stamp: Instant; } ' +
      'function main(): void { const sample: Snapshot = zero(); }', /zero-initializable type/],
  ];
  for (const [index, [content, diagnostic]] of failures.entries()) {
    const file = source("invalid-" + index, content);
    const check = paper("check", file);
    assert.equal(check.status, 1, check.stderr);
    assert.match(check.stderr, /invalid-\d+\.paper:1:\d+: error:/);
    assert.match(check.stderr, diagnostic);
  }
});

test("builds ELF executables, LLVM IR and bitcode and resolves a native C ABI symbol", () => {
  const main = source("native", `
    extern function identity(x: f64): f64 from "libm.so.6" as "fabs";
    function main(): i32 {
      unsafe { print(identity(-12.5)); }
      return 7;
    }
  `);
  const executable = join(dir, "compiled");
  const llvm = join(dir, "compiled.ll");
  const bitcode = join(dir, "compiled.bc");
  for (const [format, file] of [["native", executable], ["llvm-ir", llvm], ["llvm-bc", bitcode]]) {
    const built = paper("build", main, "--emit", format, "-o", file);
    assert.equal(built.status, 0, built.stderr);
  }
  const alias = join(dir, "source-alias");
  symlinkSync(main, alias);
  const original = readFileSync(main, "utf8");
  const refused = paper("build", main, "--emit", "c", "-o", alias);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /refusing to overwrite a Paper source file/);
  assert.equal(readFileSync(main, "utf8"), original);
  assert.match(readFileSync(executable).subarray(1, 4).toString(), /^ELF$/);
  assert.match(readFileSync(llvm, "utf8"), /define .* @main\(/);
  assert.equal(readFileSync(bitcode).subarray(0, 2).toString(), "BC");
  const printed = paper("emit-ir", main, "--stage", "c");
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /P_resolve\(".*","/);
  const run = invoke(executable, [], { cwd: dir });
  assert.equal(run.status, 7, run.stderr);
  assert.equal(run.stdout, "12.5\n");
});
