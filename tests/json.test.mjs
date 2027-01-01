import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const reference = resolve(process.env.PAPER_REFERENCE ?? join(root, "../paper-lang"));
const dir = mkdtempSync(join(tmpdir(), "paper-json-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function source(name, text) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, text);
  return path;
}

function paper(...args) {
  return invoke(process.execPath, [join(root, "bin/paper.mjs"), ...args]);
}

function original(...args) {
  return invoke(process.execPath, [join(reference, "dist/cli.js"), ...args]);
}

function lines(out) {
  return out.replaceAll("\r\n", "\n").trimEnd().split("\n");
}

test("contextual JSON.parse calls the matching static factory with checked effects", () => {
  const library = `
    import { JSON as Json, JsonValue, JsonError } from "std:json";
    class ConfigError extends Exception {}
    class Config {
      port: f64;
      static from(text: string): Config { return new Config(-1); }
      static from(json: JsonValue): Config throws ConfigError, JsonError {
        if (json.kind() == Json.Null) throw new ConfigError("expected config object");
        const port = json.q("server.port");
        return new Config(port.asNumber());
      }
    }
    function load(text: string): Config throws ConfigError, JsonError { return Json.parse(text); }
    function show(config: Config): void { print(config.port); }
  `;
  const result = paper("run", source("factory", library + `
    function main(): void {
      try {
        const config: Config = Json.parse('{"server":{"port":8080}}');
        show(config);
        show(Json.parse('{"server":{"port":9000}}'));
        const invalid = load('null');
        print(invalid.port);
      } catch (error) {
        print(error.message);
      }
      const syntax = Json.parse('{');
      print(syntax.ok);
    }
  `), "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result.stdout), ["8080", "9000", "expected config object", "false"]);

  const unchecked = paper("check", source("factory-unhandled", `
    import { JSON, JsonValue } from "std:json";
    class Config {
      static from(json: JsonValue): Config { return new Config(); }
    }
    function main(): void { const config: Config = JSON.parse('{}'); }
  `));
  assert.equal(unchecked.status, 1, unchecked.stderr);
  assert.match(unchecked.stderr, /JsonError must be caught or declared/);

  const invalid = paper("run", source("factory-syntax", `
    import { JSON, JsonValue, JsonError } from "std:json";
    class Config {
      static from(move json: JsonValue): Config {
        print("factory ran");
        return new Config();
      }
    }
    function main(): void {
      try { const config: Config = JSON.parse('{'); }
      catch (error: JsonError) {
        print(error.message);
        print(error.formatStackTrace().length > 0);
      }
      print("alive");
    }
  `));
  assert.equal(invalid.status, 0, invalid.stderr);
  assert.match(invalid.stdout, /expected.*\r?\ntrue\r?\nalive/);
  assert.doesNotMatch(invalid.stdout, /factory ran/);

  const wrongKind = paper("run", source("factory-wrong-kind", library + `
    function main(): void {
      try {
        try { show(load("[1]")); }
        catch (error: ConfigError) { print(error.message); }
      } catch (error: JsonError) { print(error.message); }
      print("alive");
    }
  `));
  assert.equal(wrongKind.status, 0, wrongKind.stderr);
  assert.deepEqual(lines(wrongKind.stdout), ["expected a JSON object", "alive"]);

  const wrongPort = paper("run", source("factory-wrong-port", library + `
    function main(): void {
      try { show(load('{"server":{"port":"invalid"}}')); }
      catch (error) { print(error.message); }
      print("alive");
    }
  `));
  assert.equal(wrongPort.status, 0, wrongPort.stderr);
  assert.deepEqual(lines(wrongPort.stdout), ["expected a JSON number", "alive"]);
});

test("JSON paths support optional traversal, array indexes, and typed reads", () => {
  const result = paper("run", source("paths", `
    import { JSON, JsonValue, JsonError } from "std:json";
    function paths(): void throws JsonError {
      const json: JsonValue = {
        data: { hello: { number: 42.5, label: "ready", enabled: true }, nil: null },
        items: [{ value: 7 }, { value: 9 }]
      };
      print(json.q("data.hello?.number").asNumber());
      print(json.q("data.hello.label").asString());
      print(json.q("data.hello.enabled").asBool());
      print(JSON.q(json, "items[1].value").numberText());
      print(json.q("items?.[0].value").asNumber());
      print(json.q("items[9]?.value").kind() == JSON.Null);
      print(json.q("data.nil?.missing.more").kind() == JSON.Null);
      print(json.q("data.absent").kind() == JSON.Null);
      print(json.q("").kind() == JSON.Object);
      const keys = JSON.parse('{"é":{"x":1},"é":{"x":2}}');
      print(keys.value.q("é.x").asNumber());
    }
    function main(): void {
      try { paths(); } catch (error: JsonError) { print(error.message); }
    }
  `), "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result.stdout), ["42.5", "ready", "true", "9", "7", "true", "true", "true", "true", "2"]);

  for (const [name, statement, diagnostic] of [
    ["required", 'json.q("missing.leaf");', /expected a JSON object/],
    ["invalid", 'json.q("missing?.child[");', /expected an array index/],
    ["type", 'json.q("label").asNumber();', /expected a JSON number/],
    ["range", 'JSON.parse("1e999").value.asNumber();', /outside f64 range/],
  ]) {
    const failure = paper("run", source("path-" + name, `
      import { JSON, JsonValue, JsonError } from "std:json";
      function main(): void {
        const json: JsonValue = { label: "text" };
        try { ${statement} } catch (error: JsonError) { print(error.message); }
        print("alive");
      }
    `));
    assert.equal(failure.status, 0, failure.stderr);
    assert.match(failure.stdout, diagnostic);
    assert.equal(lines(failure.stdout).at(-1), "alive");
  }
  const unchecked = paper("check", source("path-unhandled", `
    import { JsonValue } from "std:json";
    function main(): void {
      const json: JsonValue = { label: "text" };
      json.q("label").asNumber();
    }
  `));
  assert.equal(unchecked.status, 1, unchecked.stderr);
  assert.match(unchecked.stderr, /JsonError must be caught or declared/);
});

function withCatch(program) {
  const opening = program.indexOf("function main(): void {") + "function main(): void {".length;
  const closing = program.lastIndexOf("}");
  return program.slice(0, opening) + "\n      try {" + program.slice(opening, closing) +
    "} catch (error) { print(error.message); }\n" + program.slice(closing);
}

test("all JSON readers throw a checked JsonError on a wrong kind", () => {
  const readers = [
    ["get", '[]', ', "host"', "object"],
    ["has", '[]', ', "host"', "object"],
    ["at", '{}', ', 0', "array"],
    ["length", '{}', '', "array"],
    ["asString", '42', '', "string"],
    ["asBool", '42', '', "Boolean"],
    ["numberText", 'false', '', "number"],
  ];
  const imports = 'import { JSON, JsonError } from "std:json";';
  const checks = readers.flatMap(([method, input, args, kind]) => [
    ["JSON." + method + "(value.value" + args + ")", input, kind],
    ["value.value." + method + "(" + args.slice(2) + ")", input, kind],
  ]);
  const body = checks.map(([call, input]) => `
    try {
      const value = JSON.parse(${JSON.stringify(input)});
      ${call};
    } catch (error: JsonError) {
      print(error.message);
    }`).join("\n");
  const path = source("read-errors", imports + `
    function main(): void {
      ${body}
      print("continued");
    }
  `);
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", path, opt);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(lines(run.stdout), [
      ...checks.map(([, , kind]) => "expected a JSON " + kind), "continued",
    ]);
  }
  for (const [index, [call, input]] of checks.entries()) {
    const unhandled = source("unhandled-read-" + index, `
      import { JSON } from "std:json";
      function main(): void {
        const value = JSON.parse(${JSON.stringify(input)});
        ${call};
      }
    `);
    const run = paper("check", unhandled);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /JsonError must be caught or declared/);
  }
});

