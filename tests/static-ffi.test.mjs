import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const suffix = process.platform === "win32" ? ".exe" : "";
const clang = process.env.PAPER_CLANG || "clang";
const siblingArchiver = join(dirname(clang), "llvm-ar" + suffix);
const ar = process.env.PAPER_AR || (existsSync(siblingArchiver) ? resolve(siblingArchiver) : "llvm-ar");

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 20_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("the same FFI source can load a shared library or link the selected archive", t => {
  const dir = mkdtempSync(join(root, "build", "paper static ffi "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "main.paper");
  const nativeSource = join(dir, "native.c");
  const object = join(dir, "native.o");
  const archive = join(dir, "fixture.a");
  const library = "./fixture.so";
  writeFileSync(nativeSource, "int fixture(int number) { return number + 5; }\n");
  writeFileSync(source, `
    extern function addFive(number: i32): i32 from "./fixture.so" as "fixture";
    function main(): void { unsafe { print(addFive(37)); } }
  `);
  const pic = process.platform === "win32" ? [] : ["-fPIC"];
  run(clang, [...pic, "-c", nativeSource, "-o", object], dir);
  run(clang, ["-shared", object, "-o", library], dir);
  run(ar, ["rcs", archive, object], dir);
  const driver = join(root, "bin", "paper.mjs");
  const output = join(dir, "bin", "program" + suffix);
  mkdirSync(dirname(output));
  assert.equal(run(process.execPath, [driver, "run", source], dir), "42");
  run(process.execPath, [driver, "build", source, "--static-ffi", library, archive, "-o", output], dir);
  assert.equal(run(output, [], dirname(output)), "42");
  const missing = spawnSync(process.execPath,
    [driver, "build", source, "--static-ffi", "./other.so", archive, "-o", output],
    { cwd: dir, encoding: "utf8", timeout: 20_000 });
  if (missing.error) throw missing.error;
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /no FFI declaration matches \.\/other\.so/);
});
