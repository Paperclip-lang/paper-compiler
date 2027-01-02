import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const borrowedReceiverExample = readFileSync(join(root, "examples", "borrowed-receiver.paper"), "utf8");
const sliderClass = borrowedReceiverExample.split("function main(): void")[0];

test("cascades evaluate a receiver once and call its methods in order", () => {
  const source = `
    class Gauge {
        value: i32;
        add(n: i32): void { this.value += n; print(this.value); }
    }
    function make(): Gauge { print(1); return new Gauge(0); }
    function with(n: i32): void { print(n); }
    function main(): void {
        with (make()) {
            .add(2);
            .add(3);
        }
        const gauge = new Gauge(0);
        with (gauge) {
            .add(10);
            .add(20);
        }
        print(gauge.value);
        with(7);
    }
  `;
  const run = paper("cascade", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "1\n2\n5\n10\n30\n30\n7\n");
  const hir = paper("cascade", source, "emit-ir", "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  assert.match(hir.stdout, /"kind":"cascade"/);
});

test("cascade entries cannot access the owner through a competing alias or discard tasks", () => {
  const cases = [
    ["const g = new Gauge(0); with (g) { .add(g.value); }", /conflicting access/],
    ["const g = new Gauge(0); const task = delay(); with (g) { .later(move task); }", /a cascade cannot discard a task/],
    ["with (42) { .add(1); }", /a cascade requires a class instance/],
  ];
  for (const [index, [body, diagnostic]] of cases.entries()) {
    const source = `
      class Gauge {
        value: i32;
        add(n: i32): void { this.value += n; }
        later(move task: Promise<void>): Promise<void> { return move task; }
      }
      async function delay(): void {}
      async function main(): void { ${body} }
    `;
    const run = paper("cascade-reject-" + index, source, "check");
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic);
  }
});

test("returning a receiver borrow configures the original owner through a chain", () => {
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("borrowed-receiver", borrowedReceiverExample, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "0\n100\n");
  }
  const hir = paper("borrowed-receiver", borrowedReceiverExample, "emit-ir", "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  const method = JSON.parse(hir.stdout).functions.find(fn => fn.name === "Slider.setMin");
  assert.equal(method.resultBorrow, "receiver");
});

test("receiver borrows survive forward calls and end at last use or on a thrown path", () => {
  const source = `
    function main(): void {
      const owner = new Slider();
      const view = owner.setMin(3.0);
      view.setMax(7.0);
      print(owner.min);
      print(owner.max);
      try { owner.checked(0.0).setMax(9.0); }
      catch (error: Exception) { owner.setMax(8.0); }
      print(owner.max);
      new Slider().setMin(1.0).setMax(4.0);
    }
    ${sliderClass.replace("    setMax", `
    checked(value: f32): Slider throws Exception {
        const that = borrow this;
        that.min = value;
        if (value == 0.0) throw new Exception("zero");
        return that;
    }
    setMax`)}`;
  const run = paper("receiver-borrow-paths", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "3\n7\n8\n");
});

test("borrowed results keep temporary receivers alive and destroy owners once", () => {
  const decorated = sliderClass.replace("    setMin", '    drop(): void { print(this.min); }\n\n    setMin');
  const source = decorated + `
    function main(): void {
      const owner = new Slider();
      owner.setMin(2.0).setMax(5.0);
      new Slider().setMin(3.0).setMax(6.0);
      print(owner.max);
    }`;
  const run = paper("receiver-borrow-cleanup", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "3\n5\n2\n");
});

