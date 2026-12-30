import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-templates-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(command, text, ...flags) {
  const source = join(dir, "main.paper");
  writeFileSync(source, text);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, source, ...flags],
    { cwd: dir, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("templates interpolate scalars, preserve evaluation order and handle nested expressions", () => {
  const source = [
    'function step(value: i32): i32 { print(value); return value; }',
    'function main(): void {',
    '  const name = "Paper";',
    '  print(`Hello ${name}! ${step(1)} ${step(2)} ${true} ${3.14}`);',
    '  print(`${({ value: `nested ${3 + 4}` }).value /* } */}`);',
    '  print(``.length);',
    '  print(`{` + `}`);',
    '  print(`as`);',
    '  print(`first',
    'second`);',
    '  print(`a',
    'b`.length);',
    '  print(`\\${ignored} \\` \\u{1f642}`);',
    '}',
  ].join("\r\n");
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", source, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1\n2\nHello Paper! 1 2 true 3.14\nnested 7\n0\n{}\nas\nfirst\nsecond\n3\n${ignored} ` 🙂\n");
  }
});

test("tags receive cooked text segments and typed arguments, and can return a non-string", () => {
  const source = [
    "struct Item { value: i32; }",
    "function tag(parts: string[], item: Item, enabled: bool): i32 {",
    "  print(parts.length);",
    "  print(parts[0].length);",
    "  print(parts[1]);",
    "  print(parts[2].length);",
    "  if (enabled) return item.value;",
    "  return 0;",
    "}",
    "function choose(): (string[], Item, bool) => i32 { print(1); return tag; }",
    "function item(): Item { print(2); return { value: 42 }; }",
    "function enabled(): bool { print(3); return true; }",
    "function literal(move parts: string[]): string { return copy parts[0]; }",
    "function main(): void {",
    "  print(choose()`${item()}\\x2f${enabled()}`);",
    "  print(literal`a\\u{62}c`);",
    "}",
  ].join("\n");
  const result = paper("run", source, "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n3\n3\n0\n/\n0\n42\nabc\n");
});

test("single and double quotes share escapes, line continuations and UTF-8 output", () => {
  const result = paper("run", [
    "function main(): void {",
    "  print('say \"hi\"');",
    '  print("it\'s ok");',
    String.raw`  print("a\"b" == 'a"b');`,
    String.raw`  print('a\'b' == "a'b");`,
    String.raw`  print('\u{1F642}' == "\uD83D\uDE42");`,
    String.raw`  print("\x41\0".length);`,
    "  print('line\\",
    "wrap');",
    "  print(\"line\\",
    "wrap\");",
    "}",
  ].join("\r\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'say "hi"\nit\'s ok\ntrue\ntrue\ntrue\n2\nlinewrap\nlinewrap\n');
});

test("malformed literals and incompatible tags produce source diagnostics", () => {
  for (const [source, message] of [
    ['function main(): void { print(`unclosed); }', /unterminated template literal/],
    ['function main(): void { print(`hello ${1', /unterminated template substitution/],
    ['function main(): void { print(`${true `); }', /unterminated template literal/],
    ['function main(): void { print(`${[1, 2]}`); }', /template substitution requires/],
    ['function main(): void { const text = "a"; text`b`; }', /tag is not callable/],
    ['function tag(value: i32): void {} function main(): void { tag`a`; }', /requires string\[\]/],
    ['function tag(value: string[]): void {} function main(): void { tag`${1}`; }', /too many template substitutions/],
    ['function tag(value: string[], item: i32): void {} function main(): void { tag`a`; }', /too few template substitutions/],
    ['function tag(value: string[], item: i32): void {} function main(): void { tag`${true}`; }', /incompatible type/],
    [String.raw`function main(): void { print("\u{110000}"); }`, /Unicode code point is out of range/],
    [String.raw`function main(): void { print("\u{}"); }`, /expected a Unicode code point/],
    [String.raw`function main(): void { print("\x1"); }`, /incomplete hexadecimal string escape/],
    [String.raw`function main(): void { print("\012"); }`, /legacy octal or decimal string escape/],
  ]) {
    const result = paper("check", source);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /main\.paper:1:\d+: error:/);
    assert.match(result.stderr, message);
  }
});
