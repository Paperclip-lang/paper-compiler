import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function project(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "paper-exceptions-"));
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

test("async exceptions stay in tasks until await, including through anonymous functions", t => {
  const paper = project(t, `
    import { JSON, JsonError } from "std:json";
    class ConfigError extends Exception {
      code: i32;
      constructor(code: i32) { super("bad config"); this.code = code; }
    }
    async function fail(): i32 throws ConfigError {
      await yieldNow();
      throw new ConfigError(17);
    }
    async function forward(): i32 throws ConfigError {
      const task: Promise<i32, ConfigError> = fail();
      return await task;
    }
    async function invoke(callback: async () => Promise<i32, ConfigError>): i32 throws ConfigError {
      return await callback();
    }
    async function main(): void {
      const captured = 23;
      const callback = async (): i32 throws ConfigError => {
        await yieldNow();
        throw new ConfigError(captured);
      };
      const plain: async () => Promise<i32, ConfigError> =
        async function (): i32 throws ConfigError { return await forward(); };
      const queued = forward();
      print("queued");
      try {
        await queued;
      } catch (error: ConfigError) {
        await yieldNow();
        print(error.code);
        print(error.formatStackTrace());
      }
      try {
        await callback();
      } catch (error: ConfigError) {
        print(error.code);
      }
      try {
        await invoke(plain);
      } catch (error: ConfigError) {
        print(error.code);
      }
      try {
        const arena = new ArenaMemory(false);
        memory (arena) {
          try { JSON.asString(JSON.parse("0").value); }
          catch (error: JsonError) { print(error.message); }
        }
      } catch (error) {
        print("unexpected");
      }
    }
  `);
  const traced = paper("run", "-O2");
  assert.equal(traced.status, 0, traced.stderr);
  assert.match(traced.stdout,
    /^queued\n17\n  at fail \(.+main\.paper:\d+:\d+\)\n  at forward \(.+main\.paper:\d+:\d+\)\n  at main \(.+main\.paper:\d+:\d+\)\n23\n17\nexpected a JSON string\n$/);
  const untraced = paper("run", "-O0", "--no-stack-trace");
  assert.equal(untraced.status, 0, untraced.stderr);
  assert.equal(untraced.stdout, "queued\n17\n\n23\n17\nexpected a JSON string\n");
});