test("receiver borrow rejects conflicting accesses and ownership escapes", () => {
  const cases = [
    ["owner", "const s = new Slider(); const view = s.setMin(0.0); print(s.min); view.setMax(5.0);", /conflicting access/],
    ["readonly", "const s = new Slider(); const view = s; view.setMin(0.0);", /read-only alias cannot supply exclusive access/],
    ["two-arguments", "const s = new Slider(); inspectPair(s.setMin(0.0), s);", /conflicting access/],
    ["temporary", "const view = new Slider().setMin(0.0); view.setMax(4.0);", /cannot bind a borrow of a temporary/],
    ["transfer", "const s = new Slider(); consumeSlider(s.setMin(0.0));", /ownership transfer requires an owned value/],
    ["await", "const s = new Slider(); const view = s.setMin(0.0); await yieldNow(); view.setMax(5.0);", /live borrow cannot cross await/],
  ];
  for (const [name, body, diagnostic] of cases) {
    const head = name === "await" ? "async function" : "function";
    const source = sliderClass + `
      function inspectPair(first: Slider, second: Slider): void {}
      function consumeSlider(move s: Slider): void {}
      ${head} main(): void { ${body} }
    `;
    const run = paper("receiver-borrow-" + name, source, "check");
    assert.equal(run.status, 1, name);
    assert.match(run.stderr, diagnostic, name);
  }
});

test("receiver reborrows check the method body and its result contract", () => {
  const programs = [
    [`class C {
        value: i32;
        change(): C {
            const that = borrow this;
            this.value = 1;
            return that;
        }
      }
      function main(): void {}`, /conflicting access/],
    [`class C {
        change(flag: bool): C {
            const that = borrow this;
            if (flag) return new C();
            return that;
        }
      }
      function main(): void {}`, /cannot mix owned and borrowed returns/],
    [`interface Setter { set(): C; }
      class C implements Setter {
        set(): C { const that = borrow this; return that; }
      }
      function main(): void {}`, /result ownership differs from inherited signature/],
  ];
  for (const [index, [source, diagnostic]] of programs.entries()) {
    const run = paper("receiver-borrow-contract-" + index, source, "check");
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic);
  }
});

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

test("inherited methods dispatch virtually and private methods stay local", () => {
  const result = paper("bypassed-override", `
    class Counter {
      value: i32;
      add(amount: i32): void { this.value += amount; }
      add(): void { this.add(1); }
    }
    class Bounded extends Counter {
      limit: i32;
      override add(amount: i32): void {
        if (this.value + amount <= this.limit) super.add(amount);
      }
    }
    function main(): void {
      const bounded = new Bounded(0, 0);
      bounded.add();
      print(bounded.value);
    }
  `, "run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "0");

  const privateMethod = paper("private-base-method", `
    class Base {
      private value(): i32 { return 1; }
      read(): i32 { return this.value(); }
    }
    class Derived extends Base { value(): i32 { return 2; } }
    function main(): void {
      const owner = new Derived();
      print(owner.read());
      print(owner.value());
    }
  `, "run");
  assert.equal(privateMethod.status, 0, privateMethod.stderr);
  assert.equal(privateMethod.stdout.replaceAll("\r\n", "\n"), "1\n2\n");

  const constructor = paper("bypassed-inherited-constructor", `
    class Base {
      value: i32;
      constructor() {
        this.value = 0;
        bump(this);
      }
      add(): void { this.value += 1; }
    }
    class Derived extends Base { override add(): void {} }
    function bump(c: Base): void { c.add(); }
    function main(): void {
      const value = new Derived();
      value.add();
      print(value.value);
    }
  `, "run");
  assert.equal(constructor.status, 0, constructor.stderr);
  assert.equal(constructor.stdout.trim(), "1");
});

test("super selects the base body while nested calls keep the virtual receiver", () => {
  const source = (body, addOne) => `
    class Counter {
      value: i32;
      add(n: i32): void { this.value += n; }
      read(): i32 { return this.value; }
      addOne(): void { ${body} }
    }
    function observe(c: Counter): void { print(c.read()); }
    class BoundedCounter extends Counter {
      limit: i32;
      override add(n: i32): void {
        if (this.value + n <= this.limit) super.add(n);
      }
      override read(): i32 { return this.limit + 7; }
      override addOne(): void { ${addOne} }
    }
    function main(): void {
      const c = new BoundedCounter(0, 0);
      c.addOne();
      print(c.value);
    }
  `;
  for (const [name, body, expected] of [
    ["method", "this.add(1);", "0"],
    ["alias", "const alias = this; observe(alias);", "7\n0"],
    ["closure", "const run = () => observe(this); run();", "7\n0"],
  ]) {
    const result = paper("super-forwarding-" + name, source(body, "super.addOne();"), "run");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll("\r\n", "\n").trim(), expected);
  }
  const safe = paper("super-direct", source("this.add(1);", "this.add(1);"), "run");
  assert.equal(safe.status, 0, safe.stderr);
  assert.equal(safe.stdout.trim(), "0");
});

