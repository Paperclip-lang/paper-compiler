import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { linuxArmTarget, linuxTarget, macIntelTarget, macTarget, nativeTarget, windowsTarget } from "../bin/host.mjs";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "paper-modules-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    write(name, content) {
      const file = join(root, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    compile(name, command = "run", ...flags) {
      const result = spawnSync(process.execPath, [cli, command, join(root, name), ...flags], {
        cwd: tmpdir(), encoding: "utf8", timeout: 30_000,
      });
      if (result.error) throw result.error;
      return result;
    },
  };
}

test("bare imports prefer local files and resolve Paperclip exports and transitive packages", t => {
  const demo = project(t);
  demo.write("проект/paperclip.json", "{}");
  demo.write("проект/preference.paper", "export function localValue(): i32 { return 7; }");
  demo.write("проект/paper_modules/preference.paper", "export function localValue(): i32 { return 99; }");
  demo.write("проект/paper_modules/@network/fetch/paperclip.json", JSON.stringify({
    main: "./unused.paper",
    exports: { ".": "./src/fetch.paper", "./async": "./src/async.paper" },
  }));
  demo.write("проект/paper_modules/@network/fetch/src/fetch.paper", `
    import { helper } from "helpers";
    export function fetch(): i32 { return helper() + 1; }
  `);
  demo.write("проект/paper_modules/@network/fetch/src/async.paper",
    "export async function fetchAsync(): i32 { return 12; }");
  demo.write("проект/paper_modules/helpers/paperclip.json", '{"main":"./source.paper"}');
  demo.write("проект/paper_modules/helpers/source.paper", "export function helper(): i32 { return 9; }");
  demo.write("проект/paper_modules/loose/index.paper", "export function loose(): i32 { return 3; }");
  demo.write("проект/src/module.paper", `
    import { localValue } from "preference";
    export function readLocal(): i32 { return localValue(); }
  `);
  demo.write("проект/src/main.paper", `
    import { readLocal } from "./module";
    import { fetch } from "@network/fetch";
    import { fetch as same } from "../paper_modules/@network/fetch/src/fetch";
    import { fetchAsync } from "@network/fetch/async";
    import { loose } from "loose";
    async function main(): void {
      print(readLocal());
      print(fetch());
      print(same());
      print(loose());
      const value = await fetchAsync();
      print(value);
    }
  `);
  const result = demo.compile("проект/src/main.paper");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "7\n10\n10\n3\n12\n");
});

