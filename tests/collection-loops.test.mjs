import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function compile(t, source, command = "run") {
  const dir = mkdtempSync(join(tmpdir(), "paper-collection-loops-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "main.paper");
  writeFileSync(file, source);
  const args = command === "run" ? ["-O2"] : [];
  const result = spawnSync(process.execPath, [cli, command, file, ...args], {
    cwd: dir, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("for of visits elements and for in visits the initial range of indices", t => {
  const result = compile(t, `
    class Index { value: i32; }
    function values(): i32[] {
      print("once");
      const data: i32[] = [10, 20, 30, 40];
      return move data;
    }
    function main(): void {
      const fixed = [1, 2, 3];
      for (let item: i32 of fixed) {
        item++;
        print(item);
      }
      const item = 77;
      for (const item of values()) {
        if (item == 20) continue;
        if (item == 40) break;
        print(item);
      }
      print(item);
      const data: i32[] = [1, 2];
      for (const index: usize in data) {
        data.push(9);
        print(index);
      }
      print(data.length);
      const empty: i32[] = [];
      for (const item of empty) print(item);
      for (const index in empty) print(index);
      for (let of = 0; of < 2; of++) print(of);
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n3\n4\nonce\n10\n30\n77\n0\n1\n4\n0\n1\n");
});

test("Object keys are sorted and string iteration follows byte indexing", t => {
  const result = compile(t, `
    function record() {
      print("keys");
      return { zebra: 1, apple: "first" };
    }
    function main(): void {
      for (const key: string in record()) print(key);
      for (const index in "é") print(index);
      for (const byte: u8 of "é") print(byte);
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "keys\napple\nzebra\n0\n1\n195\n169\n");
});

test("managed iteration borrows elements and releases owned temporaries on every exit", t => {
  const result = compile(t, `
    class Stop extends Exception {}
    class Item { text: string; drop(): void { print("drop " + this.text); } }
    function pair(first: string, second: string): Item[] {
      const items: Item[] = [new Item(copy first), new Item(copy second)];
      return move items;
    }
    function early(): void {
      for (const item of pair("a", "b")) {
        print(item.text);
        return;
      }
    }
    function main(): void {
      early();
      const names: string[] = [];
      for (const item of pair("c", "d")) {
        names.push(copy item.text);
        break;
      }
      print(names[0]);
      try {
        for (const item of pair("e", "f")) throw new Stop(copy item.text);
      } catch (error: Stop) {
        print(error.message);
      }
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "a\ndrop b\ndrop a\ndrop d\ndrop c\nc\ndrop f\ndrop e\ne\n");
});

test("async iteration preserves its index across suspension and continue", t => {
  const result = compile(t, `
    async function pause(): void {}
    async function values(): i32[] {
      const data: i32[] = [1, 2, 3];
      return move data;
    }
    async function main(): void {
      for (const value of await values()) {
        await pause();
        if (value == 1) continue;
        print(value);
      }
      for (const index in await values()) {
        await pause();
        print(index);
      }
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n3\n0\n1\n2\n");
});

test("collection loops enforce receiver types, binding scope and borrow safety", t => {
  const invalid = [
    ["function main(): void { for (const value of { a: 1 }) print(value); }", /for of requires an array or string/],
    ["function main(): void { for (const key in 42) print(key); }", /for in requires an array, string or fixed-shape Object/],
    ["function main(): void { for (const value: string of [1]) print(value); }", /expression has an incompatible type/],
    ["function main(): void { for (const value of [1]) print(value); print(value); }", /unknown value/],
    ["function main(): void { const xs: i32[] = [1]; for (const value of xs) xs.push(value); }", /conflicting access while a borrow is live/],
    ["function main(): void { const xs: string[] = [\"a\"]; for (const value of xs) print(move value); }", /move requires an owning local/],
    ["async function pause(): void {} async function main(): void { const xs: i32[] = [1]; for (const value of xs) { await pause(); print(value); } }", /a live borrow cannot cross await/],
  ];
  for (const [source, diagnostic] of invalid) {
    const result = compile(t, source, "check");
    assert.equal(result.status, 1, source);
    assert.match(result.stderr, diagnostic, source);
  }
});
