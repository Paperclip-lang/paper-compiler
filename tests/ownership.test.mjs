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
class Ticket { id: i32; drop(): void { print(this.id); } }
class Box { ticket: Ticket; }
function update(item: Ticket): void { item.id = 99; }
function forward(item: Ticket): void { update(item); }
function read(item: Ticket): i32 { return item.id; }
function peek(item: Ticket): i32 { return read(item); }
function consume(move item: Ticket): void {}
`;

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
  for (const file of [join(reference, "examples/ownership.paper"), scopes]) {
    for (const opt of ["-O0", "-O2"]) {
      const expected = invoke(process.execPath, [join(reference, "dist/cli.js"), "run", file, opt]);
      const actual = paper("run", file, opt);
      assert.equal(expected.status, 0, expected.stderr);
      assert.equal(actual.status, 0, actual.stderr);
      assert.equal(actual.stdout, expected.stdout, file);
    }
  }
});

test("copies nested owner arrays and strings, grows arrays and observes readonly aliases", () => {
  const file = source("arrays", definitions + `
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
    ["const x = new Ticket(1); const view = x; x.id = 2;", /lexical borrow is live/],
    ["const x = new Box(new Ticket(1)).ticket;", /borrow of a temporary/],
    ["const x = new Ticket(1); while (take(move x)) {}", /loop-external owner/],
    ["const x = new Ticket(1); touch(x, x);", /exclusively borrowed argument/],
    ["let rows: Ticket[] = [new Ticket(1)]; rows[0] = replace(move rows);", /conflicting access during evaluation/],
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
