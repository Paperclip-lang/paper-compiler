import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));

function run(t, source, command = "run") {
  const cwd = mkdtempSync(join(root, "build", "paper-stdlib-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const file = join(cwd, "main.paper");
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, file],
    { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  return result;
}

test("collections hold owned values, replace keys and transfer values out", t => {
  const result = run(t, `
    import { Map, Set, MissingKeyError } from "std:collections";
    import extension { get } from "std:collections";
    class Resource { public drop(): void {} }
    function main(): void {
      const map = new Map<string, string>();
      const word = "old";
      map.set("key", move word);
      map.set("key", "new");
      print(map.size());
      const set = new Set<i32>();
      set.add(3);
      set.add(3);
      print(set.size());
      print(set.delete(3));
      const handles = new Map<string, Resource>();
      handles.set("file", new Resource());
      print(handles.delete("file"));
      print(set.delete(3));
      try {
        print(map.get("key"));
        print(map.take("key"));
        map.get("key");
      } catch (error: MissingKeyError) { print(error.message); }
    }`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "1\n1\ntrue\ntrue\nfalse\nnew\nnew\nKey is absent from the map\n");
});

test("file seeking overwrites bytes and sync reports closed files", t => {
  const result = run(t, `
    import { File } from "std:file";
    import { FsError, fs } from "std:fs";
    import { bytes } from "std:bytes";
    function main(): void {
      try {
        const file = File.openWrite("sample.bin");
        file.write(bytes.fromString("abc"));
        file.seek(1);
        file.write(bytes.fromString("x"));
        file.flush();
        file.sync();
        file.close();
        print(fs.readFileSync("sample.bin", "utf8"));
        file.sync();
      } catch (error: FsError) { print(error.operation); print(error.path); }
    }`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "axc\nsync\nsample.bin\n");
});

test("Promise.timeout forwards typed errors and owned results and cancels pending tasks", t => {
  const result = run(t, `
    import { Time, TimeoutError } from "std:time";
    class Rejected extends Exception {}
    async function fast(): string { return "ready"; }
    async function rejected(): string throws Rejected { throw new Rejected("child error"); }
    async function slow(): void {
      await Time.sleep(1000);
      print("still running");
    }
    async function main(): void {
      try {
        const value = await Promise.timeout(fast(), 200);
        print(value);
        try { await Promise.timeout(rejected(), 200); }
        catch (error: Rejected) { print(error.message); }
      } catch (error: TimeoutError) { print("unexpected timeout"); }
      try {
        const pending = slow();
        await Promise.timeout(move pending, 1);
      } catch (error: TimeoutError) { print(error.message); }
    }`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "ready\nchild error\nPromise deadline exceeded\n");
  const rejected = run(t, `
    async function fast(): void {}
    async function main(): void { await Promise.timeout(fast(), 20); }
  `, "check");
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /checked exception TimeoutError/);
});
