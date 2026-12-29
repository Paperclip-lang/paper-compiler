import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-switch-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command, ...options) {
  const file = join(dir, name + ".paper");
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, file, ...options],
    { cwd: root, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function stdout(result) {
  return result.stdout.replaceAll("\r\n", "\n");
}

test("switch selects numeric cases in order, evaluates the selector once and falls through", () => {
  const source = `
    function value(): u64 { print(10); return 18446744073709551615; }
    function label(n: u64): u64 { print(n); return n; }
    function classify(real: f32): i32 {
      switch (real) {
        default: return 90;
        case -0.0: return 91;
        case 1.25: return 92;
      }
    }
    function main(): void {
      switch (value()) {
        default: print(0); break;
        case label(1): print(2); break;
        case label(18446744073709551615): print(3);
        case label(6): print(4); break;
      }
      switch (8) {
        case 1: print(9);
      }
      print(classify(1.25));
      print(classify(0.0));
      print(classify(2.0));
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("number", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(stdout(run), "10\n1\n18446744073709551615\n3\n4\n92\n91\n90\n");
  }
});

test("bytewise string matches and default work with managed domain buffers", () => {
  const source = String.raw`
    function show(text: string): void {
      switch (text.trim()) {
        case "": print(0); break;
        default: print(1);
        case "é\0猫":
        case "猫": print(2); break;
        case "e\u0301": print(3);
      }
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        show("  é\0猫 ");
        show(" ");
        show("unknown");
        show("e\u0301");
      }
      print(memoryLogical(storage));
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("text", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(stdout(run), "2\n0\n1\n2\n3\n0\n");
  }
});

test("nested switches clean up each arm and target break and continue correctly", () => {
  const source = `
    class Trace { id: i32; drop(): void { print(this.id); } }
    async function main(): i32 {
      for (let i = 0; i < 3; i++) {
        const outer = new Trace(10 + i);
        switch (i) {
          case 0:
            const inner = new Trace(20);
            await yieldNow();
            continue;
          case 1:
            const inner = new Trace(21);
            switch ("nested" + "!") {
              case "nested!": await yieldNow(); break;
              default: return 9;
            }
            while (true) { break; }
            break;
          default:
            const inner = new Trace(22);
            return 0;
        }
        print(30);
      }
      return 8;
    }`;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("nested", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(stdout(run), "20\n10\n21\n30\n11\n22\n12\n");
  }
});

test("switch integrates definite initialization and selector loans with HIR and MIR", () => {
  const source = `
    function classify(text: string): i32 {
      let result: i32;
      switch (text) {
        case "a": result = 1; break;
        default: result = 2;
      }
      return result;
    }
    function main(): void { print(classify("a")); }`;
  const run = paper("flow", source, "run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(stdout(run), "1\n");
  const hir = paper("flow", source, "emit-ir", "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  const statement = JSON.parse(hir.stdout).functions.find(fn => fn.name === "classify").body.body[1];
  assert.equal(statement.kind, "switch");
  assert.deepEqual(statement.body.map(arm => arm.kind), ["case", "default"]);
  const mir = paper("flow", source, "emit-ir", "--stage", "mir");
  assert.equal(mir.status, 0, mir.stderr);
  const fn = JSON.parse(mir.stdout).functions.find(fn => fn.name === "classify");
  const term = fn.blocks.find(block => block.term.kind === "case").term;
  assert.ok(fn.expressions.some(expr => expr.id === term.selector && expr.type.kind === "string"));
  assert.ok(fn.blocks.some(block => block.id === term.no));
  assert.ok(fn.blocks.some(block => block.id === term.yes));
  for (const [i, body, diagnostic] of [
    [0, 'let n: i32; switch (1) { case 1: n = 1; break; } print(n);', /may be uninitialized/],
    [1, 'const text = "a"; switch (text) { case consume(move text): break; }', /conflicting access while a borrow is live/],
    [2, 'switch (1) { default: break; default: break; }', /duplicate default/],
    [3, 'switch (1) { case "a": break; }', /incompatible type/],
    [4, 'switch (true) { default: break; }', /switch requires a number or string/],
    [5, 'switch (1) { case 1: continue; }', /continue requires an enclosing loop/],
  ]) {
    const result = paper("invalid-" + i, `
      function consume(move text: string): string { return move text; }
      function main(): void { ${body} }
    `, "check");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
  const unclosed = paper("unclosed", "function main(): void { switch (1) { case 1: print(1);", "check");
  assert.equal(unclosed.status, 1, unclosed.stderr);
  assert.match(unclosed.stderr, /expected '}' to end switch|unexpected end of file/);
});
