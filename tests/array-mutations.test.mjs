import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function project(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "paper-array-mutations-"));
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

test("dynamic arrays insert and remove in order, preserving receiver and argument evaluation", t => {
  const paper = project(t, `
    function arg(value: i32): i32 { print(value); return value; }
    function main(): void {
      const values: i32[] = [2, 4];
      values.unshift(1);
      values.insert(arg(2), arg(3));
      values.insert(values.length, 5);
      print(values.shift());
      print(values.pop());
      print(values.removeAt(1));
      print(values[0]);
      print(values[1]);
      print(values.length);
      values.pop();
      values.shift();
      values.unshift(10);
      print(values.pop());
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n3\n1\n5\n3\n2\n4\n2\n10\n");
});

test("managed array removal transfers one owner and releases each resource exactly once", t => {
  const paper = project(t, `
    class Resource { id: i32; drop(): void { print(this.id); } }
    function main(): void {
      const items: Resource[] = [new Resource(2), new Resource(4)];
      const first = new Resource(1);
      items.unshift(move first);
      items.insert(2, new Resource(3));
      {
        const owner = items.shift();
        print(owner.id + 10);
      }
      items.pop();
      const middle = items.removeAt(1);
      items.push(move middle);
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\n1\n4\n3\n2\n");
});

test("array insertion and removal shift overlapping spans across tiered memory pages", t => {
  const paper = project(t, `
    function main(): void {
      const tier = new TieredMemory(65536);
      memory (tier) {
        const values: i32[] = [];
        for (let i = 0; i < 3000; i++) values.push(i);
        values.insert(731, -1);
        print(values[731]);
        print(values[2049]);
        print(values.removeAt(731));
        print(values.shift());
        print(values[2047]);
        values.unshift(-2);
        print(values[0]);
        print(values[2048]);
        print(values.pop());
        print(values.length);
      }
      print(memoryLogical(tier));
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "-1\n2048\n-1\n0\n2048\n-2\n2048\n2999\n2999\n0\n");
});

test("task array mutations preserve task obligations and checked exception types", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    async function report(id: i32): void { print(id); }
    async function fail(): void throws Fail { throw new Fail("failed"); }
    async function main(): void {
      const tasks: Promise<void, Fail>[] = [];
      tasks.unshift(report(1));
      tasks.insert(1, fail());
      tasks.push(report(2));
      const removed = tasks.removeAt(1);
      const last = tasks.pop();
      const first = tasks.shift();
      cancel(tasks);
      try { await removed; } catch (error: Fail) { print(error.message); }
      try { await first; } catch (error: Fail) { print("unexpected"); }
      try { await last; } catch (error: Fail) { print("unexpected"); }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\nfailed\n");
  const ignored = project(t, `
    async function save(): void {}
    async function main(): void {
      const tasks = [save()];
      tasks.pop();
      cancel(tasks);
    }
  `)("check");
  assert.equal(ignored.status, 1);
  assert.match(ignored.stderr, /task result must be stored/);
});

test("mutations check fixed sizes, bounds, live borrows, and managed ownership", t => {
  const checks = [
    ["const values = [1, 2]; values.pop();", /requires a dynamic array/],
    ['const values: string[] = ["a"]; const old = values[0]; values.shift(); print(old);', /conflicting access/],
    ['const values: string[] = []; const name = "a"; values.insert(0, name);', /ownership transfer/],
    ['const values: i32[] = [1]; values.removeAt(true);', /index must be an integer/],
    ['const values: string[] = ["a"]; const arena = new ArenaMemory(); memory (arena) { values.pop(); }',
      /element ownership crosses memory domains/],
  ];
  for (const [body, diagnostic] of checks) {
    const result = project(t, `function main(): void { ${body} }`)("check");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, diagnostic, body);
  }
  for (const [values, call] of [["[]", "pop()"], ["[]", "shift()"], ["[1]", "insert(2, 3)"], ["[1]", "removeAt(-1)"]]) {
    const result = project(t, `function main(): void { const values: i32[] = ${values}; values.${call}; }`)("run");
    assert.equal(result.status, 1, call);
    assert.match(result.stderr, /runtime error: array index out of bounds/, call);
  }
});
