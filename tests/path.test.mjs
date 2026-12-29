import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-path-"));
const wine = process.platform !== "win32" && !!process.env.PAPER_WINDOWS_RUNNER;
const windows = wine || process.platform === "win32";
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(cwd, source, command, ...flags) {
  const name = join(cwd, "main.paper");
  writeFileSync(name, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, name, ...flags],
    { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  return result;
}

const quote = value => JSON.stringify(value).replaceAll("\\u0000", "\\0");

function oracle(flavor, cwd, cases) {
  const kind = flavor === "native" ? (windows ? "win32" : "posix") : flavor;
  const targetCwd = wine ? "Z:" + cwd.replaceAll("/", "\\") : cwd;
  const posixCwd = wine ? cwd : targetCwd;
  const saved = process.cwd;
  try {
    // When cross-running under Wine, Node itself still runs on Linux.
    process.cwd = () => kind === "posix" ? posixCwd : targetCwd;
    return cases.map(([method, ...args]) => path[kind][method](...args));
  } finally {
    process.cwd = saved;
  }
}

test("std:path matches Node on both path syntaxes and the target's native syntax", () => {
  const cwd = join(dir, "é space");
  mkdirSync(cwd);
  const cases = [
    ["join"], ["join", "", "a", ".", "b", "..", "c/"], ["join", "a", "/b"],
    ["join", "//server", "share", "a/../"], ["join", "///", "server", "share"],
    ["join", "D:\\", "one", "two"], ["join", "a\0b", "..", "猫"],
    ["resolve"], ["resolve", "x", "..", "f.txt"], ["resolve", "a", "/b", "c"],
    ["resolve", "D:foo"], ["resolve", "C:\\one", "D:one", "..", "end"],
    ["resolve", "//server/share", "/tmp/file"],
    ["normalize", ""], ["normalize", "a//b/../"], ["normalize", "../../a/."],
    ["normalize", "///a///../"], ["normalize", "z:foo/.."],
    ["normalize", "D:\\alpha//..\\beta\\"], ["normalize", "//server/share/../../"],
    ["normalize", "//?/C:/folder/../name"], ["normalize", "folder/../C:"],
    ["normalize", "AUX:/foo"],
    ["relative", ".", "."], ["relative", "a/b", "a/c/"], ["relative", "/a", "/a/b"],
    ["relative", "C:/A/One", "c:/a/Two"], ["relative", "C:/", "d:/Here"],
    ["relative", "//server/share/a", "//SERVER/share/b"],
    ["relative", "//host/share/a", "//host/another/b"],
    ["relative", "C:\\Дир\\Файл.тхт", "c:\\дир\\файл.тхт"],
    ["basename", "a/b.tar.gz/", ".gz"], ["basename", "a/b", "b"], ["basename", "b", "b"],
    ["basename", "////"], ["basename", "///", "猫"], ["basename", "C:foo", "foo"],
    ["basename", "C:\\root\\猫.txt\\", ".txt"], ["basename", "//server/share/"],
    ["dirname", "a/b/"], ["dirname", "//foo"], ["dirname", "a//b/"],
    ["dirname", "C:\\foo"], ["dirname", "d:foo"], ["dirname", "//server/share/."],
    ["extname", ".profile"], ["extname", "a."], ["extname", "a/.."], ["extname", "a/..."],
    ["extname", "a/.config.json/"], ["extname", "C:\\archive.tar.gz/"], ["extname", ""],
  ];
  const flavors = ["native", "posix", "win32"];
  const expected = flavors.flatMap(flavor => oracle(flavor, realpathSync(cwd), cases));
  const calls = flavors.flatMap(flavor => {
    const member = flavor === "native" ? "p" : "p." + flavor;
    return cases.map(([method, ...args]) => `print(${member}.${method}(${args.map(quote).join(", ")}));`);
  });
  const source = `
    import { path as p, basename as base, dirname, extname, posix, win32 } from "std:path";
    function main(): void {
      ${calls.join("\n")}
      print(base("folder/name.txt", ".txt"));
      print(dirname("folder/name.txt"));
      print(extname("folder/name.txt"));
      print(posix.join("x", "y"));
      print(win32.join("x", "y"));
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper(cwd, source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.replaceAll("\r\n", "\n").slice(0, -1).split("\n"),
      [...expected, "name", "folder", ".txt", "x/y", "x\\y"]);
  }
});

test("path operations allocate in the selected domain and expose working-directory effects", () => {
  const cwd = join(dir, "domains");
  mkdirSync(cwd);
  const source = `
    import { path } from "std";
    function make(input: string): string { return path.posix.normalize(input); }
    function absolute(input: string): string { return path.posix.resolve(input); }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const first = make("猫/./fish/../dog");
        const second = path.posix.basename(first);
        print(first);
        print(second);
      }
      print(memoryLogical(storage));
    }`;
  const run = paper(cwd, source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "猫/dog\ndog\n0\n");
  const ir = paper(cwd, source, "emit-ir", "--stage", "mir");
  assert.equal(ir.status, 0, ir.stderr);
  const { functions } = JSON.parse(ir.stdout);
  assert.ok(functions.find(fn => fn.name === "absolute").effects.includes("io"));
  assert.ok(!functions.find(fn => fn.name === "make").effects.includes("io"));
});

test("path rejects invalid argument types, arity and nonexportable path bytes", () => {
  const cwd = join(dir, "errors");
  mkdirSync(cwd);
  const prelude = 'import { path } from "std:path";\n';
  const cases = [
    ['path.join("a", 1);', /incompatible type/, "check"],
    ['path.normalize();', /expects one argument/, "check"],
    ['path.relative("a");', /expects two arguments/, "check"],
    ['path.basename("a", "b", "c");', /expects one or two arguments/, "check"],
  ];
  for (const [body, message, command] of cases) {
    const result = paper(cwd, prelude + `function main(): void { ${body} }`, command);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
  const exportCheck = paper(cwd, prelude + `
    class Box { value: string; }
    function main(): void {
      const storage = new OpaqueMemory(false);
      const other = new OpaqueMemory();
      memory (storage) {
        const source = new Box("a/b");
        memory (other) { print(path.basename(source.value)); }
      }
    }`, "run");
  assert.equal(exportCheck.status, 1, exportCheck.stderr);
  assert.match(exportCheck.stderr, /source memory domain forbids export/);
});
