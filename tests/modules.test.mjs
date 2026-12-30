import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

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
    compile(name, command = "run") {
      const result = spawnSync(process.execPath, [cli, command, join(root, name)], {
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