test("std:json parses nested values and preserves exact number text and Unicode", () => {
  const document = String.raw` {
    "nested": [true, false, null, "é\uD83D\uDE00", 18446744073709551615, -1.250e+04],
    "name": 1,
    "\u006eame": 2,
    "a\u0000": "escaped"
  } `;
  const documentProgram = `
    import { JSON as Json, JsonValue, JsonParseResult } from "std:json";
    import { console } from "std";
    function main(): void {
      const parsed: JsonParseResult = Json.parse(${JSON.stringify(document)},);
      const nested: JsonValue = Json.get(parsed.value, "nested",);
      console.log(parsed.ok, parsed.message.length, Json.kind(parsed.value) == Json.Object, Json.length(nested));
      console.log(Json.asBool(Json.at(nested, 0)), Json.asBool(Json.at(nested, 1)), Json.kind(Json.at(nested, 2)) == Json.Null);
      console.log(Json.asString(Json.at(nested, 3)), Json.numberText(Json.at(nested, 4)), Json.numberText(Json.at(nested, 5)));
      console.log(Json.has(parsed.value, "name"), Json.numberText(Json.get(parsed.value, "name")));
      console.log(Json.asString(Json.get(parsed.value, "a\\0")), Json.has(parsed.value, "absent"), Json.kind(Json.at(nested, 42)) == Json.Null);
      console.log(Json.stringify(parsed.value));
    }`;
  const legacy = source("document-legacy", documentProgram);
  const path = source("document", withCatch(documentProgram));
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", path, opt);
    assert.equal(run.status, 0, run.stderr);
    const expected = original("run", legacy, opt);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(run.stdout, expected.stdout);
    assert.deepEqual(lines(run.stdout), [
      "true 0 true 6",
      "true false true",
      "é😀 18446744073709551615 -1.250e+04",
      "true 2",
      "escaped false true",
      String.raw`{"nested":[true,false,null,"é\uD83D\uDE00",18446744073709551615,-1.250e+04],"name":1,"\u006eame":2,"a\u0000":"escaped"}`,
    ]);
  }
});