test("cancelled and awaited task failures release the exception exactly once", t => {
  const paper = project(t, `
    class DroppedError extends Exception {
      tag: i32;
      constructor(tag: i32) { super("failure"); this.tag = tag; }
      drop(): void { print(this.tag); }
    }
    class Resource { tag: i32; drop(): void { print(this.tag); } }
    async function fail(tag: i32): void throws DroppedError {
      const resource = new Resource(tag + 10);
      throw new DroppedError(tag);
    }
    async function main(): void {
      cancel(fail(99));
      {
        const completed = fail(1);
        await yieldNow();
        cancel(completed);
      }
      {
        const cancelled = fail(2);
        await yieldNow();
        cancel(cancelled);
      }
      try {
        const resource = new Resource(20);
        await fail(3);
      } catch (error: DroppedError) {
        print(error.message);
      }
      print("done");
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\n1\n12\n2\n13\n20\nfailure\n3\ndone\n");
});

test("Promise ownership transfers through parameters and return values", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    async function save(): void throws Fail {
      await yieldNow();
      throw new Fail("save failed");
    }
    async function report(): void { print("reported"); }
    function forward(task: move Promise<void, Fail>): Promise<void, Fail> {
      const local = move task;
      return move local;
    }
    function stop(move task: Promise<void, Fail>): void { cancel(task); }
    function background(task: move Promise<void>): void { detach task; }
    async function observe(task: move Promise<void, Fail>): void {
      try { await task; }
      catch (error: Fail) { print(error.message); }
    }
    async function main(): void {
      const cancelled = save();
      stop(move cancelled);
      background(report());
      const pass: (move Promise<void, Fail>) => Promise<void, Fail> = forward;
      const pending = save();
      const result = pass(move pending);
      await observe(move result);
      if (true) {
        const work = report();
        if (false) cancel(work); else await work;
      }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "reported\nsave failed\nreported\n");
});

test("Promise.all preserves input order and takes ownership of literal and grown task arrays", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    async function value(n: i32): i32 {
      if (n == 1) await yieldNow();
      print(n);
      return n;
    }
    async function say(): void { print("say"); }
    function transfer(tasks: move Promise<i32, Fail>[]): Promise<i32, Fail>[] {
      return move tasks;
    }
    async function main(): void {
      const first = value(1);
      const second = value(2);
      const result = await Promise.all([move first, move second]);
      print(result[0]);
      print(result[1]);
      try {
        const pending: Promise<i32, Fail>[] = [];
        for (let n = 3; n < 9; n++) pending.push(value(n));
        print(pending.length);
        const grown = await Promise.all(transfer(move pending));
        print(grown[5]);
      } catch (error: Fail) { print("unexpected"); }
      const empty: Promise<i32>[] = [];
      const values = await Promise.all(move empty);
      print(values.length);
      await Promise.all([say(), say()]);
      const stopped: Promise<void>[] = [say()];
      cancel(stopped);
      const stoppedGroup = Promise.all([say()]);
      cancel(stoppedGroup);
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n1\n1\n2\n6\n3\n4\n5\n6\n7\n8\n8\n0\nsay\nsay\n");
});

test("Promise.all cancels a blocked earlier task and drops completed results on failure", t => {
  const paper = project(t, `
    class Fail extends Exception {
      code: i32;
      constructor(code: i32) { super("failed"); this.code = code; }
    }
    class Other extends Exception {}
    class Resource { id: i32; drop(): void { print(this.id); } }
    async function blocked(gate: Channel<i32>): Resource throws Other {
      const resource = new Resource(11);
      await gate.receive();
      return move resource;
    }
    async function ready(): Resource { return new Resource(22); }
    async function fail(): Resource throws Fail {
      await yieldNow();
      throw new Fail(33);
    }
    async function main(): void {
      const gate = new Channel<i32>(1);
      try {
        try {
          await Promise.all([blocked(gate), ready(), fail()]);
        } catch (error: Other) { print("unexpected"); }
      } catch (error: Fail) {
        print(error.code);
        print(error.formatStackTrace());
      }
      print("done");
    }
  `);
  const result = paper("run", "-O0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout,
    /^11\n22\n33\n  at fail \(.+main\.paper:\d+:\d+\)\n  at main \(.+main\.paper:\d+:\d+\)\ndone\n$/);
});

test("task arrays enforce ownership and Promise.all preserves checked exceptions", t => {
  const cases = [
    ["const tasks = [save()];", /task array must be passed to Promise.all, cancelled or transferred/],
    ["const task = save(); await Promise.all([task]);", /ownership transfer requires an owned value/],
    ["const tasks = [save()]; await Promise.all(tasks);", /ownership transfer requires an owned value/],
    ["const tasks = [save()]; const clone = copy tasks; cancel(clone); cancel(tasks);", /cannot copy a task/],
    ["const tasks = [save()]; await Promise.all(move tasks); cancel(tasks);", /already moved/],
    ["const tasks = [save()]; detach tasks;", /expected a task handle/],
    ["await Promise.all([save(), number()]);", /same result type/],
    ["const tasks: Promise<void>[] = []; tasks.push(fail()); cancel(tasks);", /does not match the array/],
    ["await Promise.all([save(), fail()]);", /exception.*Fail|Fail.*exception/i],
    ["detach Promise.all([save(), fail()]);", /detach requires a Promise without checked exceptions/],
  ];
  for (const [body, diagnostic] of cases) {
    const paper = project(t, `
      class Fail extends Exception {}
      async function save(): void {}
      async function fail(): void throws Fail {}
      async function number(): i32 { return 1; }
      async function main(): void { ${body} }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, diagnostic, body);
  }
});

