import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function project(t, main, library) {
  const dir = mkdtempSync(join(tmpdir(), "paper-generics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "main.paper");
  writeFileSync(source, main);
  if (library) writeFileSync(join(dir, "library.paper"), library);
  return (command, ...args) => {
    const result = spawnSync(process.execPath, [cli, command, source, ...args], {
      cwd: dir, encoding: "utf8", timeout: 30_000,
    });
    if (result.error) throw result.error;
    return result;
  };
}

test("generic functions and classes specialize scalar and owned class values across imports", t => {
  const paper = project(t, `
    import { Box as Container, box, unbox } from "./library";
    class Item { label: string; drop(): void { print(this.label); } }
    class Outer<T> { a: i32; boxed: Container<T>; z: i32; }
    function sum(first: i32, item: Outer<bool>, last: i32): i32 {
      if (item.boxed.get()) return first + item.a + item.z + last;
      return 0;
    }
    function first<T>(values: T[]): T { return copy values[0]; }
    function requireSame<T>(first: T, second: T): T { return copy second; }
    function apply<T, U>(value: T, call: (T) => U): U { return call(value); }
    function toText(value: i32): string {
      if (value == 9) return "value 9";
      return "other";
    }
    function main(): void {
      const numbers: Container<u32> = box<u32>(31);
      print(requireSame(unbox(numbers), 32));
      const text = new Container("hello");
      print(text.get());
      const nested = new Container<Container<string>>(box("nested"));
      print(unbox(nested.value));
      const values: string[] = ["first", "second"];
      print(first(values));
      print(apply(9, toText));
      const pack: (move string) => Container<string> = box<string>;
      const packed = pack("packed");
      print(unbox(packed));
      const custom = box(new Item("released"));
      print(custom.value.label);
      const outer = new Outer(1, new Container(true), 2);
      print(sum(3, outer, 4));
    }
  `, `
    export class Box<T> {
      value: T;
      get(): T {
        const get = (): T => copy this.value;
        return get();
      }
    }
    export function box<T>(value: move T): Box<T> { return new Box<T>(move value); }
    export function unbox<T>(box: Box<T>): T { return box.get(); }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "32\nhello\nnested\nfirst\nvalue 9\npacked\nreleased\n10\nreleased\n");
});

test("extends constraints use declared class and interface inheritance", t => {
  const paper = project(t, `
    interface Named { name(): string; }
    interface Described extends Named {}
    class Base implements Described {
      label: string;
      name(): string { return copy this.label; }
    }
    class Child extends Base {}
    class Holder<T extends Named> {
      value: T;
      constructor(value: move T) { this.value = move value; }
      get(): string { return this.value.name(); }
    }
    class ChildHolder<T extends Named> extends Holder<T> {}
    function label<T extends Base>(item: T): string { return item.name(); }
    function main(): void {
      const child = new Child("hello");
      print(label(child));
      const holder = new Holder(move child);
      print(holder.get());
      const inherited = new ChildHolder<Child>(new Child("inherited"));
      print(inherited.get());
    }
  `);
  const result = paper("run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "hello\nhello\ninherited\n");
});

test("generic diagnostics cover constraints, inference, and task ownership", t => {
  const cases = [
    ["function cast<T extends Base>(value: T): void {}", "cast(42);", /does not satisfy its extends constraint/],
    ["class Box<T extends Base> { value: T; }", "const value = new Box<i32>(5);", /does not satisfy its extends constraint/],
    ["function get<T>(): void {}", "get();", /cannot infer a type argument/],
    ["function get<T>(value: T): void {}", "get<i32, string>(3);", /wrong number of type arguments/],
    ["function forget<T>(value: move T): void {}", "const task = save(); forget(move task);", /task must be awaited/],
    ['class Resource { drop(): void { print("drop"); } } pure function forget<T>(value: move T): void {}',
      "forget(new Resource());", /pure.*effect|effect.*pure/i],
    ["class Box<T> { value: T; }", "const value = new Box<Promise<void>>(save());", /handles cannot be stored in fields/],
  ];
  for (const [declaration, body, diagnostic] of cases) {
    const paper = project(t, `
      class Base {}
      async function save(): void {}
      ${declaration}
      async function main(): void { ${body} }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, diagnostic, body);
  }
});

test("generic async calls infer the value and checked exception of an owned promise", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    async function relay<T, E extends Exception>(task: move Promise<T, E>): T throws E {
      return await task;
    }
    async function load(fail: bool): i32 throws Fail {
      if (fail) throw new Fail("failed");
      return 42;
    }
    async function main(): void {
      try {
        const answer = await relay(load(false));
        print(answer);
        await relay(load(true));
      } catch (error: Fail) { print(error.message); }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "42\nfailed\n");
});