test("parse failures return a diagnostic with byte offset, line and column", () => {
  const cases = [
    ["", 0, 1, 1, /expected a JSON value/],
    ["[1,]", 3, 1, 4, /expected a JSON value/],
    ["{\r\n \"x\": [1,]}", 12, 2, 10, /expected a JSON value/],
    ["{\"é\" 1}", 6, 1, 7, /expected ':'/],
    ["true false", 5, 1, 6, /unexpected text/],
    ["[01]", 2, 1, 3, /leading zero/],
    ["1e+", 3, 1, 4, /exponent digit/],
    ['"abc', 4, 1, 5, /unterminated string/],
    ['"\u0001"', 1, 1, 2, /unescaped control/],
    [String.raw`"\q"`, 2, 1, 3, /invalid escape/],
    [String.raw`"\uDC00"`, 3, 1, 4, /unpaired low surrogate/],
    [String.raw`"\uD800"`, 7, 1, 8, /expected a low surrogate/],
    ["[".repeat(129) + "]".repeat(129), 128, 1, 129, /nesting exceeds 128/],
  ];
  const path = source("errors", `
    import { JSON, console } from "std";
    function check(text: string): void {
      const parsed = JSON.parse(text);
      console.log(parsed.ok, parsed.offset, parsed.line, parsed.column, parsed.message);
    }
    function main(): void {
      ${cases.map(([text]) => "check(" + JSON.stringify(text) + ");").join("\n")}
    }`);
  const run = paper("run", path, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  const output = lines(run.stdout);
  assert.equal(output.length, cases.length);
  cases.forEach(([, offset, row, column, diagnostic], index) => {
    const prefix = `false ${offset} ${row} ${column} `;
    assert.ok(output[index].startsWith(prefix), output[index]);
    assert.match(output[index].slice(prefix.length), diagnostic);
  });
});

test("stringify supports Paper scalars, structs, fixed arrays and managed arrays", () => {
  const path = source("stringify", withCatch(`
    import { JSON, JsonValue } from "std:json";
    struct Point { xy: i16[2]; weight: f64; visible: bool; }
    struct Empty {}
    function main(): void {
      const point: Point = { xy: [-32768, 32767], weight: 1.25, visible: true };
      const points: Point[] = [point, point];
      const strings: string[] = ["hi\\n\\0é", "\\\"\\\\", ""];
      const parsed = JSON.parse("[1, true]");
      const item = JSON.at(parsed.value, 1);
      const values: JsonValue[] = [copy parsed.value, move item];
      const empty: Empty[] = [zero(), zero()];
      const matrix: u8[2][2] = [[0, 255], [3, 4]];
      print(JSON.stringify(points));
      print(JSON.stringify(strings));
      print(JSON.stringify(values));
      print(JSON.stringify(empty));
      print(JSON.stringify(matrix));
      print(JSON.stringify(-9223372036854775808));
      print(JSON.stringify(0.0 / 0.0));
    }`));
  const run = paper("run", path, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(lines(run.stdout), [
    '[{"xy":[-32768,32767],"weight":1.25,"visible":true},{"xy":[-32768,32767],"weight":1.25,"visible":true}]',
    String.raw`["hi\n\u0000é","\"\\",""]`,
    "[[1,true],true]", "[{},{}]", "[[0,255],[3,4]]", "-9223372036854775808", "null",
  ]);
});

test("JSON values respect memory domains and link from native bitcode", () => {
  const key = "a".repeat(600);
  const text = "é".repeat(2600);
  const path = source("domains", `
    import { JSON, JsonError } from "std:json";
    function main(): void {
      const storage = new TieredMemory(16384);
      memory (storage) {
        const parsed = JSON.parse(${JSON.stringify(JSON.stringify({ [key]: text }))});
        print(parsed.ok);
        try {
          const decoded = JSON.asString(JSON.get(parsed.value, ${JSON.stringify(key)}));
          print(decoded.length);
          print(JSON.stringify(decoded).length);
          JSON.asString(JSON.get(parsed.value, "missing"));
        } catch (error: JsonError) {
          print(error.message);
        }
      }
      print(memoryLogical(storage));
    }`);
  const bitcode = join(dir, "json.bc");
  const windows = process.platform === "win32";
  const binary = join(dir, windows ? "json.exe" : "json-native");
  const compiled = paper("build", path, "--emit", "llvm-bc", "-O2", "-o", bitcode);
  assert.equal(compiled.status, 0, compiled.stderr);
  const linked = invoke(process.env.PAPER_CLANG ?? "clang", [
    bitcode, "runtime/json.c", "runtime/memory.c", "-lm", "-o", binary,
  ]);
  assert.equal(linked.status, 0, linked.stderr);
  const run = invoke(binary, []);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(lines(run.stdout), ["true", "5200", "5202", "expected a JSON string", "0"]);

  const restricted = source("export", `
    import { JSON } from "std:json";
    function main(): void {
      const restricted = new HeapMemory(false);
      const target = new HeapMemory();
      memory (restricted) {
        const text = "[1]";
        memory (target) { JSON.parse(text); }
      }
    }`);
  const denied = paper("run", restricted, "-O2");
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /source memory domain forbids export/);
});

test("the checker enforces JSON types, immutable results and effects", () => {
  const cases = [
    ["function main(): void { JSON.parse(7); }", /JSON.parse expects a string/],
    ['function main(): void { const result = JSON.parse("null"); result.ok = false; }', /JSON values and parse results are read-only/],
    ['pure function main(): void { JSON.parse("null"); }', /has effects:.*memory.allocate/],
    ['function main(): void { JSON.get("{}", "x"); }', /expects a JsonValue/],
    ['class Box { x: i32; } function main(): void { JSON.stringify(new Box(1)); }', /cannot stringify this type/],
  ];
  for (const [index, [content, diagnostic]] of cases.entries()) {
    const run = paper("check", source("bad-" + index, 'import { JSON } from "std:json";\n' + content));
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic);
  }
});

