import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-fs-"));
const windows = process.platform === "win32" || !!process.env.PAPER_WINDOWS_RUNNER;
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command, ...flags) {
  const cwd = join(dir, name);
  mkdirSync(cwd, { recursive: true });
  const path = join(cwd, "main.paper");
  writeFileSync(path, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, path, ...flags],
    { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  return result;
}

function stdout(run, expected) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), expected);
}

test("std:fs synchronous methods round-trip Unicode paths, text and bytes", () => {
  const source = `
    import { fs, Stats, constants, appendFileSync as append } from "std:fs";
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const directory = fs.mkdtempSync("временная-");
        const nested = directory + "/sub/inner";
        const original = nested + "/猫.txt";
        fs.mkdirSync(nested, { recursive: true, mode: 0o750 });
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(original, "é", { flag: "wx", encoding: "utf8" });
        append(original, "猫", "utf-8");
        fs.accessSync(original, constants.R_OK);
        print(fs.readFileSync(original, { encoding: "utf8" }));
        const bytes = fs.readFileSync(original);
        print(bytes.length);
        print(bytes[0]);
        const copied = nested + "/copy";
        const renamed = nested + "/new";
        fs.copyFileSync(original, copied, fs.constants.COPYFILE_EXCL);
        fs.renameSync(copied, renamed);
        fs.truncateSync(renamed, 2);
        print(fs.readFileSync(renamed, "utf8"));
        const stats: Stats = fs.statSync(renamed);
        print(stats.isFile());
        print(stats.size);
        print(stats.mtimeMs > 0.0);
        print(fs.lstatSync(nested).isDirectory());
        print(fs.realpathSync(renamed).length > renamed.length);
        const hard = nested + "/hard";
        fs.linkSync(renamed, hard);
        fs.writeFileSync(hard, ([0, 255, 65]));
        const raw = fs.readFileSync(renamed);
        print(raw[1]);
        print(fs.readFileSync(hard, "utf8").length);
        fs.unlinkSync(hard);
        print(fs.existsSync(hard));
        fs.unlinkSync(renamed);
        const children = fs.readdirSync(nested);
        print(children[0]);
        fs.unlinkSync(original);
        fs.rmdirSync(nested);
        fs.rmSync(directory, { force: true, recursive: true });
        fs.rmSync(directory, { force: true, recursive: true });
        print(fs.existsSync(directory));
      }
      print(memoryLogical(storage));
    }`;
  for (const opt of ["-O0", "-O2"]) {
    stdout(paper("sync", source, "run", opt),
      "é猫\n5\n195\né\ntrue\n2\ntrue\ntrue\ntrue\n255\n5\nfalse\n猫.txt\nfalse\n0\n");
  }
});

test("fs.promises works through the namespace and named imports, including cancellation", () => {
  const source = `
    import { fs, promises as files } from "std:fs";
    import { readFile as read, writeFile as write } from "std:fs/promises";
    async function main(): void {
      await files.mkdir("dir");
      let data: u8[] = [65, 66, 67];
      const first = write("dir/one", data);
      data[0] = 90;
      const second = fs.promises.writeFile("dir/two", data);
      await second;
      await first;
      const earlier = read("dir/one", "utf8");
      const later = files.readFile("dir/two", "utf8");
      const one = await earlier;
      const two = await later;
      print(one);
      print(two);
      const abandoned = files.readFile("dir/one");
      cancel(abandoned);
      await files.rename("dir/two", "dir/three");
      const stats = await fs.promises.stat("dir/three");
      print(stats.isFile());
      const names = await files.readdir("dir");
      print(names.length);
      await files.rm("dir", { recursive: true });
      print(fs.existsSync("dir"));
    }`;
  for (const opt of ["-O0", "-O2"]) {
    stdout(paper("async", source, "run", opt), "ABC\nZBC\ntrue\n2\nfalse\n");
  }
  const ir = paper("effects", source, "emit-ir", "--stage", "mir");
  assert.equal(ir.status, 0, ir.stderr);
  const main = JSON.parse(ir.stdout).functions.find(fn => fn.name === "main");
  assert.ok(main.effects.includes("io"));
  assert.ok(main.effects.includes("async"));
  assert.ok(main.expressions.some(node => node.kind === "fs" && node.async));
});

test("link metadata and recursive removal work without following the link", { skip: windows }, () => {
  const cwd = join(dir, "symlink");
  mkdirSync(join(cwd, "tree"), { recursive: true });
  mkdirSync(join(cwd, "target"));
  writeFileSync(join(cwd, "target", "keep"), "yes");
  symlinkSync("../target", join(cwd, "tree", "existing"));
  const run = paper("symlink", `
    import { fs } from "std:fs";
    function main(): void {
      fs.symlinkSync("../target", "tree/new", "dir");
      print(fs.readlinkSync("tree/new"));
      print(fs.lstatSync("tree/new").isSymbolicLink());
      print(fs.statSync("tree/new").isDirectory());
      fs.rmSync("tree", {recursive: true});
      print(fs.readFileSync("target/keep", "utf8"));
    }`, "run");
  stdout(run, "../target\ntrue\ntrue\nyes\n");
});

test("a blocked filesystem worker leaves the executor available for another job", { skip: windows }, () => {
  const cwd = join(dir, "fifo");
  mkdirSync(cwd);
  const fifo = spawnSync("mkfifo", [join(cwd, "pipe")], { encoding: "utf8" });
  assert.equal(fifo.status, 0, fifo.stderr);
  const run = paper("fifo", `
    import { fs } from "std:fs";
    async function main(): void {
      const read = fs.promises.readFile("pipe", "utf8");
      await yieldNow();
      await fs.promises.writeFile("pipe", "hello");
      const value = await read;
      print(value);
    }`, "run");
  stdout(run, "hello\n");
});

test("std:fs reports type, effect and native errors", () => {
  const cases = [
    ["file-missing", "run", 'function main(): void { fs.readFileSync("absent"); }', /runtime error: ENOENT: open 'absent'/],
    ["job-missing", "run", 'async function main(): void { await fs.promises.readFile("absent"); }', /runtime error: ENOENT: open 'absent'/],
    ["pure", "check", 'pure function main(): void { fs.existsSync("absent"); }', /has effects: io/],
    ["sync-context", "check", 'function main(): void { fs.promises.readFile("absent"); }', /require an async function/],
    ["bad-type", "check", 'function main(): void { fs.writeFileSync("file", true); }', /data must be string or u8\[\]/],
    ["bad-option", "check", 'function main(): void { fs.mkdirSync("dir", { recusive: true }); }', /unsupported fs option/],
    ["bad-encoding", "run", 'function main(): void { fs.writeFileSync("file", "x", "latin1"); }', /runtime error: EINVAL/],
    ["bad-path", "run", String.raw`function main(): void { fs.writeFileSync("file\0suffix", "data"); }`, /runtime error: EINVAL/],
  ];
  for (const [name, command, source, error] of cases) {
    const run = paper(name, 'import { fs } from "std:fs";\n' + source, command);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, error);
  }
});
