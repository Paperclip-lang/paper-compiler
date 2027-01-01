import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function project(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "paper-decomposition-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "main.paper");
  writeFileSync(file, body);
  return (command, ...args) => {
    const result = spawnSync(process.execPath, [cli, command, file, ...args], {
      cwd: dir, encoding: "utf8", timeout: 30_000,
    });
    if (result.error) throw result.error;
    result.stdout = result.stdout.replaceAll("\r\n", "\n");
    return result;
  };
}

test("array slicing and spread preserve checked bounds and source order", t => {
  const paper = project(t, `
    function bound(value: i32): i32 { print(value); return value; }
    function main(): void {
      const source = [1, 2, 3, 4];
      const [first, second, third, ...tail] = [0, ...source[bound(0):bound(2)], ...source[3:]];
      print(first);
      print(second);
      print(third);
      print(tail[0]);
      const piece = source[:2];
      print(piece.length);
      const empty = source[4:4];
      print(empty.length);
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\n2\n0\n1\n2\n4\n2\n0\n");
  const hir = paper("emit-ir", "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  JSON.parse(hir.stdout);
  assert.match(hir.stdout, /"kind":"array.spread"/);
  assert.match(hir.stdout, /"name":"<pattern source>"/);
});

test("moving arrays and objects transfers each owned field once", t => {
  const paper = project(t, `
    class Resource { id: i32; drop(): void { print(this.id); } }
    function main(): void {
      const records: Resource[] = [new Resource(1), new Resource(2)];
      const [first, ...tail] = move records;
      const merged = [move ...tail, new Resource(3)];
      print(merged[0].id);
      const object = { one: move first, four: new Resource(4) };
      const shaped = { move ...object, more: 5 };
      const { more, ...rest } = move shaped;
      print(more);
      print(rest.one.id);
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n5\n1\n4\n1\n3\n2\n");
});

test("Object.keys sorts by name and object spread evaluates inputs once", t => {
  const paper = project(t, `
    function source(): auto { print("once"); return { z: "end", a: 10 }; }
    function main(): void {
      const input = { z: "last", a: 1 };
      const keys = Object.keys(input);
      print(keys[0]); print(keys[1]);
      const other = { a: 2, z: "first" };
      print(Object.keys(other)[0]);
      const { z: word, ...rest } = { copy ...source(), ready: true };
      print(word); print(rest.a); print(rest.ready);
      const names: string[] = ["one", "two"];
      const either = [copy ...names[:1], "three"];
      print(either[0]); print(names[1]);
    }
  `);
  const result = paper("run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "a\nz\na\nonce\nend\n10\ntrue\none\ntwo\n");
});

test("decomposition rejects invalid ownership, keys, and ranges", t => {
  const cases = [
    ['const a: string[] = ["one"]; const b = [...a];', /managed elements require/],
    ['const a = { name: "one" }; const b = { ...a };', /managed fields require/],
    ['const a = { name: 1 }; const b = { ...a, name: 2 };', /duplicate field initializer/],
    ['const a = { name: 1 }; const { unknown } = a;', /unknown field/],
    ['const a = [1, 2]; const [x, y, z] = a;', /longer than its source/],
    ['const a: i32[] = [1]; const b = [move ...a]; print(a.length);', /already moved/],
    ['const a: i32[] = [1]; const b = [move ...a[:1]];', /requires a whole array/],
    ['const a: i32[] = [1]; const [x, ...rest] = a; print(rest.length); const b = [...rest, true];',
      /incompatible element type/],
    ['let value = { name: "before" }; const { name } = value; value = { name: "after" }; print(name);',
      /borrow|access/i],
  ];
  for (const [body, diagnostic] of cases) {
    const result = project(t, `function main(): void { ${body} }`)("check");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, diagnostic, body);
  }
  const reversed = project(t, "function main(): void { const a = [1, 2]; const value = a[2:1]; }")("run");
  assert.equal(reversed.status, 1);
  assert.match(reversed.stderr, /runtime error: invalid array slice range/);
});

test("move spread transfers task array obligations to the combined array", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    async function result(value: i32): i32 { return value; }
    async function checked(): i32 throws Fail { return 3; }
    async function main(): void {
      try {
        const tasks = [result(1), result(2)];
        const values = await Promise.all([move ...tasks, checked()]);
        print(values[0]); print(values[1]); print(values[2]);
      } catch (error: Fail) { print(error.message); }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n3\n");

  const copy = project(t, `
    async function save(): void {}
    async function main(): void { const tasks = [save()]; cancel([copy ...tasks]); }
  `)("check");
  assert.equal(copy.status, 1);
  assert.match(copy.stderr, /task arrays require move/);
});

test("decomposition cleans up on a checked failure and supports owned async bindings", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    class Resource {
      id: i32;
      clone(): Resource { return new Resource(this.id); }
      drop(): void { print(this.id); }
    }
    function fail(): i32 throws Fail { throw new Fail("range"); }
    function source(): Resource[] { return [new Resource(10), new Resource(11)]; }
    async function fetch(): string[] { return ["owned", "value"]; }
    async function main(): void {
      try {
        const values = [new Resource(12), copy ...source()[0:fail()]];
        print(values.length);
      } catch (error: Fail) { print(error.message); }
      const [first, ...rest] = await fetch();
      await yieldNow();
      print(first);
      print(rest[0]);
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\n10\n12\nrange\nowned\nvalue\n");
});
