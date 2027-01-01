import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function project(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "paper-properties-"));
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

test("properties evaluate their receiver and value once and propagate checked errors", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    class Counter {
      value: i32;
      get count(): i32 throws Fail {
        if (this.value < 0) throw new Fail("getter");
        print("get");
        return this.value;
      }
      set count(nextValue: i32) throws Fail {
        print("set");
        if (nextValue < 0) throw new Fail("setter");
        this.value = nextValue;
      }
    }
    function receiver(): Counter { print("receiver"); return new Counter(0); }
    function value(): i32 { print("value"); return 3; }
    function main(): void {
      const counter = new Counter(1);
      try {
        receiver().count = value();
        (counter.count) = counter.count + 1;
        print(counter.count);
        counter.count = -1;
      } catch (error: Fail) { print(error.message); }
      try {
        const negative = new Counter(-1);
        print(negative.count);
      } catch (error: Fail) { print(error.message); }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "receiver\nvalue\nset\nget\nset\nget\n2\nset\nsetter\ngetter\n");
  const hir = paper("emit-ir", "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  JSON.parse(hir.stdout);
  assert.match(hir.stdout, /"accessor":"get"/);
  assert.match(hir.stdout, /"accessor":"set"/);
});

test("managed properties obey ownership and release failed setter inputs", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    class Resource {
      id: i32;
      clone(): Resource { return new Resource(this.id); }
      drop(): void { print(this.id); }
    }
    class Slot {
      private stored: Resource;
      constructor(value: move Resource) { this.stored = move value; }
      get content(): Resource { return copy this.stored; }
      set content(value: move Resource) throws Fail {
        if (value.id == 3) throw new Fail("rejected");
        this.stored = move value;
      }
    }
    function main(): void {
      const slot = new Slot(new Resource(1));
      try {
        const old = slot.content;
        const update = new Resource(2);
        slot.content = move update;
        slot.content = new Resource(3);
      } catch (error: Fail) { print(error.message); }
    }
  `);
  const result = paper("run", "-O0");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n3\n1\nrejected\n2\n");
});

test("properties support class inheritance, super, and generic class instances", t => {
  const paper = project(t, `
    class Counter {
      protected value: i32;
      constructor(value: i32) { this.value = value; }
      get count(): i32 { return this.value; }
      set count(value: i32) { this.value = value; }
    }
    class Bounded extends Counter {
      override get count(): i32 { return super.count; }
      override set count(value: i32) {
        if (value < 5) super.count = value;
      }
    }
    class Box<T> {
      stored: T;
      get value(): T { return copy this.stored; }
      set value(value: move T) { this.stored = move value; }
      get(): T { return this.value; }
    }
    function bump(counter: Counter): void { counter.count = counter.count + 1; }
    function main(): void {
      const counter = new Bounded(3);
      bump(counter);
      bump(counter);
      print(counter.count);
      const box = new Box("before");
      box.value = "after";
      print(box.get());
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4\nafter\n");
});

test("accessors check visibility, signatures, checked errors, and exclusive writes", t => {
  const cases = [
    ["get item(): string { return copy this.stored; }", 'value.item = "new";', /no setter/],
    ["set item(next: move string) { this.stored = move next; }", "print(value.item);", /no getter/],
    ["private get item(): string { return copy this.stored; }", "print(value.item);", /private member/],
    ["get item(): string { return copy this.stored; } private set item(next: move string) { this.stored = move next; }",
      'value.item = "new";', /private member/],
    ["set item(next: move string) { this.stored = move next; }", 'const name = "new"; value.item = name;', /ownership transfer/],
    ["set item(next: move string) { this.stored = move next; }", 'const name = "new"; value.item = move name; print(name);', /already moved/],
    ["get item(): string { return this.stored; }", "print(value.item);", /ownership transfer/],
    ["set item(next: string) { this.stored = copy next; }", "value.item = value.stored;", /conflicting access/],
    ["set item(next: move string) { this.stored = move next; }", 'const old = value.stored; value.item = "new"; print(old);', /conflicting access/],
    ["get item(x: i32): i32 { return x; }", "", /getter takes no parameters/],
    ["get item() { return 1; }", "", /getter requires an explicit non-void result type/],
    ["set item() {}", "", /setter takes exactly one/],
    ["set item(x: i32) {} set item(x: string) {}", "", /duplicate property accessor/],
    ["get item(): i32 { return 1; } set item(x: string) {}", "", /getter result and setter value must have the same type/],
    ["get item(): i32 { return 1; } item(): i32 { return 2; }", "", /property name conflicts with a method/],
    ["get item(): i32 { return 1; } set item(x: i32) {}", "value.item += 1;", /requires plain =/],
    ['get item(): i32 throws Fail { throw new Fail("failed"); }', "print(value.item);", /checked exception Fail/],
    ['set item(next: i32) throws Fail { throw new Fail("failed"); }', "value.item = 1;", /checked exception Fail/],
  ];
  for (const [member, body, diagnostic] of cases) {
    const result = project(t, `
      class Fail extends Exception {}
      class Value { stored: string; ${member} }
      function main(): void { const value = new Value("initial"); ${body} }
    `)("check");
    assert.equal(result.status, 1, member + body);
    assert.match(result.stderr, diagnostic, member + body);
  }
});

test("getter and setter visibility are checked separately", t => {
  const paper = project(t, `
    class Value {
      stored: i32;
      private get current(): i32 { return this.stored; }
      set current(value: i32) { this.stored = value; }
      get snapshot(): i32 { return this.current; }
    }
    function main(): void {
      const value = new Value(1);
      value.current = 7;
      print(value.snapshot);
    }
  `);
  const result = paper("run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "7\n");
});

test("overriding a setter preserves its checked and ownership contracts", t => {
  const cases = [
    ["override set item(value: string) {}", /ownership differs from inherited signature/],
    ["override set item(value: move string) throws Fail {}", /exception outside the inherited contract/],
    ["set item(value: i32) {}", /setter value type differs from inherited property/],
  ];
  for (const [member, diagnostic] of cases) {
    const result = project(t, `
      class Fail extends Exception {}
      class Base { set item(value: move string) {} }
      class Child extends Base { ${member} }
      function main(): void {}
    `)("check");
    assert.equal(result.status, 1, member);
    assert.match(result.stderr, diagnostic, member);
  }
});
