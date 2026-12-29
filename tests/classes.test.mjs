import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-classes-"));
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

const hierarchy = `
  export interface Value { value(): i32; }
  export interface Setter extends Value { set(value: i32): void; }
  export class Base {
    label: string;
    n: i32;
    value(): i32 { return 7; }
    current(): i32 { return this.n; }
    set(value: i32): void { this.n = value; }
    set(value: bool): void { if (value) this.n = 100; }
    drop(): void { print(this.label); }
  }
`;

test("methods overload by argument count and type, with base methods and super", () => {
  const cwd = join(dir, "methods");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "base.paper"), hierarchy);
  const source = `
    import { Base, Setter } from "./base";
    class Child extends Base implements Setter {
      width: i64;
      override value(): i32 { return super.value() + 1; }
      current(extra: i32) { return this.current() + extra; }
      set(value: i64): void { this.width = value; }
      size(value: u64): u64 { return value; }
      size(value: bool): u64 { return 0; }
      drop(): void { print(this.width); }
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const c = new Child("hello", 2, 4);
        print(c.current(1));
        print(c.value());
        c.set(5);
        print(c.n);
        c.set(true);
        print(c.n);
        c.set(9 as i64);
        const cloned = copy c;
        print(cloned.width);
        print(cloned.size(18446744073709551615));
        print(c.current(c.current(2)));
      }
      print(memoryLogical(storage));
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("methods", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "3\n8\n5\n100\n9\n18446744073709551615\n202\n9\nhello\n9\nhello\n0\n");
  }
  for (const stage of ["hir", "mir"]) {
    const run = paper("methods", source, "emit-ir", "--stage", stage);
    assert.equal(run.status, 0, run.stderr);
    const ir = JSON.parse(run.stdout);
    const inherited = ir.functions.filter(fn => fn.name === "Base.set");
    assert.equal(inherited.length, 2);
    assert.deepEqual(inherited[0].params.map(param => param.name), ["this", "value"]);
    assert.ok(inherited.some(fn => fn.exclusive.includes(0)));
    const derived = ir.structs.find(item => item.type.name === "Child");
    assert.ok(derived.base);
    assert.deepEqual(derived.fields.map(field => field.name), ["label", "n", "width"]);
  }
});

test("inherited fields and receiver borrows also work without memory-domain lowering", () => {
  const source = `
    interface Output { render(): string; }
    class Parent {
      text: string;
      render(): string { return copy this.text; }
      replace(move value: string): void { this.text = move value; }
      drop(): void { print(this.text.length); }
    }
    class Child extends Parent, Output {}
    function main(): void {
      const c = new Child("old");
      c.replace("new!");
      print(c.render());
      print(new Child("temporary").render());
    }`;
  const run = paper("plain", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "new!\ntemporary\n9\n4\n");
});

test("invalid inheritance, overloads and mutable receiver borrows are diagnosed", () => {
  const cases = [
    ["duplicate", "class C { f(n: i32): i32 { return n; } f(n: i32): bool { return true; } }",
      /duplicate method signature/],
    ["ambiguous", "class C { f(n: i8): void {} f(n: u8): void {} } function main(): void { new C().f(1); }",
      /ambiguous method overload/],
    ["arity", "class C { f(): void {} } function main(): void { new C().f(1); }",
      /no method overload accepts this number/],
    ["types", "class C { f(n: i32): void {} f(n: i64): void {} } function main(): void { new C().f(true); }",
      /no matching method overload/],
    ["cycle", "class A extends B {} class B extends A {}", /cyclic class or interface inheritance/],
    ["interface-cycle", "interface A extends B {} interface B extends A {}", /cyclic class or interface inheritance/],
    ["fields", "class A { n: i32; } class B extends A { n: i64; }", /field already declared by a base class/],
    ["field-method", "class A { n(): i32 { return 1; } } class B extends A { n: i64; }", /field name conflicts with an inherited method/],
    ["missing", "interface I { run(n: i32): void; } class A implements I { run(n: i64): void {} }",
      /class is missing a required interface method/],
    ["interface-value", "interface I { run(): void; } function use(value: I): void {}",
      /interface names are only valid in inheritance clauses/],
    ["body", "interface I { run(): void {} }", /error: ;/],
    ["return", "interface I { run(): i32; } class A implements I { run(): bool { return false; } }",
      /method return type differs/],
    ["move", "interface I { run(s: string): void; } class A implements I { run(move s: string): void {} }",
      /method ownership differs/],
    ["effect", 'interface I { pure run(): void; } class A implements I { run(): void { print("io"); } }',
      /has effects: io/],
    ["override", "class A {} class B extends A { override f(): void {} }", /override has no matching base method/],
    ["borrow", "class A { n: i32; change(): void { this.n = 3; } } class B extends A {} function main(): void { const b = new B(0); const view = b; view.change(); }",
      /read-only alias cannot supply exclusive access/],
    ["receiver-move", "class A { take(move other: A): void {} } function main(): void { const a = new A(); a.take(move a); }",
      /conflicting access/],
  ];
  for (const [name, content, diagnostic] of cases) {
    const source = content.includes("function main") ? content : content + "\nfunction main(): void {}";
    const run = paper(name, source, "check");
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic, name);
  }
});