test("module-level when selects imports and declarations for the output target at -O0", t => {
  const demo = project(t);
  demo.write("main.paper", `
    import { show } from "./platform";
    function main(): void { show(); }
  `);
  demo.write("platform.paper", `
    when (target.os == "win32") {
      when (target.os != "linux") {
        import { announce } from "./windows";
      } else {
        import { announce } from "./missing";
      }
      extern function sleepWindows(ms: u32): void from "kernel32.dll" as "Sleep";
      export function show(): void { announce(); }
    } else when (target.os == "linux") {
      when (target.arch == "arm64") {
        import { announce } from "./linux-arm64";
      } else {
        import { announce } from "./linux";
      }
      extern function sleepLinux(us: u32): i32 from "libc.so.6" as "usleep";
      export function show(): void { announce(); }
    } else when (target.os == 'darwin') {
      when (target.arch == "x64") {
        import { announce } from "./macos-intel";
      } else {
        import { announce } from "./macos";
      }
      export function show(): void { announce(); }
    } else {
      import { announce } from "./missing";
      export function show(): MissingType {}
    }
  `);
  demo.write("windows.paper", 'export function announce(): void { print("WINDOWS_BRANCH"); }');
  demo.write("linux.paper", 'export function announce(): void { print("LINUX_BRANCH"); }');
  demo.write("linux-arm64.paper", 'export function announce(): void { print("LINUX_ARM64_BRANCH"); }');
  demo.write("macos.paper", 'export function announce(): void { print("MACOS_BRANCH"); }');
  demo.write("macos-intel.paper", 'export function announce(): void { print("MACOS_INTEL_BRANCH"); }');

  const cString = text => Buffer.from(text).toString("hex").replace(/../g, "\\x$&");
  const cases = [
    [windowsTarget, "WINDOWS_BRANCH", ["sleepWindows"]],
    [linuxTarget, "LINUX_BRANCH", ["sleepLinux"]],
    [linuxArmTarget, "LINUX_ARM64_BRANCH", ["sleepLinux"]],
    [macTarget, "MACOS_BRANCH", []],
    [macIntelTarget, "MACOS_INTEL_BRANCH", []],
  ];
  for (const [target, included, foreigns] of cases) {
    const c = demo.compile("main.paper", "emit-ir", "--stage", "c", "--target", target, "-O0");
    assert.equal(c.status, 0, c.stderr);
    assert.ok(c.stdout.includes(cString(included)));
    for (const [other, excluded] of cases) {
      if (target !== other) assert.ok(!c.stdout.includes(cString(excluded)));
    }
    assert.ok(!c.stdout.includes("target.os"));
    const hir = demo.compile("main.paper", "emit-ir", "--stage", "hir", "--target", target);
    assert.equal(hir.status, 0, hir.stderr);
    const ir = JSON.parse(hir.stdout);
    assert.equal(ir.functions.filter(fn => fn.name === "show").length, 1);
    assert.deepEqual(ir.foreigns.map(fn => fn.name), foreigns);
  }

  const result = demo.compile("main.paper");
  assert.equal(result.status, 0, result.stderr);
  const hostTarget = process.env.PAPER_WINDOWS_RUNNER ? windowsTarget : nativeTarget;
  assert.equal(result.stdout.trim(), cases.find(([target]) => target === hostTarget)[1]);
});

test("when validates branch structure and resolves imports only in the selected branch", t => {
  const demo = project(t);
  for (const [code, diagnostic] of [
    ['when (target.os == "windows") {}', /expected target OS/],
    ['when (target.arch != "x86") {}', /expected target architecture/],
    ['when (target.os == "win32") { import { item } "./unused"; }', /error: from/],
    ['when (target.os == "win32") { function invalid(): void { print(1; } }', /error: \)/],
    ['when (target.os == "win32") { function invalid(): i32[2 {} }', /error: \]/],
    ['when (target.os == "linux") { import { item } from "./missing"; }', /cannot resolve source file/],
  ]) {
    demo.write("main.paper", code + "\nfunction main(): void {}");
    const result = demo.compile("main.paper", "emit-ir", "--stage", "c", "--target", linuxTarget);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /main\.paper:1:\d+: error:/);
    assert.match(result.stderr, diagnostic);
  }
});

test("package diagnostics distinguish invalid entries, hidden subpaths and explicit relative imports", t => {
  const demo = project(t);
  demo.write("paper_modules/published/paperclip.json", '{"main":"./main.paper","exports":{".":"./main.paper"}}');
  demo.write("paper_modules/published/main.paper", "export function value(): i32 { return 1; }");
  demo.write("paper_modules/published/internal.paper", "export function value(): i32 { return 2; }");
  demo.write("paper_modules/escaped/paperclip.json", '{"main":"./../outside.paper"}');
  demo.write("paper_modules/invalid/paperclip.json", "{");
  for (const [specifier, message] of [
    ["published/internal", /package does not export/],
    ["escaped", /invalid package entry/],
    ["invalid", /invalid package manifest/],
    ["@scope/../escape", /invalid Paper module specifier/],
    ["absent", /cannot resolve Paper module/],
    ["./published", /cannot resolve source file/],
  ]) {
    demo.write("main.paper", `import { value } from "${specifier}"; function main(): void {}`);
    const result = demo.compile("main.paper", "check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /main\.paper:1:\d+: error:/);
    assert.match(result.stderr, message);
  }
});
