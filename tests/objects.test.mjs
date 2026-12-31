import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const driver = fileURLToPath(new URL("../bin/paper.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "paper-objects-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(command, name, source, ...flags) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, source);
  const result = spawnSync(process.execPath, [driver, command, path, ...flags], { encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  return result;
}

function output(result, expected) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replaceAll("\r\n", "\n").trimEnd(), expected);
}

test("infers fixed field types and preserves owned nested values", () => {
  const source = `
    function main(): void {
      let a = { a: 123, b: 'hello' };
      const number: i32 = a.a;
      const words: string = copy a.b;
      const child = { message: move a, flags: [1, 2] };
      const parent = { child: copy child };
      let other = { flags: [3, 4], message: { b: 'world', a: 456 } };
      other = copy child;
      other.message.a = 321;
      other.message.b = 'changed';
      print(number);
      print(words);
      print(other.message.a);
      print(other.message.b);
      print(parent.child.message.a);
      print(parent.child.message.b);
      print(parent.child.flags[1]);
    }
  `;
  for (const opt of ["-O0", "-O2"]) {
    output(paper("run", "ownership", source, opt), "123\nhello\n321\nchanged\n123\nhello\n2");
  }
});

test("Object initialization evaluates fields in source order", () => {
  output(paper("run", "order", `
    function observe(n: i32): i32 { print(n); return n; }
    function main(): void {
      let value = { x: 0, y: 0 };
      value = { y: observe(1), x: observe(2) };
      print(value.x);
      print(value.y);
    }
  `), "1\n2\n2\n1");
});

test("copies inferred Objects into the destination memory domain", () => {
  output(paper("run", "domains", `
    function main(): void {
      const domain = new ArenaMemory();
      const outside = {child: {text: 'owned'}};
      memory (domain) {
        const inside = {child: copy outside.child};
        print(inside.child.text);
      }
      print(outside.child.text);
    }
  `), "owned\nowned");
});

test("builds JsonValue in bindings and function arguments", () => {
  output(paper("run", "json", `
    import { JSON, JsonValue } from "std:json";
    function show(value: JsonValue): void { print(JSON.stringify(value)); }
    function main(): void {
      let json: JsonValue = {a:123, b:'hello'};
      show(json);
      const text = 'world';
      json = {nested: {ok: true}, values: [1, text, null, {}, []], original: copy json, text: move text};
      show(json);
      show({answer: 42, empty: {}});
      const record = {inner: {value: 'native'}, empty: {}};
      print(JSON.stringify(record));
      try {
        print(JSON.asBool(JSON.get(JSON.get(json, 'nested'), 'ok')));
      } catch (error) {
        print(error.message);
      }
      show({x: 1, y: 2});
      show({y: 3, x: 4});
    }
  `), [
    '{"a":123,"b":"hello"}',
    '{"nested":{"ok":true},"values":[1,"world",null,{},[]],"original":{"a":123,"b":"hello"},"text":"world"}',
    '{"answer":42,"empty":{}}',
    '{"inner":{"value":"native"},"empty":{}}',
    "true",
    '{"x":1,"y":2}',
    '{"y":3,"x":4}',
  ].join("\n"));
});

test("rejects invalid fields and ownership transfers with source locations", () => {
  const cases = [
    ["const value = {name: 1, name: 2};", /duplicate field initializer/],
    ["const text = 'hi'; const value = {text: text};", /use move or copy/],
    ["const text = 'hi'; const value = {text: move text}; print(text);", /moved/],
    ["let value = {x: 1}; value = {y: 2};", /unknown field/],
    ["let value = {x: 1}; value = {};", /missing elements/],
    ["let value = {x: 1}; value = {x: 'hi'};", /incompatible type/],
    ["const value = {x: 1}; print(value.missing);", /unknown Object field/],
    ["const value: JsonValue = {x: new Box(1)};", /cannot stringify this type/],
    ["const domain = new ArenaMemory(); const text = 'hi'; memory (domain) { const value = {text: move text}; }", /crosses memory domains/],
  ];
  for (const [index, [body, message]] of cases.entries()) {
    const result = paper("check", "invalid-" + index, `
      import { JsonValue } from "std:json";
      class Box { value: i32; }
      function main(): void { ${body} }
    `);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /\.paper:\d+:\d+:/);
    assert.match(result.stderr, message);
  }
});
