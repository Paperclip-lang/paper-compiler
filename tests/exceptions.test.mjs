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

test("crossing a memory domain with an exception respects its export policy", t => {
  const paper = project(t, `
    function main(): void {
      try {
        const arena = new ArenaMemory(false);
        memory (arena) {
          throw new Exception("in the arena");
        }
      } catch (error) {
        print(error.message);
      }
    }
  `);
  const result = paper("run");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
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
    [prefix + "function main(): void { const call = fail; }", /must be called directly/],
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
