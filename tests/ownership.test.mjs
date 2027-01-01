import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "paper-managed-"));
const reference = resolve(process.env.PAPER_REFERENCE ?? join(root, "../paper-lang"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8", timeout: 20_000 });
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

const definitions = `
class Ticket {
  id: i32;
  drop(): void { print(this.id); }
}
class Box { ticket: Ticket; }
function update(item: Ticket): void { item.id = 99; }
function forward(item: Ticket): void { update(item); }
function read(item: Ticket): i32 { return item.id; }
function peek(item: Ticket): i32 { return read(item); }
function consume(move item: Ticket): void {}
`;
const cloneable = definitions.replace("  id: i32;", "  id: i32; clone(): Ticket { return new Ticket(this.id); }");

test("matches the reference ownership example and deterministic cleanup at both optimization levels", () => {
  const scopes = source("scopes", definitions + `
    function make(flag: bool): Ticket {
      let result: Ticket;
      if (flag) result = new Ticket(100);
      else result = new Ticket(101);
      return move result;
    }
    function main(): void {
      let outer = make(true);
      let unused: Ticket;
      if (false) unused = new Ticket(88);
      {
        const earlier = new Ticket(200);
        for (let control = new Ticket(300); control.id < 303; control.id++) {
          const row = new Ticket(control.id + 10);
          if (control.id == 300) continue;
          if (control.id == 301) break;
        }
      }
      outer = make(false);
      const last = new Ticket(400);
      return;
    }`);
  for (const [file, original] of [[join(root, "examples/ownership.paper"), join(reference, "examples/ownership.paper")], [scopes, scopes]]) {
    for (const opt of ["-O0", "-O2"]) {
      const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "run", original, opt]);
      const actual = paper("run", file, opt);
      assert.equal(expected.status, 0, expected.stderr);
      assert.equal(actual.status, 0, actual.stderr);
      assert.equal(actual.stdout, expected.stdout, file);
    }
  }
});

test("copies nested owner arrays and strings, grows arrays and observes readonly aliases", () => {
  const file = source("arrays", cloneable + `
    function main(): void {
      const rows: Ticket[][] = [[new Ticket(1)]];
      const replica = copy rows;
      forward(replica[0][0]);
      const view = rows[0][0];
      print(peek(view));
      for (let i = 0; i < 9; i++) replica[0].push(new Ticket(20 + i));
      print(replica[0].length);
      const text = "é\\0漢";
      const independent = copy text;
      print(independent.length);
      print(independent[0]);
      print(independent);
    }`);
  const actual = paper("run", file, "-O2");
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout, "1\n10\n6\n195\né\0漢\n28\n27\n26\n25\n24\n23\n22\n21\n20\n99\n1\n");
});

test("uses a full-expression lifetime for borrowed temporaries and handles conditional moves", () => {
  const file = source("temporaries", definitions + `
    function take(move item: Ticket): bool { return item.id > 0; }
    function main(): void {
      print(read(new Ticket(7)));
      print(new Box(new Ticket(8)).ticket.id);
      let first = new Ticket(1);
      print(true || take(move first));
      first = new Ticket(2);
      let second = new Ticket(3);
      print(false || take(move second));
      second = new Ticket(4);
    }`);
  const actual = paper("run", file, "-O2");
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout, "7\n7\n8\n8\ntrue\n1\n3\ntrue\n4\n2\n");
});

test("rejects escaping aliases, use after move and conflicting or repeated access", () => {
  const snippets = [
    ["const x = new Ticket(1); consume(move x); print(x.id);", /already moved/],
    ["const x = new Ticket(1); consume(x);", /ownership transfer requires/],
    ["const x = new Ticket(1); const view = x; forward(view);", /read-only alias/],
    ["const x = new Ticket(1); const view = x; x.id = 2; print(view.id);", /conflicting access/],
    ["const x = new Box(new Ticket(1)).ticket;", /borrow of a temporary/],
    ["const x = new Ticket(1); while (take(move x)) {}", /already moved/],
    ["const x = new Ticket(1); touch(x, x);", /conflicting access/],
    ["let rows: Ticket[] = [new Ticket(1)]; rows[0] = replace(move rows);", /conflicting access/],
  ];
  for (const [index, [content, diagnostic]] of snippets.entries()) {
    const file = source("invalid-" + index, definitions + `
      function take(move item: Ticket): bool { return true; }
      function touch(a: Ticket, b: Ticket): void { a.id = b.id; }
      function replace(move rows: Ticket[]): Ticket { return new Ticket(2); }
      function main(): void { ${content} }
    `);
    const checked = paper("check", file);
    assert.equal(checked.status, 1, checked.stderr);
    assert.match(checked.stderr, diagnostic);
  }
  const escaped = source("borrowed-return", definitions + "function steal(item: Ticket): Ticket { return item; } function main(): void {}");
  assert.match(paper("check", escaped).stderr, /ownership transfer requires/);
});

