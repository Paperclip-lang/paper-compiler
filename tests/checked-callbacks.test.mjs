import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));

function compile(t, source, command = "run") {
  const dir = mkdtempSync(join(tmpdir(), "paper-checked-callbacks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "main.paper");
  writeFileSync(file, source);
  writeFileSync(join(dir, "ops.paper"), `
    export function checkedMap<T, U, E>(values: T[], transform: scoped (T) => U throws E): U[] throws E {
      const result: U[] = [];
      for (const value of values) result.push(transform(value));
      return move result;
    }
  `);
  const result = spawnSync(process.execPath, [cli, command, file, "-O2"], {
    cwd: dir, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("generic extensions infer checked errors from a callback and propagate them", t => {
  const result = compile(t, `
    import extension { checkedMap as map } from "./ops";
    class Fail extends Exception {}
    class Item { value: i32; drop(): void { print(this.value); } }
    function parse(value: i32): Item throws Fail {
      if (value == 2) throw new Fail("bad");
      return new Item(value);
    }
    function main(): void {
      const values: i32[] = [1, 2, 3];
      const doubled = values.map(value => value * 2);
      print(doubled[2]);
      try {
        values.map(value => parse(value));
      } catch (error: Fail) {
        print(error.message);
      }
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "6\n1\nbad\n");
});

test("plain and scoped callback values use checked exception propagation", t => {
  const result = compile(t, `
    class Fail extends Exception {}
    function parse(): i32 throws Fail { throw new Fail("plain"); }
    function apply(f: scoped () => i32 throws Fail): i32 throws Fail { return f(); }
    function main(): void {
      const plain = parse;
      try { print(plain()); }
      catch (error: Fail) { print(error.message); }
      const message = "scoped";
      try {
        print(apply(() => { throw new Fail(copy message); }));
      } catch (error: Fail) { print(error.message); }
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "plain\nscoped\n");
});

test("the call site must cover the callback's checked errors", t => {
  const result = compile(t, `
    import extension { checkedMap as map } from "./ops";
    class Fail extends Exception {}
    function parse(value: i32): i32 throws Fail { throw new Fail("bad"); }
    function main(): void {
      const values: i32[] = [1];
      values.map(value => parse(value));
    }
  `, "check");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /checked exception Fail must be caught or declared/);
  assert.match(result.stderr, /main\.paper:7:/);
});

test("generic callbacks preserve all errors through a nested generic call", t => {
  const result = compile(t, `
    import extension { checkedMap as map } from "./ops";
    class First extends Exception {}
    class Second extends Exception {}
    function parse(value: i32): i32 throws First, Second {
      if (value == 0) throw new First("first");
      throw new Second("second");
    }
    function transform<T, U, E>(values: T[], f: scoped (T) => U throws E): U[] throws E {
      return values.map<T, U, E>(f);
    }
    function main(): void {
      const values: i32[] = [1];
      try {
        try { transform(values, value => parse(value)); }
        catch (error: First) { print(error.message); }
      } catch (error: Second) { print(error.message); }
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "second\n");
});
