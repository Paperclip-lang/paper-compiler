import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { clangTargetArguments, isDarwin, nativeTarget, windowsTarget, winRunner } from "../bin/host.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = process.env.PAPER_WINDOWS_RUNNER ? windowsTarget : nativeTarget;
const windows = target === windowsTarget;
const suffix = windows ? ".dll" : isDarwin(target) ? ".dylib" : ".so";
const clang = process.env.PAPER_CLANG || "clang";

function workspace(t) {
  const cwd = mkdtempSync(join(root, "build", "paper-shared-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function invoke(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  return result;
}

function paper(cwd, ...args) {
  const runner = process.env.PAPER_TEST_NATIVE_DRIVER;
  if (runner) return invoke(cwd, runner, args);
  return invoke(cwd, process.execPath, [join(root, "bin", "paper.mjs"), ...args]);
}

test("a C caller and a Paper FFI caller can use the generated shared library", t => {
  const cwd = workspace(t);
  const library = "fixture" + suffix;
  writeFileSync(join(cwd, "fixture.paper"), `
    function checked(value: i32): i32 throws Exception {
      if (value < 0) throw new Exception("negative input");
      return value;
    }
    export function helper(value: i32): i32 { return value + 5; }
    export c function paper_add(value: i32): i32 {
      try {
        const valid = checked(value);
        const values: i32[] = [helper(valid)];
        return values[0];
      } catch (error: Exception) {
        return -1;
      }
    }
    export c function paper_ok(): bool { return true; }
    export c function paper_noop(): void {}
  `);
  const checked = paper(cwd, "check", "fixture.paper");
  assert.equal(checked.status, 0, checked.stderr);
  const built = paper(cwd, "build", "fixture.paper", "--emit", "shared", "--target", target);
  assert.equal(built.status, 0, built.stderr);
  const header = readFileSync(join(cwd, "fixture.h"), "utf8");
  assert.doesNotMatch(header, /helper/);
  assert.match(header, /int32_t paper_add\(int32_t p_arg0\);/);
  assert.match(header, /bool paper_ok\(void\);/);
  writeFileSync(join(cwd, "caller.c"), `
    #include "fixture.h"
    int main(void) {
        paper_noop();
        return !(paper_add(37) == 42 && paper_add(-1) == -1 && paper_ok());
    }
  `);
  const executable = join(cwd, windows ? "caller.exe" : "caller");
  const linkFlags = windows ? [] : ["-Xlinker", "-rpath", "-Xlinker", cwd];
  const compiled = invoke(cwd, clang, [
    ...clangTargetArguments(target), "caller.c", "./" + library, ...linkFlags, "-o", executable,
  ]);
  assert.equal(compiled.status, 0, compiled.stderr);
  const wine = winRunner(target);
  const called = invoke(cwd, wine ?? executable, wine ? [executable] : []);
  assert.equal(called.status, 0, called.stderr);

  writeFileSync(join(cwd, "ffi.paper"), `
    extern function add(value: i32): i32 from "./${library}" as "paper_add";
    function main(): void { unsafe { print(add(37)); } }
  `);
  const ffi = paper(cwd, "run", "ffi.paper");
  assert.equal(ffi.status, 0, ffi.stderr);
  assert.equal(ffi.stdout.trim(), "42");
});

test("shared builds reject signatures outside the C ABI", t => {
  const cwd = workspace(t);
  for (const [source, diagnostic] of [
    ["export c function bad(value: string): void {}", /parameters require C ABI scalars/],
    ['export c function bad(): string { return ""; }', /explicit C ABI scalar or void result/],
    ["export c function bad(): void throws Exception {}", /cannot propagate checked exceptions/],
    ["export function ordinary(): void {}", /export c/],
  ]) {
    writeFileSync(join(cwd, "invalid.paper"), source);
    const result = paper(cwd, "build", "invalid.paper", "--emit", "shared", "--target", target);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
});