function compareRun(file, original = file) {
  for (const opt of ["-O0", "-O2"]) {
    const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "run", original, opt]);
    const actual = paper("run", file, opt);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(actual.status, expected.status, actual.stderr);
    assert.equal(actual.stdout, expected.stdout, file);
  }
}

test("last-use loans distinguish branches, reborrows, and right-hand-side reads", () => {
  const body = `
    function branch(flag: bool): void {
      const current = new Ticket(4);
      const view = current;
      if (flag) {
        consume(move current);
      } else {
        const second = view;
        print(peek(second));
        forward(current);
        consume(move current);
      }
    }
    function main(): void {
      let current = new Ticket(1);
      const old = current;
      current = copy old;
      forward(current);
      consume(move current);
      branch(true);
      branch(false);
      const rows: Ticket[] = [new Ticket(7)];
      const row = rows[0];
      print(row.id);
      rows.push(new Ticket(8));
      const borrowed = rows[0];
      print(borrowed.id);
      discardRows(move rows);
    }
    function discardRows(move rows: Ticket[]): void {}
  `;
  compareRun(source("last-use", cloneable + body), source("last-use-reference", definitions + body));
});

test("loop back edges, step expressions and exits merge move and initialization facts", () => {
  const file = source("loop-paths", definitions + `
    function take(move item: Ticket): bool { return item.id > 0; }
    function main(): void {
      let current = new Ticket(1);
      let count = 0;
      while (count < 2) {
        const view = current;
        print(view.id);
        consume(move current);
        count++;
        current = new Ticket(count + 1);
      }
      const last = current;
      print(last.id);
      consume(move current);

      let row = new Ticket(4);
      for (let i = 0; i < 2; row = new Ticket(i + 4)) {
        print(read(row));
        consume(move row);
        i++;
        continue;
      }
      print(read(row));
      while (take(move row)) { break; }

      let initialized: Ticket;
      for (let step = 0; step < 2; step = read(initialized)) {
        initialized = new Ticket(step + 1);
        continue;
      }
    }`);
  compareRun(file);
});

test("unreachable writes do not strengthen access summaries", () => {
  const file = source("unreachable", definitions + `
    function inspect(item: Ticket): i32 {
      return item.id;
      item.id = 15;
    }
    function main(): void {
      const current = new Ticket(3);
      let view = current;
      print(inspect(view));
      consume(move current);
    }`);
  compareRun(file);
});

test("exclusive access propagates through recursive calls", () => {
  const file = source("recursive-access", definitions + `
    function first(item: Ticket, depth: i32): void {
      if (depth > 0) second(item, depth - 1);
    }
    function second(item: Ticket, depth: i32): void {
      if (depth > 0) first(item, depth - 1);
      else item.id = 8;
    }
    function main(): void {
      const current = new Ticket(3);
      const view = current;
      first(view, 1);
    }`);
  const actual = paper("check", file);
  const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "check", file]);
  assert.equal(expected.status, 1, expected.stderr);
  assert.equal(actual.status, expected.status, actual.stderr);
  assert.match(actual.stderr, /read-only alias cannot supply exclusive access/);
});

test("ownership diagnostics agree with the reference across branch joins and loop paths", () => {
  const cases = [
    ["const x = new Ticket(1); const view = x; if (flag) consume(move x); print(view.id);", /conflicting access/],
    ["let x = new Ticket(1); if (flag) consume(move x); print(x.id);", /already moved/],
    ["let x = new Ticket(1); while (flag) { consume(move x); if (flag) continue; x = new Ticket(2); }", /already moved/],
    ["let x = new Ticket(1); while (flag) { consume(move x); break; } print(x.id);", /already moved/],
    ["const x = new Ticket(1); const view = x; while (flag) { print(view.id); forward(x); }", /conflicting access/],
    ["let x = new Ticket(1); if (flag && take(move x)) {} consume(move x);", /already moved/],
    ["const x = new Ticket(1); const a = x; const b = a; consume(move x); print(b.id);", /conflicting access/],
    ["const x: Ticket[] = [new Ticket(1)]; print(x[index(move x)].id);", /conflicting access/],
    ["const x = new Ticket(1); inspect(x, x);", /conflicting access/],
    ["const x = new Ticket(1); consume(move x); const later = x; print(later.id);", /already moved/],
  ];
  for (const [i, [body, diagnostic]] of cases.entries()) {
    const file = source("flow-invalid-" + i, definitions + `
      function take(move item: Ticket): bool { return true; }
      function index(move items: Ticket[]): usize { return 0; }
      function inspect(a: Ticket, b: Ticket): void { a.id = b.id; }
      function verify(flag: bool): void { ${body} }
      function main(): void {}
    `);
    const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "check", file]);
    const actual = paper("check", file);
    assert.equal(expected.status, 1, expected.stderr || body);
    assert.equal(actual.status, expected.status, actual.stderr || body);
    assert.match(expected.stderr, diagnostic);
    assert.match(actual.stderr, diagnostic);
    assert.match(actual.stderr, /\.paper:\d+:\d+: error:/);
  }
});
