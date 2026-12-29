import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-functions-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command, ...options) {
  const file = join(dir, name + ".paper");
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, file, ...options],
    { cwd: root, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

const callbacks = `
  import { twice } from "./helpers";

  function apply(f: (value: i32) => i32, value: i32): i32 { return f(value); }

  function select(double: bool): (i32) => i32 {
    if (double) return twice;
    return function (value) { return value + 1; };
  }

  function main(): void {
    let f = select(true);
    print(f(5));
    f = (value: i32): i32 => { return value - 1; };
    print(apply(f, 5));
    print(apply(value => value + 2, 5));
    print(select(false)(5));
    print(((value: i32) => value * 3)(5));
    const show = () => print(8);
    show();
  }`;

test("function expressions, arrows and imported functions are typed callable values", () => {
  writeFileSync(join(dir, "helpers.paper"), "export function twice(n: i32): i32 { return n * 2; }");
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("callbacks", callbacks, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "10\n4\n7\n6\n15\n8\n");
  }
  for (const stage of ["hir", "mir"]) {
    const result = paper("callbacks", callbacks, "emit-ir", "--stage", stage);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
    assert.match(result.stdout, /"kind":"function.value"/);
    assert.match(result.stdout, /"kind":"call.indirect"/);
    assert.match(result.stdout, /"name":"<anonymous>"/);
  }
});

test("indirect calls preserve argument ownership, order and the ambient domain", () => {
  const source = `
    function apply(f: (move value: string) => string, move value: string): string {
      return f(move value);
    }
    function target(): (string) => usize {
      print(1);
      return (text: string) => text.length;
    }
    function input(): string {
      print(2);
      return "abc";
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const trim = (move text: string) => text.trim();
        print(apply(trim, "  text  "));
        print(target()(input()));
      }
      print(memoryLogical(storage));
    }`;
  const run = paper("domain", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "text\n1\n2\n3\n0\n");
});

test("indirect calls reject incompatible types, escaping locals and forbidden effects", () => {
  const invalid = [
    ["capture", `function main(): void {
        const bias = 1;
        const f = (n: i32) => n + bias;
        print(f(3));
      }`, /cannot capture outer locals/],
    ["arity", `function main(): void { const f = (n: i32) => n; f(); }`, /wrong number of function arguments/],
    ["signature", `function main(): void { const f: (i32) => i32 = (n: bool) => 0; }`, /incompatible type/],
    ["effect", `pure function invoke(f: (i32) => void): void { f(1); }
      function main(): void { invoke((n: i32) => print(n)); }`, /pure.+io|io.+pure/i],
    ["ownership", `function main(): void {
        const f = (move s: string) => s.length;
        const text = "sample";
        print(f(text));
      }`, /ownership transfer requires an owned value/],
  ];
  for (const [name, source, message] of invalid) {
    const result = paper(name, source, "check");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
});

test("callback access summaries propagate through a wrapper", () => {
  const wrapper = `
    class Cell { value: i32; }
    function invoke(f: (Cell) => i32, cell: Cell): i32 { return f(cell); }
    function main(): void {
      const cell = new Cell(4);
      const view = cell;
      const read = (item: Cell) => item.value;
      print(invoke(read, view));
    }`;
  const run = paper("readonly", wrapper, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "4\n");

  const write = wrapper.replace("print(invoke(read, view));", `
    const update = (item: Cell) => { item.value = 6; return item.value; };
    print(invoke(read, view));
  `);
  const result = paper("exclusive", write, "check");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /read-only alias cannot supply exclusive access/);
});
