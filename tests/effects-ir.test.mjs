import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-ir-"));
const reference = resolve(process.env.PAPER_REFERENCE ?? join(root, "../paper-lang"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function source(name, content) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, content);
  return path;
}

function paper(...args) {
  return invoke(join(root, "bin/paper"), args);
}

function dump(path, stage, original = false) {
  const args = ["emit-ir", path, "--stage", stage];
  const result = original ? invoke(process.execPath, [join(reference, "dist/cli.js"), ...args]) : paper(...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("infers effects across recursive modules and lets pure functions use effect-free helpers", () => {
  source("library", `
    export local function observe(n: i32): void { print(n); }
    export function first(n: i32): void { if (n > 0) second(n - 1); }
    function second(n: i32): void { observe(n); first(n); }
  `);
  const path = source("effects", `
    import { first } from "./library";
    function increment(n: i32): i32 { return n + 1; }
    pure function twice(n: i32): i32 { return increment(n) + increment(n); }
    function main(): void { first(twice(2)); }
  `);
  for (const stage of ["hir", "mir"]) {
    const actual = dump(path, stage);
    const expected = dump(path, stage, true);
    for (const name of ["first", "main", "twice", "increment"]) {
      const row = actual.functions.find(fn => fn.name === name);
      assert.deepEqual(row.effects, expected.functions.find(fn => fn.name === name).effects, name);
      assert.equal(row.exported, name === "first");
    }
  }
});

test("implicit drops and explicit memory selections contribute their effects", () => {
  const path = source("domain-effects", `
    import { Time } from "std:time";
    class Item { n: i32; drop(): void { print(this.n); } }
    function create(): Item { return new Item(4); }
    function discard(move item: Item): void {}
    function main(): void {
      const arena = new ArenaMemory();
      memory (arena) { discard(create()); }
      Time.now();
    }
  `);
  const { functions } = dump(path, "mir");
  assert.ok(functions.find(fn => fn.name === "discard").effects.includes("io"));
  assert.ok(functions.find(fn => fn.name === "discard").effects.includes("memory.write(owner)"));
  const effects = functions.find(fn => fn.name === "main").effects;
  assert.ok(effects.includes("memory.allocate(selected)"));
  assert.ok(!effects.includes("memory.allocate(ambient)"));
  assert.ok(effects.includes("time"));
  const impure = source("impure-drop", `
    class Item { n: i32; drop(): void { print(this.n); } }
    pure function discard(move item: Item): void {}
    function main(): void {}
  `);
  const diagnostic = paper("check", impure);
  assert.equal(diagnostic.status, 1);
  assert.match(diagnostic.stderr, /impure-drop\.paper:\d+:\d+: error: pure function 'discard' has effects: io, .*memory.write\(owner\)/);
});

test("HIR exposes typed statements and MIR exposes reachable blocks and ownership operations", () => {
  const path = source('graph-"quoted"', `
    class Box { value: i32; }
    function consume(move box: Box): i32 { return box.value; }
    function main(): i32 {
      let box = new Box(5);
      if (true && box.value > 0) { return consume(move box); }
      return 0;
    }
  `);
  const hir = dump(path, "hir");
  const main = hir.functions.find(fn => fn.name === "main");
  assert.equal(main.at.file, path);
  assert.deepEqual(main.body.body.map(stmt => stmt.kind), ["local", "if", "return"]);
  assert.ok(main.expressions.some(expr => expr.kind === "move" && expr.type.name === "Box"));
  assert.ok(main.expressions.some(expr => expr.kind === "binary" && expr.token === "&&"));
  const mir = dump(path, "mir");
  const entry = mir.functions.find(fn => fn.name === "main");
  const ids = new Set(entry.blocks.map(block => block.id));
  const exprs = new Set(entry.expressions.map(expr => expr.id));
  for (const block of entry.blocks) {
    for (const key of ["yes", "no", "to", "resume"]) {
      if (block.term[key] !== undefined) assert.ok(ids.has(block.term[key]));
    }
    if (block.term.kind === "branch") assert.ok(exprs.has(block.term.condition));
  }
  assert.ok(entry.blocks.some(block => block.reachable && block.term.kind === "return"));
  assert.ok(entry.blocks.flatMap(block => block.ops).some(op => op.kind === "lifetime" && op.action === "forget"));
  assert.ok(entry.blocks.flatMap(block => block.ops).some(op => op.kind === "drop" && op.type.name === "Box"));
});

test("MIR reports resumption points and includes async and channel effects", () => {
  const path = source("suspension", `
    async function main(): void {
      const pipe = new Channel<i32>(1);
      await pipe.send(7);
      await yieldNow();
      print(awaitedValue());
    }
    function awaitedValue(): i32 { return 7; }
  `);
  const { functions } = dump(path, "mir");
  const main = functions.find(fn => fn.name === "main");
  assert.deepEqual(main.effects, ["async", "channel", "io"]);
  const suspensions = main.blocks.filter(block => block.term.kind === "suspend");
  assert.equal(suspensions.length, 2);
  assert.ok(suspensions.every(block => main.blocks.some(target => target.id === block.term.resume)));
  assert.deepEqual(suspensions.map(block => main.expressions.find(expr => expr.id === block.term.value).operation), ["send", "yield"]);
});

test("async cancellation keeps destructor effects in a task with no normal exit", () => {
  const path = source("cancellation-effects", `
    class Held { id: i32; drop(): void { print(this.id); } }
    async function worker(move item: Held): void {
      for (;;) { await yieldNow(); }
    }
    async function main(): void {
      const job = worker(new Held(1));
      await yieldNow();
      cancel(job);
    }
  `);
  const { functions } = dump(path, "mir");
  const worker = functions.find(fn => fn.name === "worker");
  assert.ok(worker.effects.includes("io"));
  assert.ok(worker.effects.includes("memory.write(owner)"));
  assert.ok(worker.blocks.flatMap(block => block.ops).some(op => op.kind === "cancel.drop" && op.type.name === "Held"));
});

test("matches reference effects on ownership, memory domains, channels and JSON examples", () => {
  const totalJson = source("json-effects", `
    import { JSON } from "std:json";
    function main(): void {
      const parsed = JSON.parse("{\\\"enabled\\\":true}");
      print(parsed.ok);
      print(JSON.kind(parsed.value) == JSON.Object);
      print(JSON.stringify(parsed.value));
    }
  `);
  const examples = ["ownership", "domains", "pipeline"].map(name => {
    const expected = join(reference, "examples", name + ".paper");
    const actual = name === "pipeline" ? expected : join(root, "examples", name + ".paper");
    return [actual, expected];
  });
  for (const [path, original] of [...examples, [totalJson, totalJson]]) {
    const actual = dump(path, "mir");
    const expected = dump(original, "mir", true);
    for (const fn of expected.functions) {
      assert.deepEqual(actual.functions.find(row => row.name === fn.name).effects, fn.effects, path + "/" + fn.name);
    }
  }
});