test("base arguments and inherited forwarding preserve virtual method selection", () => {
  const source = `
    class Counter {
      value: i32;
      add(amount: i32): void { this.value += amount; }
      increment(): void { bump(this); }
    }
    class Bounded extends Counter {
      limit: i32;
      override add(amount: i32): void {
        if (this.value + amount <= this.limit) super.add(amount);
      }
    }
    class Child extends Bounded {}
    function bump(c: Counter): void { c.add(1); }
    class Bumper {
      bump(c: Counter): void { c.add(1); }
      bump(enabled: bool): void {}
    }
  `;
  for (const [name, statement] of [
    ["direct", "bump(c);"],
    ["callback", "const callback = bump; callback(c);"],
    ["overload", "const bumper = new Bumper(); bumper.bump(c);"],
    ["inherited-forwarder", "c.increment();"],
  ]) {
    const result = paper("bypassed-base-" + name, source + `
      function main(): void {
        const c = new Child(0, 0);
        c.add(1);
        ${statement}
        print(c.value);
      }
    `, "run", "-O2");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "0");
  }
  const valid = paper("preserved-base-methods", source + `
    function bumpBounded(c: Bounded): void { c.add(1); }
    function main(): void {
      const c = new Child(0, 0);
      bumpBounded(c);
      print(c.value);
      const base = new Counter(0);
      base.increment();
      print(base.value);
    }
  `, "run");
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.replaceAll("\r\n", "\n"), "0\n1\n");
});

