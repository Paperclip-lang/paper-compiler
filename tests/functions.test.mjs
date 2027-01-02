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

test("pure callback contracts isolate matching signatures and validate their targets", () => {
  writeFileSync(join(dir, "effectful.paper"), `
    export function unused(): void {
      const log = (n: i32): i32 => { print(n); return n; };
      log(0);
    }
  `);
  const source = `
    import { unused } from "./effectful";
    function increment(n: i32): i32 { return n + 1; }
    pure function twice(f: pure (i32) => i32, n: i32): i32 { return f(f(n)); }
    function choose(): pure (i32) => i32 { return increment; }
    function main(): void {
      const ordinary = increment;
      print(ordinary(3));
      print(twice(choose(), 3));
      print(twice(n => n * 2, 3));
    }
  `;
  const result = paper("pure-callback", source, "run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n"), "4\n5\n12\n");

  const invalid = paper("impure-callback", `
    function log(n: i32): i32 { print(n); return n; }
    function main(): void { const f: pure (i32) => i32 = log; f(1); }
  `, "check");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /has effects: io/);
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

test("indirect calls reject incompatible types and forbidden effects", () => {
  const invalid = [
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

test("named async callbacks transfer owned arguments and return awaitable tasks", () => {
  const source = `
    class Job { id: i32; drop(): void { print(this.id + 100); } }

    async function process(move job: Job): Promise<Job> {
      print(job.id);
      if (job.id == 1) {
        await yieldNow();
        await yieldNow();
      }
      print(job.id + 10);
      return move job;
    }

    function select(): async (move Job) => Job { return process; }

    async function invoke(handler: async (move job: Job) => Job, move job: Job): Job {
      return await handler(move job);
    }

    async function main(): void {
      const handler = select();
      const job = new Job(1);
      const first = handler(move job);
      const second = await invoke(handler, new Job(2));
      print(second.id + 20);
      const done = await first;
      print(done.id + 20);
      const cancelled = handler(new Job(3));
      cancel(cancelled);
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("async-callback", source, "run", opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll("\r\n", "\n"), "1\n2\n12\n22\n11\n21\n103\n101\n102\n");
  }
  for (const stage of ["hir", "mir"]) {
    const ir = paper("async-callback", source, "emit-ir", "--stage", stage);
    assert.equal(ir.status, 0, ir.stderr);
    assert.doesNotThrow(() => JSON.parse(ir.stdout));
    assert.match(ir.stdout, /"async":true,"result":/);
    assert.match(ir.stdout, /"kind":"call.indirect"/);
  }
});

test("async callback types enforce the calling context and ownership", () => {
  const declarations = `
    class Job { id: i32; }
    async function job(move value: Job): void {}
    async function later(value: i32): i32 { return value; }
    function now(value: i32): i32 { return value; }
  `;
  const invalid = [
    ["async-in-sync", "function main(): void { const f = later; f(1); }", /async call requires an async function/],
    ["async-as-sync", "function main(): void { const f: (i32) => i32 = later; }", /incompatible type/],
    ["sync-as-async", "function main(): void { const f: async (i32) => i32 = now; }", /incompatible type/],
    ["borrowed-parameter", "function invalid(f: async (Job) => void): void {} function main(): void {}",
      /use a move parameter/],
    ["move-required", "async function main(): void { const f = job; const value = new Job(1); await f(value); }",
      /ownership transfer requires an owned value/],
    ["moved-argument", "async function main(): void { const f = job; const value = new Job(1); await f(move value); print(value.id); }",
      /already moved/],
    ["consumed-task", "async function main(): void { const f = job; const task = f(new Job(1)); await task; cancel(task); }",
      /already moved/],
  ];
  for (const [name, source, message] of invalid) {
    const result = paper(name, declarations + source, "check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
});

test("anonymous async functions support contextual parameters, await and owned arguments", () => {
  const source = `
    class Job { id: i32; }
    async function twice(id: i32): i32 {
      await yieldNow();
      return id * 2;
    }

    async function call(handler: async (i32) => i32): i32 { return await handler(3); }

    function select(): async (move Job) => i32 {
      return async function (move job): Promise<i32> {
        await yieldNow();
        return job.id;
      };
    }

    async function main(): void {
      const short = await call(async value => await twice(value));
      print(short);
      const block = await call(async (value): i32 => { return await twice(value + 1); });
      print(block);
      const immediate = await (async (value: i32) => value + 1)(8);
      print(immediate);
      const callback = select();
      const job = new Job(12);
      const result = await callback(move job);
      print(result);
      const read = async (move input: Job) => input.id;
      const readResult = await read(new Job(13));
      print(readResult);
      const pause = async () => await yieldNow();
      await pause();
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("async-literals", source, "run", opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll("\r\n", "\n"), "6\n8\n9\n12\n13\n");
  }
});

test("async closure tasks keep independent captures through completion and cancellation", () => {
  const source = `
    class Job {
      id: i32;
      clone(): Job { return new Job(this.id); }
      drop(): void { print(this.id + 100); }
    }

    function make(move job: Job): async closure (i32) => i32 {
      let factor: i32 = 10;
      const handler: async closure (i32) => i32 = move async (value) => {
        print(job.id * factor + value);
        await yieldNow();
        return job.id + value;
      };
      factor = 20;
      return move handler;
    }

    function release(move handler: async closure (i32) => i32): void {}

    async function main(): void {
      const handler = make(new Job(7));
      const first = handler(1);
      const second = handler(2);
      const unstarted = handler(3);
      release(move handler);
      cancel(unstarted);
      await yieldNow();
      cancel(second);
      const result = await first;
      print(result);
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("async-closure", source, "run", opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll("\r\n", "\n"), "107\n107\n71\n72\n107\n107\n8\n");
  }
});

test("async closures reject borrowed captures and require a matching callable type", () => {
  const cases = [
    ["borrowed-capture", `function main(): void {
        const text = "hello";
        const callback = async () => text.length;
      }`, /async closures cannot borrow captures/],
    ["borrowed-async-parameter", `function main(): void {
        const callback = async function (text: string): usize { return text.length; };
      }`, /use a move parameter/],
    ["sync-literal-type", `function main(): void {
        const callback: (i32) => i32 = async value => value;
      }`, /incompatible type/],
  ];
  for (const [name, source, message] of cases) {
    const result = paper(name, source, "check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
});

test("native external operations require an unsafe async context", () => {
  const cases = [
    ["external-safe", "async function main(): void { const task = externalTask(0); }", /requires an unsafe block/],
    ["external-sync", "function main(): void { unsafe { const task = externalTask(0); } }", /requires an async function/],
    ["external-type", 'async function main(): void { unsafe { const task = externalTask("op"); } }', /incompatible type/],
  ];
  for (const [name, source, message] of cases) {
    const result = paper(name, source, "check");
    assert.equal(result.status, 1, result.stderr);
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

test("closures return snapshots and move-owned environments, and support nested capture", () => {
  const source = `
    class Item {
      n: i32;
      clone(): Item { return new Item(this.n); }
      drop(): void { print(this.n); }
    }
    function make(initial: i32): closure () => i32 {
      let n = initial;
      const snapshot = () => n;
      n = 100;
      return move function () { return snapshot() + 1; };
    }
    function takeItem(): closure () => i32 {
      const item = new Item(9);
      return move () => item.n + 1;
    }
    function nested(n: i32): closure () => closure () => i32 {
      return () => () => n;
    }
    function main(): void {
      const f = make(4);
      print(f());
      const g = takeItem();
      const copied = copy g;
      print(g());
      print(copied());
      print(nested(7)()());
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("owning-closures", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "5\n10\n10\n7\n9\n9\n");
  }
  for (const stage of ["hir", "mir"]) {
    const result = paper("owning-closures", source, "emit-ir", "--stage", stage);
    assert.equal(result.status, 0, result.stderr);
    const ir = JSON.parse(result.stdout);
    assert.ok(ir.functions.some(fn => fn.captures?.some(capture => capture.mode === "move" && capture.name === "item")));
    assert.ok(ir.functions.some(fn => fn.captures?.some(capture => capture.mode === "snapshot" && capture.name === "n")));
  }
});

test("scoped closures borrow through the last call, including through aliases and wrappers", () => {
  const source = `
    class Item { n: i32; drop(): void { print(this.n); } }
    function invoke(f: scoped () => i32): i32 { return f(); }
    function consume(move item: Item): void {}
    function branch(flag: bool): void {
      const item = new Item(7);
      const f = () => item.n + 1;
      const alias = f;
      if (flag) print(invoke(alias));
      consume(move item);
    }
    function main(): void {
      branch(true);
      branch(false);
      const text = "box";
      print((() => text.length)());
      print(invoke(() => (text.length as i32)));
    }`;
  const run = paper("borrow-closures", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "8\n7\n7\n3\n3\n");
});

test("scoped closures infer exclusive captures for assignments and calls", () => {
  const source = `
    class Item {
      n: i32;
      set(value: i32): void { this.n = value; }
      configure(): void {
        const apply = () => { this.n = 5; };
        apply();
        print(this.n);
      }
    }
    function update(item: Item, value: i32): void { item.set(value); }
    function invoke(f: scoped () => void): void { f(); }
    function main(): void {
      const item = new Item(0);
      item.configure();
      const apply = () => { update(item, 7); };
      const alias = apply;
      invoke(alias);
      invoke(alias);
      item.n++;
      print(item.n);
      invoke(() => { item.n++; });
      print(item.n);
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("mutable-captures", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "5\n8\n9\n");
  }
  for (const stage of ["hir", "mir"]) {
    const result = paper("mutable-captures", source, "emit-ir", "--stage", stage);
    assert.equal(result.status, 0, result.stderr);
    const ir = JSON.parse(result.stdout);
    assert.ok(ir.functions.some(fn => fn.captures?.some(capture => capture.mode === "borrow-mut" && capture.name === "this")));
    assert.ok(ir.functions.some(fn => fn.captures?.some(capture => capture.mode === "borrow-mut" && capture.name === "item")));
  }
});

test("exclusive scoped captures preserve conflict and escape checks", () => {
  const item = `
    class Item {
      n: i32;
      set(value: i32): void { this.n = value; }
      configure(): void { const apply = () => { this.n++; }; apply(); }
    }
    function update(item: Item): void { item.set(4); }
    function invoke(f: scoped () => void): void { f(); }
    function use(f: scoped () => void, item: Item): void { print(item.n); f(); }
  `;
  const cases = [
    ["direct-read", "function main(): void { const item = new Item(0); const f = () => { item.n++; }; print(item.n); f(); }", /conflicting access/],
    ["indirect-write", "function main(): void { const item = new Item(0); const f = () => update(item); f(); item.n++; f(); }", /conflicting access/],
    ["competing-captures", "function main(): void { const item = new Item(0); const f = () => update(item); const read = () => item.n; f(); print(read()); }", /conflicting access/],
    ["overlapping-arguments", "function main(): void { const item = new Item(0); use(() => update(item), item); }", /conflicting access/],
    ["overlapping-alias-captures", "function main(): void { const item = new Item(0); const view = item; const f = () => { item.n++; print(view.n); }; f(); }", /conflicting access/],
    ["through-shared-alias", "function main(): void { const item = new Item(0); const alias = item; invoke(() => update(alias)); }", /read-only alias cannot supply exclusive access/],
    ["receiver-summary", "function main(): void { const item = new Item(0); const alias = item; alias.configure(); }", /read-only alias cannot supply exclusive access/],
    ["escape", "function make(move item: Item) { return () => update(item); } function main(): void {}", /scoped closure cannot escape/],
    ["suspension", "async function main(): void { const item = new Item(0); const f = () => update(item); await yieldNow(); f(); }", /a live borrow cannot cross await/],
    ["rebind", "function main(): void { const item = new Item(0); const f = () => { item = new Item(1); }; f(); }", /cannot rebind a const/],
    ["move-and-mutate", "function main(): void { const item = new Item(0); const f = move () => update(item); f(); }", /read-only alias cannot supply exclusive access/],
  ];
  for (const [name, content, message] of cases) {
    const result = paper("mutable-capture-" + name, item + content, "check");
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, message, name);
  }
});

test("moved closure environments use the selected memory domain and are cleaned up", () => {
  const source = `
    function take(move text: string): closure () => usize {
      return move () => text.length;
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const f = take("text");
        const g = copy f;
        print(f());
        print(g());
      }
      print(memoryLogical(storage));
    }`;
  const run = paper("closure-domain", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "4\n4\n0\n");
});

test("closure ownership rejects invalid escapes, live loan conflicts and moved captures", () => {
  const cases = [
    ["escape", `function create(move s: string) { return () => s.length; }`, /scoped closure cannot escape/],
    ["copy-scoped", `const s = "abc"; const f = () => s.length; const g = copy f;`, /scoped closure cannot be moved or copied/],
    ["write-owned-capture", `const box = new Item(7); const f = move () => { box.n = 2; };`, /captured variables are read-only/],
    ["use-after-move", `const box = new Item(7); const f = move () => box.n; print(box.n);`, /already moved/],
    ["live-loan", `const box = new Item(7); const f = () => box.n; box.n = 2; print(f());`, /conflicting access/],
    ["move-borrowed", `const box = new Item(7); const view = box; const f = move () => view.n;`, /move requires an owning local/],
    ["later-argument", `const box = new Item(7);
      print(use(() => box.n, move box));`, /conflicting access/],
    ["across-await", `await yieldNow();`, /live borrow cannot cross await/],
    ["drop-effect", `pure function discard(move f: closure () => i32): void {}`, /pure.+io/],
  ];
  for (const [name, content, message] of cases) {
    let source = `
      class Item { n: i32; drop(): void { print(this.n); } }
      function use(f: scoped () => i32, move box: Item): i32 { return f(); }
      function main(): void { ${content} }
    `;
    if (name === "escape") source = content + "\nfunction main(): void {}";
    if (name === "across-await") source = `async function main(): void {
        const s = "abc";
        const f = () => s.length;
        ${content}
        print(f());
      }`;
    if (name === "drop-effect") source = content + `
        class Item { n: i32; drop(): void { print(this.n); } }
        function main(): void { const box = new Item(7); discard(move () => box.n); }`;
    const result = paper(name, source, "check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message, name);
  }
});

test("owned closure captures survive suspension and are dropped on task cancellation", () => {
  const source = `
    class Message { text: string; drop(): void { print(this.text); } }
    async function length(move f: closure () => usize): usize {
      await yieldNow();
      return f();
    }
    async function main(): void {
      const completed = new Message("done");
      const f = move () => completed.text.length;
      const task = length(move f);
      const result = await task;
      print(result);
      const abandoned = new Message("cancelled");
      const scheduled = length(move () => abandoned.text.length);
      cancel(scheduled);
    }`;
  const run = paper("async-closures", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "done\n4\ncancelled\n");
});
