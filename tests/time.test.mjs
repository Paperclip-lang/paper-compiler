import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-time-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(command, text, ...flags) {
  const source = join(dir, "main.paper");
  writeFileSync(source, 'import { Time, Duration } from "std:time";\n' + text);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, source, ...flags],
    { cwd: dir, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("sleepSync accepts durations and waits at least as long as requested", () => {
  const result = paper("run", `
    function main(): void {
      Time.sleepSync(Duration.fromNanoseconds(0));
      const start = Time.now();
      Time.sleepSync(Duration.fromNanoseconds(500000));
      print(Duration.toNanoseconds(Time.elapsed(start)) >= 500000);
      const second = Time.now();
      Time.sleepSync(Duration.fromMilliseconds(10));
      print(Duration.toNanoseconds(Time.elapsed(second)) >= 10000000);
    }
  `, "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\ntrue\n");
});

test("sleep resumes at the nearest deadline and supports zero and cancellation", () => {
  const result = paper("run", `
    async function main(): void {
      const long = Time.sleep(60000);
      await Time.sleep(0);
      const start = Time.now();
      const short = Time.sleep(10);
      await short;
      print(Duration.toNanoseconds(Time.elapsed(start)) >= 10000000);
      cancel(long);
    }
  `, "-O2");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\n");
});

test("sleep requires an async function and sleepSync has the time effect", () => {
  const syncCall = paper("check", "function main(): void { Time.sleep(10); }");
  assert.equal(syncCall.status, 1);
  assert.match(syncCall.stderr, /Time\.sleep requires an async function/);

  const pureCall = paper("check", `
    pure function pause(): void { Time.sleepSync(Duration.fromMilliseconds(1)); }
    function main(): void { pause(); }
  `);
  assert.equal(pureCall.status, 1);
  assert.match(pureCall.stderr, /pure function 'pause' has effects: time/);
});