test("construction, copying, and destruction set the active virtual receiver", () => {
  const result = paper("virtual-lifecycle", `
    class Base {
      constructor() { print(this.read()); }
      read(): i32 { return 1; }
      clone(): Base { return new Base(); }
      drop(): void { print(this.read()); }
    }
    class Derived extends Base {
      text: string;
      constructor() { super(); this.text = "four"; }
      override read(): i32 { return this.text.length as i32; }
      clone(): Derived { return new Derived(); }
      drop(): void { print(this.read()); }
    }
    function read(value: Base): void { print(value.read()); }
    function main(): void {
      const original = new Derived();
      read(original);
      const duplicate = copy original;
      read(duplicate);
    }
  `, "run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "1\n4\n1\n4\n4\n1\n4\n1\n");
});

test("virtual calls include override effects, exclusive access, and checked exceptions", () => {
  const hierarchy = `
    class Base { value: i32; change(): void {} }
    class Derived extends Base { override change(): void { print(1); this.value += 1; } }
    function update(value: Base): void { value.change(); }
  `;
  const effect = paper("virtual-effect", hierarchy + `
    pure function run(value: Base): void { value.change(); }
    function main(): void {}
  `, "check");
  assert.equal(effect.status, 1, effect.stderr);
  assert.match(effect.stderr, /has effects:.*io/);
  const loan = paper("virtual-loan", hierarchy + `
    function main(): void {
      const owner = new Derived(0);
      const alias = owner;
      update(alias);
    }
  `, "check");
  assert.equal(loan.status, 1, loan.stderr);
  assert.match(loan.stderr, /read-only alias cannot supply exclusive access/);
  const throws = paper("virtual-throws", `
    class Base { read(): i32 throws Exception { return 1; } }
    class Safe extends Base { override read(): i32 { return 2; } }
    class Failure extends Base {
      override read(): i32 throws Exception { throw new Exception("failure"); }
    }
    function read(value: Base): void {
      try { print(value.read()); } catch (error) { print(error.message); }
    }
    function main(): void { read(new Safe()); read(new Failure()); }
  `, "run");
  assert.equal(throws.status, 0, throws.stderr);
  assert.equal(throws.stdout.replaceAll("\r\n", "\n"), "2\nfailure\n");
});

test("base parameters borrow the complete derived owner and preserve overload ranking", () => {
  const hierarchy = `
    class Base { value: i32; }
    class Middle extends Base {}
    class Derived extends Middle { drop(): void { print("derived"); } }
    function update(value: Base): void { value.value += 1; }
  `;
  const result = paper("borrowed-base", hierarchy + `
    class Selector {
      get(value: Base): i32 { return 100; }
      get(value: Middle): i32 { return value.value; }
    }
    function tag(parts: string[], value: Base): i32 { return value.value; }
    function main(): void {
      const owner = new Derived(3);
      update(owner);
      const callback = update;
      callback(owner);
      const selector = new Selector();
      print(selector.get(owner));
      print(tag\`\${owner}\`);
      update(new Derived(0));
    }
  `, "run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "5\n5\nderived\nderived\n");

  const owned = paper("owned-base", hierarchy + `
    function consume(move value: Base): void {}
    function main(): void { consume(new Derived(1)); }
  `, "check");
  assert.equal(owned.status, 1, owned.stderr);
  assert.match(owned.stderr, /incompatible type/);

  const conflict = paper("borrowed-base-conflict", hierarchy + `
    function updateAndRead(left: Base, right: Base): void {
      update(left);
      print(right.value);
    }
    function main(): void {
      const owner = new Derived(1);
      updateAndRead(owner, owner);
    }
  `, "check");
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(conflict.stderr, /conflicting access/);
});

test("managed static reads can be copied but cannot be mutated in place", () => {
  const fixture = `
    class Items {
      values: i32[];
      append(n: i32): void { this.values.push(n); }
    }
    class Registry {
      static items: Items = new Items([0]);
      static numbers: i32[] = [];
    }
  `;
  for (const [name, statement] of [
    ["static-push", "Registry.numbers.push(1);"],
    ["static-nested-push", "Registry.items.values.push(1);"],
    ["static-assignment", "Registry.items.values[0] = 1;"],
    ["static-method", "Registry.items.append(1);"],
  ]) {
    const result = paper(name, fixture + `function main(): void { ${statement} }`, "check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /replace a managed static field to update its stored value/);
  }
  const result = paper("static-replace", fixture + `
    function main(): void {
      const items = Registry.items;
      items.append(1);
      Registry.items = move items;
      print(Registry.items.values.length);
    }
  `, "run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "2");
});

test("methods overload by argument count and type, with base methods and super", () => {
  const cwd = join(dir, "methods");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "base.paper"), hierarchy);
  const source = `
    import { Base, Setter } from "./base";
    class Child extends Base implements Setter {
      width: i64;
      override value(): i32 { return super.value() + 1; }
      override current(): i32 { return super.current(); }
      current(extra: i32) { return this.current() + extra; }
      override set(value: i32): void { super.set(value); }
      override set(value: bool): void { super.set(value); }
      set(value: i64): void { this.width = value; }
      size(value: u64): u64 { return value; }
      size(value: bool): u64 { return 0; }
      clone(): Child { return new Child(copy this.label, this.n, this.width); }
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

test("copy requires a read-only clone for classes with a destructor", () => {
  const cases = [
    ["const value = new Tag(1); copy value;", /cannot copy a class with drop/],
    ["const values: Tag[] = [new Tag(1)]; copy values;", /cannot copy a class with drop/],
    ["const values: Tag[] = [new Tag(1)]; const part = values[:];", /cannot copy a class with drop/],
    ["const config = { value: new Tag(1) }; const clone = { copy ...config };", /cannot copy a class with drop/],
    ["const value = new Sub(1, 2); copy value;", /cannot copy a class with drop/],
    ["const value = new Bad(1); copy value;", /clone must only borrow its source/],
  ];
  for (const [body, diagnostic] of cases) {
    const result = paper("checked-resource-copy", `
      class Tag { id: i32; drop(): void {} }
      class Sub extends Tag { flags: i32; }
      class Bad {
        id: i32;
        drop(): void {}
        clone(): Bad { this.id++; return new Bad(this.id); }
      }
      function main(): void { ${body} }
    `, "check");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, diagnostic, body);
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

test("classes with the same exported name import under aliases and keep their constructors", () => {
  const cwd = join(dir, "constructor-imports");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "left.paper"), `
    export class Counter {
      label: string;
      value: i32;
      constructor(move label: string, value: i32) {
        this.value = value;
        this.label = move label;
      }
      constructor(value: i32) {
        const doubled = value * 2;
        this.label = "default";
        this.value = doubled;
      }
      constructor(enabled: bool) {
        this.label = "flag";
        this.value = 0;
        if (enabled) this.value = 1;
      }
    }
  `);
  writeFileSync(join(cwd, "right.paper"), `
    export class Counter {
      value: i32;
      constructor(value: i32) { this.value = value + 1; }
    }
  `);
  const source = `
    import { Counter as LeftCounter } from "./left";
    import { Counter as RightCounter } from "./right";
    class Extended extends RightCounter {
      extra: i32;
      constructor(value: i32) {
        super(value);
        this.extra = 7;
        this.extra += this.value;
      }
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const label = "left";
        const a: LeftCounter = new LeftCounter(move label, 2);
        const b = new LeftCounter(3);
        const flag = new LeftCounter(true);
        const c = new Extended(5);
        print(a.label);
        print(a.value);
        print(b.label);
        print(b.value);
        print(flag.label);
        print(flag.value);
        print(c.value);
        print(c.extra);
      }
      print(memoryLogical(storage));
    }
  `;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("constructor-imports", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "left\n2\ndefault\n6\nflag\n1\n6\n13\n0\n");
  }
  const mir = paper("constructor-imports", source, "emit-ir", "--stage", "mir");
  assert.equal(mir.status, 0, mir.stderr);
  assert.match(mir.stdout, /"kind":"construct"/);
});

test("constructors can call a positional base initializer and are inherited by fieldless subclasses", () => {
  const source = `
    class Base {
      text: string;
      value: i32;
    }
    class Child extends Base {
      extra: i32;
      constructor(move label: string) {
        super(move label, 2);
        this.extra = 3;
      }
    }
    class Grandchild extends Child {}
    function main(): void {
      const item = new Grandchild("inherited");
      print(item.text);
      print(item.value + item.extra);
    }
  `;
  const run = paper("base-constructor", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "inherited\n5\n");
});

test("constructors reject partial initialization and propagate ownership and effects", () => {
  const cases = [
    ["missing-field", 'class C { text: string; constructor() {} }', /must initialize every field/],
    ["duplicate-field", 'class C { a: i32; b: i32; constructor() { this.a = 1; this.a = 2; } }', /duplicate constructor field initializer/],
    ["early-read", 'class C { a: i32; constructor() { this.a = this.a + 1; } }', /cannot use this or super/],
    ["unowned-field", 'class C { a: string; constructor(value: string) { this.a = value; } }', /requires an owned value/],
    ["missing-super", 'class A {} class B extends A { constructor() {} }', /must start with super/],
    ["duplicate-ctor", 'class C { constructor(a: i32) {} constructor(b: i32) {} }', /duplicate constructor signature/],
    ["hidden-ctor", 'class C { constructor() {} } function main(): void { const c = new C(); c.constructor(); }', /unknown struct field/],
    ["inherited-state", 'class A { constructor() {} } class B extends A { n: i32; } function main(): void { new B(); }', /additional fields needs a constructor/],
    ["effect", 'class C { constructor() { print(1); } } pure function main(): void { new C(); }', /has effects:.*io/],
  ];
  for (const [name, content, diagnostic] of cases) {
    const source = content.includes("function main") ? content : content + "\nfunction main(): void {}";
    const run = paper("constructor-" + name, source, "check");
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic, name);
  }
});

test("static fields and overloads work across imports, inheritance and super", () => {
  const cwd = join(dir, "static-members");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "base.paper"), `
    export class Base {
      private static count: i32 = Base.start();
      protected static extra: i32 = 4;
      public static unused: i32;
      protected value: i32;
      private label: string;
      public constructor(value: i32) {
        this.value = value;
        this.label = "card";
      }
      private static start(): i32 {
        print(99);
        return 2;
      }
      private static main(): void {}
      public static add(n: i32): i32 { Base.count += n; return Base.count; }
      public static add(enabled: bool): i32 { if (enabled) Base.count++; return Base.count; }
      public static total(): i32 { return Base.count; }
      private title(): string { return copy this.label; }
      public name(): string { return this.title(); }
    }
  `);
  const source = `
    import { Base as Card } from "./base";
    class Child extends Card {
      public static unused: i32 = 7;
      public static override total(): i32 { return super.total() + super.extra; }
      public increase(): void { this.value += Child.extra; }
      public current(): i32 { return this.value; }
    }
    function main(): void {
      print(Card.unused);
      print(Child.unused);
      print(Child.add(3));
      print(Card.add(true));
      print(Child.total());
      const card = new Child(10);
      card.increase();
      print(card.current());
      print(card.name());
    }
  `;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("static-members", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "0\n7\n99\n5\n6\n10\n14\ncard\n");
  }
  const mir = paper("static-members", source, "emit-ir", "--stage", "mir");
  assert.equal(mir.status, 0, mir.stderr);
  const ir = JSON.parse(mir.stdout);
  const base = ir.structs.find(item => item.type.name === "Base");
  assert.deepEqual(base.fields.map(field => field.visibility), ["protected", "private"]);
  assert.ok(base.staticFields.some(field => field.name === "count" && field.visibility === "private"));
  assert.ok(ir.functions.find(fn => fn.name === "Child.total").static);
});

test("managed static reads copy into the active domain and replacement preserves ownership", () => {
  const source = `
    class Box {
      value: i32;
      set(n: i32): void { this.value = n; }
      clone(): Box { return new Box(this.value); }
      drop(): void { print(this.value); }
    }
    class Registry {
      public static root: Box = new Box(4);
      public static text: string = "first";
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const snapshot = Registry.root;
        snapshot.set(8);
        const replacement = "updated";
        Registry.text = copy replacement;
        print(Registry.text);
      }
      print(memoryLogical(storage));
      print(Registry.root.value);
      Registry.root = new Box(6);
    }
  `;
  const run = paper("static-managed", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "updated\n8\n0\n4\n4\n4\n6\n");
});

test("private and protected access, static initialization cycles and thread effects are diagnosed", () => {
  const cases = [
    ["private-field", 'class C { private value: i32; constructor() { this.value = 1; } } function main(): void { print(new C().value); }', /private member/],
    ["private-method", 'class C { private read(): i32 { return 1; } } function main(): void { new C().read(); }', /private member/],
    ["private-static", 'class C { private static value: i32; } function main(): void { C.value = 1; }', /private member/],
    ["protected-field", 'class C { protected value: i32; } function main(): void { const c = new C(1); }', /protected member/],
    ["protected-method", 'class C { protected read(): i32 { return 1; } } function main(): void { new C().read(); }', /protected member/],
    ["protected-static", 'class C { protected static read(): i32 { return 1; } } function main(): void { C.read(); }', /protected member/],
    ["private-constructor", 'class C { private constructor() {} } function main(): void { new C(); }', /private member/],
    ["protected-constructor", 'class C { protected constructor() {} } function main(): void { new C(); }', /protected member/],
    ["static-inherited-conflict", 'class A { static run(): void {} } class B extends A { static run: i32; } function main(): void {}', /inherited static method/],
    ["base-private", 'class A { private n: i32; constructor() { this.n = 1; } } class B extends A { f(): i32 { return this.n; } } function main(): void {}', /private member/],
    ["visibility-override", 'class A { f(): i32 { return 1; } } class B extends A { protected override f(): i32 { return 2; } } function main(): void {}', /override cannot narrow/],
    ["interface-access", 'interface I { f(): i32; } class C implements I { private f(): i32 { return 1; } } function main(): void {}', /required interface method with public access/],
    ["instance-from-static", 'class C { n: i32; static read(): i32 { return this.n; } } function main(): void {}', /unknown value/],
    ["thread-static", 'class C { static n: i32; } thread function read(): i32 { return C.n; } function main(): void {}', /thread function uses thread-local effects:.*local/],
    ["static-cycle", 'class C { static n: i32 = C.n; } function main(): void { print(C.n); }', /recursive static field initialization/, "run"],
  ];
  for (const [name, source, diagnostic, mode = "check"] of cases) {
    const run = paper(name, source, mode);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic, name);
  }
});