test("imported JSON types retain identity across modules and copy in the destination domain", () => {
  source("json-module", `
    import { JSON as codec, JsonValue as Node } from "std:json";
    export function decode(input: string): Node {
      const result = codec.parse(input);
      return copy result.value;
    }
  `);
  const importedProgram = `
    import { decode } from "./json-module";
    import { JSON, JsonValue } from "std";
    struct Point { x: i32; y: i32; }
    function main(): void {
      const arena = new ArenaMemory();
      let saved: JsonValue;
      memory (arena) {
        const node = decode("{\\"n\\":9007199254740993}");
        saved = copy node;
      }
      const point: Point = { x: 12, y: 34 };
      print(JSON.stringify(point));
      print(JSON.numberText(JSON.get(saved, "n")));
      print(memoryLogical(arena));
    }
  `;
  const legacy = source("json-imports-legacy", importedProgram);
  const path = source("json-imports", withCatch(importedProgram));
  for (const opt of ["-O0", "-O2"]) {
    const expected = original("run", legacy, opt);
    const actual = paper("run", path, opt);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(actual.status, 0, actual.stderr);
    assert.deepEqual(lines(actual.stdout), ['{"x":12,"y":34}', "9007199254740993", "0"]);
    assert.deepEqual(lines(actual.stdout), lines(expected.stdout));
  }
  const missing = source("missing-import", 'function main(): void { JSON.parse("null"); }');
  const actual = paper("check", missing);
  assert.equal(actual.status, 1, actual.stderr);
  assert.match(actual.stderr, /unknown value/);
});
