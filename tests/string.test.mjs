import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-string-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command, optimize = "-O0") {
  const file = join(dir, name + ".paper");
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, file, optimize],
    { cwd: root, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

test("string operators borrow their operands and preserve left-to-right evaluation", () => {
  const source = String.raw`
    function left(): string { print(1); return "é\0"; }
    function right(): string { print(2); return "猫"; }
    function main(): void {
      const result = left() + right();
      print(result.length);
      print(result[0]);
      print(result == "é\0猫");
      print(result != "é\0犬");
      print(result != "é\0猫");
      print(("a" + "b" + "c") == "abc");
      print("" + result + "");
    }`;
  for (const optimize of ["-O0", "-O2"]) {
    const run = paper("operators", source, "run", optimize);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "1\n2\n6\n195\ntrue\ntrue\nfalse\ntrue\né\0猫\n");
  }
  const rejected = paper("conflict", `
    function consume(move text: string): string { return move text; }
    function main(): void {
      const text = "a";
      print(text + consume(move text));
    }`, "check");
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /conflicting access while a borrow is live/);
});

test("includes searches literal UTF-8 bytes and handles empty and embedded NUL strings", () => {
  const run = paper("includes", String.raw`
    function main(): void {
      print("é猫\0tail".includes("猫\0"));
      print("aaaaab".includes("aaab"));
      print("é猫".includes("犬"));
      print("a".includes("ab"));
      print("".includes(""));
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "true\ntrue\nfalse\nfalse\ntrue\n");
});

test("slicing, trim and splitting respect UTF-8 byte boundaries and empty values", () => {
  const run = paper("methods", String.raw`
    function main(): void {
      const text = "é猫🏠";
      print(text.slice(2, 5));
      print(text[2:5]);
      print(text[:2]);
      print(text[5:]);
      print(text.slice(9).length);
      print("\u3000\u00a0 café \n".trim());
      print("   ".trim().length);
      const parts = "::é::::猫::".split("::");
      print(parts.length);
      print(parts[0].length);
      print(parts[1]);
      print(parts[2].length);
      print(parts[3]);
      print(parts[4].length);
      const characters = "é🏠".split("");
      print(characters.length);
      print(characters[0]);
      print(characters[1]);
      print("".split("").length);
      print("".split(",").length);
      print("a,b".split(",")[1].trim());
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trimEnd().split("\n"),
    ["猫", "猫", "é", "🏠", "0", "café", "0", "5", "0", "é", "0", "猫", "0", "2", "é", "🏠", "0", "1", "b"]);
  for (const [i, expression, diagnostic] of [
    [0, '"é".slice(1)', /UTF-8 character boundaries/],
    [1, '"abc"[-1:2]', /bounds are out of range/],
    [2, '"abc".slice(2, 1)', /bounds are out of range/],
    [3, '"abc".slice(0, 4)', /bounds are out of range/],
  ]) {
    const error = paper("bounds-" + i, `function main(): void { print(${expression}); }`, "run");
    assert.equal(error.status, 1, error.stderr);
    assert.match(error.stderr, /bounds-\d\.paper:1:\d+: runtime error:/);
    assert.match(error.stderr, diagnostic);
  }
});

test("string operations work on tiered buffers and enforce export when producing text", () => {
  const large = "é".repeat(2200);
  const run = paper("tiered", `
    function main(): void {
      const tier = new TieredMemory(24576);
      let result: string;
      memory (tier) {
        const input = " " + "${large}" + "::猫 ";
        const parts = input.trim().split("::");
        print(parts[0].length);
        print(parts[1]);
        result = copy (parts[0].slice(4398) + parts[1]);
      }
      print(result);
      print(memoryLogical(tier));
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "4400\n猫\né猫\n0\n");
  const prefix = `
    function main(): void {
      const restricted = new OpaqueMemory(false);
      memory (restricted) {
        const protectedText = "é,猫";
        const protectedSeparator = ",";
        const target = new HeapMemory();
        memory (target) {`;
  const allowed = paper("borrow-across-domain", prefix + `
    print(protectedText == "é,猫");
    print(protectedText.includes(",猫"));
    print("first,second".split(protectedSeparator)[1]);
    } } }`, "run");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "true\ntrue\nsecond\n");
  for (const [i, expr] of ['protectedText + ""', "protectedText.slice(0, 2)", "protectedText.trim()", 'protectedText.split(",")'].entries()) {
    const denied = paper("string-export-" + i, prefix + expr + "; } } }", "run");
    assert.equal(denied.status, 1, denied.stderr);
    assert.match(denied.stderr, /source memory domain forbids export/);
  }
});

test("explicit extension imports resolve methods by receiver type and remain local to the module", () => {
  writeFileSync(join(dir, "text-tools.paper"), `
    export function decorate(text: string, marker: string): string { return marker + text + marker; }
    export function defaultTrim(text: string): string { return "override"; }
    export function note(text: string): void { print(text); }
    export function noReceiver(): i32 { return 7; }
  `);
  writeFileSync(join(dir, "number-tools.paper"), `
    export function decorate(value: i32, offset: i32): i32 { return value + offset; }
  `);
  const run = paper("extensions", `
    import extension { decorate as wrap, defaultTrim as trim } from "./text-tools";
    import extension { decorate as wrap } from "./number-tools";
    function main(): void {
      print("é".wrap("*"));
      print((7).wrap(4));
      print(" a ".trim());
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "*é*\n11\na\n");

  writeFileSync(join(dir, "indirect.paper"), `
    export function outside(): void { print("a".wrap("*")); }
  `);
  const local = paper("no-leak", `
    import extension { decorate as wrap } from "./text-tools";
    import { outside } from "./indirect";
    function main(): void { outside(); }
  `, "check");
  assert.equal(local.status, 1, local.stderr);
  assert.match(local.stderr, /indirect\.paper:\d+:\d+: error: unknown string member/);

  const effect = paper("extension-effect", `
    import extension { note } from "./text-tools";
    pure function announce(text: string): void { text.note(); }
    function main(): void {}
  `, "check");
  assert.equal(effect.status, 1, effect.stderr);
  assert.match(effect.stderr, /pure function 'announce' has effects: io/);

  const missing = paper("extension-receiver", `
    import extension { noReceiver } from "./text-tools";
    function main(): void {}
  `, "check");
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /extension functions need a receiver parameter/);

  const ambiguous = paper("extension-ambiguous", `
    import extension { decorate as wrap, note as wrap } from "./text-tools";
    function main(): void { "a".wrap("*"); }
  `, "check");
  assert.equal(ambiguous.status, 1, ambiguous.stderr);
  assert.match(ambiguous.stderr, /ambiguous extension method/);
});