test("requires every owned Promise to be consumed on every exit path", t => {
  const cases = [
    ["", 'const task = save(); print("done");'],
    ["function flag(): bool { return true; }", "const task = save(); if (flag()) cancel(task);"],
    ["function flag(): bool { return true; }", "const task = save(); if (flag()) return; cancel(task);"],
    ["", "while (true) { const task = save(); break; }"],
    ["", "while (true) { const task = save(); continue; }"],
    ["", "let task = save(); task = save(); cancel(task);"],
    ["function run(task: move Promise<void, Fail>): void {}", "const task = save(); run(move task);"],
    ['function fail(): void throws Fail { throw new Fail("failed"); }',
      "try { const task = save(); fail(); cancel(task); } catch (error: Fail) {}"],
  ];
  for (const [extra, body] of cases) {
    const paper = project(t, `
      class Fail extends Exception {}
      async function save(): void throws Fail {}
      ${extra}
      async function main(): void { ${body} }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /task must be awaited, detached, cancelled or transferred on every path/);
  }
});

test("rejects a move argument that a later checked exception could discard", t => {
  const paper = project(t, `
    class Fail extends Exception {}
    async function save(): void {}
    function number(): i32 throws Fail { throw new Fail("failed"); }
    function run(task: move Promise<void>, value: i32): void { cancel(task); }
    async function main(): void {
      try { run(save(), number()); }
      catch (error: Fail) {}
    }
  `);
  const result = paper("check");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /a throwing argument would discard a task argument/);
});

test("detach drains tasks after main and drops their results", t => {
  const paper = project(t, `
    class DroppedError extends Exception {
      drop(): void { print("dropped exception"); }
    }
    class Result {
      drop(): void { print("dropped result"); }
    }
    async function report(): void {
      await yieldNow();
      print("reported");
    }
    async function save(): Result {
      await yieldNow();
      print("saved");
      detach report();
      return new Result();
    }
    async function fail(): void throws DroppedError {
      await yieldNow();
      throw new DroppedError("failure");
    }
    async function recover(): void {
      try { await fail(); }
      catch (error: DroppedError) { print(error.message); }
    }
    async function main(): void {
      detach save();
      const task = recover();
      detach task;
      print("main returned");
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "main returned\nsaved\ndropped result\nfailure\ndropped exception\nreported\n");
});

test("detached tasks are cancelled on executor deadlock", t => {
  const paper = project(t, `
    class Resource { drop(): void { print("released"); } }
    async function blocked(channel: Channel<i32>): void {
      const owner = new Resource();
      await channel.receive();
    }
    async function main(): void {
      const channel = new Channel<i32>(1);
      detach blocked(channel);
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /runtime error: async deadlock/);
  assert.equal(result.stdout, "released\n");
});

test("rejects implicit task discard and checks ownership at detach", t => {
  const cases = [
    ["save();", /task result must be stored, awaited or explicitly detached/],
    ["(save());", /task result must be stored, awaited or explicitly detached/],
    ["detach 42;", /expected a task handle/],
    ["const task = save(); detach task; detach task;", /moved|uninitialized/],
  ];
  for (const [body, diagnostic] of cases) {
    const paper = project(t, `
      async function save(): void {}
      async function main(): void { ${body} }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
});

test("rejects detach for promises with checked exceptions", t => {
  for (const [body, diagnostic] of [
    ["detach fail();", /detach requires a Promise without checked exceptions/],
    ["const task: Promise<void, Bad> = fail(); detach task;", /detach requires a Promise without checked exceptions/],
    ['const callback = async (): void throws Bad => { throw new Bad("bad"); }; detach callback();',
      /detach requires a Promise without checked exceptions/],
    ["fail();", /task with checked exceptions must be stored, awaited or explicitly cancelled/],
  ]) {
    const paper = project(t, `
      class Bad extends Exception {}
      async function fail(): void throws Bad { throw new Bad("bad"); }
      async function main(): void { ${body} }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
});

test("await checks declared errors for promises and callable values", t => {
  const cases = [
    ["const task = fail(); await task;", /checked exception Bad must be caught or declared/],
    ["const callback = async (): void throws Bad => { throw new Bad(\"bad\"); }; await callback();",
      /checked exception Bad must be caught or declared/],
    ["const task: Promise<void> = fail();", /incompatible type/],
    ["const callback: async () => void = fail;", /incompatible type/],
  ];
  for (const [body, diagnostic] of cases) {
    const paper = project(t, `
      class Bad extends Exception {}
      async function fail(): void throws Bad { throw new Bad("bad"); }
      async function main(): void { ${body} }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
});

test("async unwinding drops expression temporaries before the owners in the task frame", t => {
  const paper = project(t, `
    class Bad extends Exception {}
    class Resource { tag: i32; drop(): void { print(this.tag); } }
    function fail(): i32 throws Bad { throw new Bad("failed"); }
    function accept(move resource: Resource, value: i32): void {}
    async function main(): void {
      const state = new Mutex<i32>(0);
      try {
        lock (state) as value {
          value = 42;
          const local = new Resource(2);
          accept(new Resource(1), fail());
        }
      } catch (error: Bad) {
        lock (state) as value { print(value); }
      }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n42\n");
});

test("catches inside memory scopes and copies exceptions before closing crossed domains", t => {
  const paper = project(t, `
    import { JSON, JsonError } from "std:json";
    class ConfigError extends Exception {
      path: string;
      constructor(path: string) {
        super("bad config");
        this.path = copy path;
      }
    }
    function load(): void throws ConfigError {
      const source = new ArenaMemory();
      memory (source) {
        throw new ConfigError("app.json");
      }
    }
    function main(): void {
      const local = new ArenaMemory(false);
      memory (local) {
        const parsed = JSON.parse("[]");
        try {
          JSON.get(parsed.value, "port");
        } catch (error: JsonError) {
          print(error.message);
        }
      }
      print(memoryLogical(local));
      const target = new ArenaMemory();
      memory (target) {
        try {
          load();
        } catch (error: ConfigError) {
          print(error.path);
          print(error.formatStackTrace().length > 0);
        }
      }
      print(memoryLogical(target));
      try {
        const source = new ArenaMemory();
        memory (source) {
          const parsed = JSON.parse("0");
          JSON.asString(parsed.value);
        }
      } catch (error: JsonError) {
        print(error.message);
      }
    }
  `);
  const expected = "expected a JSON object\n0\napp.json\ntrue\n0\nexpected a JSON string\n";
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
});

test("rejects escaping exceptions from a statically non-exportable domain", t => {
  const cases = [
    'throw new Fail("in the arena");',
    'load();',
    'JSON.get(JSON.parse("[]").value, "port");',
  ];
  for (const body of cases) {
    const paper = project(t, `
      import { JSON } from "std:json";
      class Fail extends Exception {}
      function load(): void throws Fail { throw new Fail("in the arena"); }
      function main(): void {
        const arena = new ArenaMemory((false));
        try {
          memory (arena) { ${body} }
        } catch (error) {
          print(error.message);
        }
      }
    `);
    const result = paper("check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /error: exception would leave a non-exportable memory domain; catch it inside that domain/);
  }
  const propagated = project(t, `
    function load(): void throws Exception {
      const domain = new TieredMemory(65536, false);
      memory (domain) { throw new Exception("in the domain"); }
    }
    function main(): void {
      try { load(); } catch (error) { print(error.message); }
    }
  `);
  const result = propagated("check");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /exception would leave a non-exportable memory domain/);
});

test("checks exception export at runtime when the manager flag is dynamic", t => {
  const paper = project(t, `
    function run(exportable: bool): void {
      try {
        const arena = new ArenaMemory(exportable);
        memory (arena) {
          throw new Exception("in the arena");
        }
      } catch (error) {
        print(error.message);
      }
    }
    function main(): void {
      run(true);
      run(false);
    }
  `);
  const result = paper("run");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "in the arena\n");
  assert.match(result.stderr, /source memory domain forbids export/);
});

test("propagates a custom exception through synchronous calls and can omit its stack trace", t => {
  const paper = project(t, `
    class ConfigException extends Exception {
      path: string;
      constructor(path: string) {
        super("missing config");
        this.path = copy path;
      }
    }
    function load(): i32 throws ConfigException { throw new ConfigException("app.json"); }
    function start(): void throws Exception { print(load()); }
    function main(): void {
      try {
        start();
        print("unreachable");
      } catch (error: Exception) {
        print(error.message);
        const trace = error.formatStackTrace();
        print(trace.length == 0);
        if (trace.length > 0) print(trace);
      }
      try { load(); } catch (error: ConfigException) { print(error.path); }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^missing config\nfalse\n  at load \(.+main\.paper:\d+:\d+\)\n  at start \(.+main\.paper:\d+:\d+\)\n  at main \(.+main\.paper:\d+:\d+\)\napp\.json\n$/);
  const withoutTrace = paper("run", "--no-stack-trace");
  assert.equal(withoutTrace.status, 0, withoutTrace.stderr);
  assert.equal(withoutTrace.stdout, "missing config\ntrue\napp.json\n");
  const c = paper("emit-ir", "--stage", "c", "--no-stack-trace");
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /^#define P_NO_STACK_TRACE 1$/m);
  assert.doesNotMatch(c.stdout, /P_exception_(start|frame)\(/);
  const mir = paper("emit-ir", "--stage", "mir");
  assert.equal(mir.status, 0, mir.stderr);
  const ir = JSON.parse(mir.stdout);
  const load = ir.functions.find(fn => fn.name === "load");
  assert.equal(load.throws.length, 1);
  assert.ok(load.blocks.some(block => block.term.kind === "throw"));
});

test("preserves the dynamic payload when rethrowing and drops owners on exception edges", t => {
  const paper = project(t, `
    class Resource { drop(): void { print("released"); } }
    class Detailed extends Exception {
      code: i32;
      constructor(code: i32) {
        super("failure");
        this.code = code;
      }
      drop(): void { print("dropped exception"); }
    }
    function boom(move value: Resource): void throws Detailed { throw new Detailed(42); }
    function use(move value: Resource, number: i32): void {}
    function fail(): i32 throws Detailed { throw new Detailed(5); }
    function main(): void {
      const state = new Mutex<i32>(0);
      try {
        try { boom(new Resource()); }
        catch (error: Exception) { throw move error; }
      } catch (error: Exception) {
        print(error.message);
      }
      try {
        lock (state) as value {
          value = 7;
          use(new Resource(), fail());
        }
      }
      catch (error: Detailed) { print(error.code); }
      lock (state) as value { print(value); }
    }
  `);
  const result = paper("run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "released\nfailure\ndropped exception\nreleased\n5\ndropped exception\n7\n");
});

test("throwing new arguments release earlier owners before catch and skip construction", t => {
  const paper = project(t, `
    class Resource {
      id: i32;
      drop(): void { print(this.id); }
    }
    class Explicit {
      resource: Resource;
      number: i32;
      constructor(move resource: Resource, number: i32, last: i32) {
        this.resource = move resource;
        this.number = number + last;
        print(42);
      }
      drop(): void { print(43); }
    }
    class Positional {
      resource: Resource;
      number: i32;
      last: i32;
      drop(): void { print(44); }
    }
    function first(id: i32): Resource {
      print(id + 10);
      return new Resource(id);
    }
    function number(failure: bool): i32 throws Exception {
      print(20);
      if (failure) throw new Exception("bad argument");
      return 1;
    }
    function last(): i32 { print(30); return 2; }
    function main(): void {
      try { new Explicit(first(1), number(true), last()); }
      catch (error) { print(error.message); }
      try { new Positional(first(2), number(true), last()); }
      catch (error) { print(error.message); }
      try { new Explicit(first(3), number(false), last()); }
      catch (error) { print(error.message); }
      try { new Positional(first(4), number(false), last()); }
      catch (error) { print(error.message); }
      try { const record = { resource: first(5), number: number(true), last: last() }; }
      catch (error) { print(error.message); }
    }
  `);
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "11\n20\n1\nbad argument\n12\n20\n2\nbad argument\n" +
      "13\n20\n30\n42\n43\n3\n14\n20\n30\n44\n4\n15\n20\n5\nbad argument\n");
  }
});

test("rejects escaping, uncovered, and wrongly typed exceptions", t => {
  const prefix = 'function fail(): void throws Exception { throw new Exception("failure"); }\n';
  for (const [source, error] of [
    [prefix + "function main(): void { fail(); }", /must be caught or declared/],
    [prefix + "function main(): void throws Exception { fail(); }", /main must catch every exception/],
    ["function main(): void { throw 1; }", /throw requires an Exception/],
    [prefix + "function main(): void { try { fail(); } catch (e: i32) {} }", /catch requires an Exception/],
    [prefix + "function ignored(): void { fail(); } function main(): void {}", /must be caught or declared/],
    [prefix + "function a(): void throws i32 { fail(); } function main(): void {}", /throws requires an Exception/],
    [prefix + "function main(): void { const call = fail; call(); }", /must be caught or declared/],
  ]) {
    const result = project(t, source)("check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
});

test("checks and routes distinct declared types across nested catches", t => {
  const paper = project(t, `
    class Missing extends Exception { constructor() { super("missing"); } }
    class Invalid extends Exception { constructor() { super("invalid"); } }
    class Loader {
      load(mode: i32): i32 throws Missing, Invalid {
        if (mode == 0) throw new Missing();
        if (mode == 1) throw new Invalid();
        return 2;
      }
    }
    function main(): void {
      const loader = new Loader();
      try {
        try {
          print(loader.load(2));
          print(loader.load(1));
        } catch (error: Missing) { print(error.message); }
      } catch (error) { print(error.message); }
    }
  `);
  const result = paper("run", "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\ninvalid\n");
});
