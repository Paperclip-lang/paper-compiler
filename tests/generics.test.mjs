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

test("generic extensions infer receiver and callback types and accept explicit arguments", t => {
  const paper = project(t, `
    import { Box } from "./library";
    import extension { count, boxCount as count, scalarCount as count, map, filter } from "./library";
    class Relay {
      pass(items: string[]): string[] { return copy items; }
    }
    function main(): void {
      const values: i32[] = [1, 2, 3];
      print(values.count());
      print((7).count());
      const boxed = new Box(42);
      print(boxed.count());
      const doubled = values.map(x => x * 2);
      print(doubled[2]);
      const filtered = doubled.filter(x => x > 2);
      print(filtered.count());
      const relay = new Relay();
      const labels = relay.pass(values.map<i32, string>(x => "item"));
      print(labels[0]);
      const mapped = labels.map(x => x.length);
      print(mapped[2]);
    }
  `, `
    export class Box<T> { value: T; }
    export function count<T>(values: T[]): usize { return values.length; }
    export function boxCount<T>(box: Box<T>): i32 { return 1; }
    export function scalarCount(value: i32): i32 { return 1; }
    export function map<T,U>(values: T[], callback: (T) => U): U[] {
      const result: U[] = [];
      for (let i: usize = 0; i < values.length; i++) result.push(callback(values[i]));
      return move result;
    }
    export function filter<T>(values: T[], test: (T) => bool): T[] {
      const result: T[] = [];
      for (let i: usize = 0; i < values.length; i++) {
        if (test(values[i])) result.push(copy values[i]);
      }
      return move result;
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "3\n1\n1\n6\n2\nitem\n4\n");
});

test("wildcard extensions import eligible exports and deduplicate explicit imports", t => {
  const library = `
    export class Box<T> { value: T; }
    export function count<T>(values: T[]): usize { return values.length; }
    export function add(value: i32, amount: i32): i32 { return value + amount; }
    export function fallback<T, U>(values: T[], value: U): U { return copy value; }
    export function trim(value: string): string { return "extension"; }
    export function marker(): i32 { return 7; }
    export function empty<T>(): i32 { return 0; }
    export function alternate<T>(values: T[]): usize { return 0; }
    function hidden(value: i32): i32 { return value; }
  `;
  const paper = project(t, `
    import { Box } from "./library";
    import extension * from "./library";
    import extension { count, add, add as plus } from "./library";
    class Relay { pass(value: usize): usize { return value; } }
    function main(): void {
      const box = new Box(4);
      const values: i32[] = [box.value, 5];
      print(values.count());
      print(box.value.add(2));
      print(box.value.plus(3));
      print(new Relay().pass(values.fallback<i32, usize>(2)));
      print(" b ".trim());
    }
  `, library);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "2\n6\n7\n2\nb\n");

  const cases = [
    ["", "(1).hidden();", /expected a field/],
    ["", "(1).marker();", /expected a field/],
    ["", "(1).empty<i32>();", /expected a field/],
    ["", "const value: i32[] = []; count(value);", /unknown function/],
    ["", "const box = new Box(1);", /unknown or unsupported type/],
    ['import extension { alternate as count } from "./library";',
      "const value: i32[] = []; value.count();", /ambiguous extension method/],
  ];
  for (const [imports, body, diagnostic] of cases) {
    const invalid = project(t, `
      import extension * from "./library";
      ${imports}
      function main(): void { ${body} }
    `, library)("check");
    assert.equal(invalid.status, 1, body);
    assert.match(invalid.stderr, diagnostic, body);
  }
});

test("wildcard extensions do not leak into imported modules", t => {
  const result = project(t, `
    import extension * from "./library";
    import { outside } from "./library";
    function main(): void { outside(); }
  `, `
    export function decorate(value: string): string { return value + "!"; }
    export function outside(): void { print("a".decorate()); }
  `)("check");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /library\.paper:\d+:\d+: error: unknown string member/);
});

test("generic extension errors show the resource type and the chain of instantiation sites", t => {
  const result = project(t, [
    'import extension * from "./library";',
    'class Tag { id: i32; drop(): void {} }',
    'function main(): void {',
    '  const tags: Tag[] = [new Tag(1)];',
    '  tags.filter(tag => true);',
    '}',
  ].join("\n"), [
    'function cloneItem<Item>(item: Item): Item { return copy item; }',
    'export function filter<T>(values: T[], test: (T) => bool): T[] {',
    '  const result: T[] = [];',
    '  for (const value of values) {',
    '    if (test(value)) result.push(cloneItem(value));',
    '  }',
    '  return move result;',
    '}',
  ].join("\n"))("check");
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.stderr.trim().split(/\r?\n/).map(line => line.replace(/^.*?(?=(?:library|main)\.paper:)/, "")), [
    "library.paper:1:53: error: cannot copy a class with drop: 'Tag' requires its own public clone(): Tag",
    "library.paper:5:34: note: while specializing cloneItem (Item = Tag)",
    "main.paper:5:8: note: while specializing filter (T = Tag)",
  ]);
});

test("a completed specialization does not add context to an unrelated error", t => {
  const result = project(t, `
    function identity<T>(value: T): T { return copy value; }
    function main(): void {
      print(identity(1));
      print(missing);
    }
  `)("check");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /unknown value/);
  assert.doesNotMatch(result.stderr, /while specializing/);
});

test("generic extensions preserve move receivers, checked errors and effect contracts", t => {
  const library = `
    export class Empty extends Exception {}
    export function take<T>(values: move T[]): T throws Empty {
      if (values.length == 0) throw new Empty("empty");
      return values.pop();
    }
    export function announce<T>(values: T[]): void { print(values.length); }
  `;
  const paper = project(t, `
    import { Empty } from "./library";
    import extension { take } from "./library";
    function main(): void {
      try {
        const values: string[] = ["value"];
        print((move values).take());
        const empty: i32[] = [];
        (move empty).take();
      } catch (error: Empty) { print(error.message); }
    }
  `, library);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "value\nempty\n");

  const cases = [
    ["function main(): void { const values: i32[] = []; values.take(); }", /ownership transfer/],
    ["function main(): void { const values: i32[] = []; (move values).take(); }", /checked exception Empty/],
    ["pure function report(values: i32[]): void { values.announce(); } function main(): void {}", /pure.*io/],
  ];
  for (const [body, diagnostic] of cases) {
    const invalid = project(t, `import extension { take, announce } from "./library"; ${body}`, library)("check");
    assert.equal(invalid.status, 1, body);
    assert.match(invalid.stderr, diagnostic, body);
  }
});

test("generic extension imports check exports, bounds, receiver types and ambiguity", t => {
  const library = `
    export class Base {}
    export class Box<T> { value: T; }
    export function count<T>(values: T[]): usize { return values.length; }
    export function second<T>(values: T[]): usize { return values.length; }
    export function constrained<T extends Base>(item: T): i32 { return 1; }
    export function noReceiver<T>(): i32 { return 1; }
    function hidden<T>(item: T): i32 { return 1; }
  `;
  const cases = [
    ["Box", "", /require an exported Paper function/],
    ["hidden", "", /require an exported Paper function/],
    ["noReceiver", "", /need a receiver parameter/],
    ["count", "const values = [1, 2]; values.count();", /no generic extension matches this receiver type/],
    ["count", "const values: i32[] = []; values.count<i32, string>();", /wrong number of type arguments/],
    ["count, second as count", "const values: i32[] = []; values.count();", /ambiguous extension method/],
    ["constrained", "(3).constrained();", /does not satisfy its extends constraint/],
  ];
  for (const [entries, body, diagnostic] of cases) {
    const paper = project(t, `
      import extension { ${entries} } from "./library";
      function main(): void { ${body} }
    `, library);
    const result = paper("check");
    assert.equal(result.status, 1, entries);
    assert.match(result.stderr, diagnostic, entries);
  }
  const valid = project(t, `
    import { Base } from "./library";
    import extension { constrained } from "./library";
    class Child extends Base {}
    function main(): void { print(new Child().constrained()); }
  `, library)("run");
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.replaceAll("\r\n", "\n"), "1\n");
});

test("generic extensions can take ownership of task array receivers", t => {
  const paper = project(t, `
    import extension { firstTask } from "./library";
    async function answer(): i32 { return 42; }
    async function main(): void {
      const tasks = [answer(), answer()];
      const value = await (move tasks).firstTask();
      print(value);
    }
  `, `
    export function firstTask<T>(tasks: move Promise<T>[]): Promise<T> {
      const task = tasks.shift();
      cancel(tasks);
      return move task;
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "42\n");
});

test("generic functions and classes specialize scalar and owned class values across imports", t => {
  const paper = project(t, `
    import { Box as Container, box, unbox } from "./library";
    class Item {
      label: string;
      clone(): Item { return new Item(copy this.label); }
      drop(): void { print(this.label); }
    }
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
