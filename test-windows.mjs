import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDirectory, execute, nativeTarget, programPath, run, winRunner, windowsTarget } from "./bin/host.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const build = buildDirectory(root, windowsTarget);
const clang = process.env.PAPER_CLANG || "clang";
const cli = join(root, "bin", "paper.mjs");

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, ...options });
  if (result.error) throw result.error;
  return result;
}

function output(result, expected = 0) {
  assert.equal(result.status, expected, result.stderr);
  return result.stdout.replaceAll("\r\n", "\n");
}

function stage(id, source, mode) {
  const runner = winRunner(windowsTarget);
  const binary = join(build, "stage" + id + ".exe");
  return capture(runner || binary, runner ? [binary] : [], {
    cwd: build,
    env: { ...process.env, PAPER_BOOT_SOURCE: programPath(source, windowsTarget), PAPER_BOOT_IR: mode,
      PAPER_BOOT_TARGET: windowsTarget },
  });
}

function test(reference) {
  if (nativeTarget !== windowsTarget) winRunner(windowsTarget);
  const args = [join(root, "bootstrap.mjs"), "--target", windowsTarget];
  if (reference) args.push(reference);
  run(process.execPath, args);
  assert.deepEqual(readFileSync(join(build, "stage2.c")), readFileSync(join(build, "stage3.c")));

  const sandbox = mkdtempSync(join(build, ".windows-test."));
  try {
    const directory = join(sandbox, "модули с пробелами");
    mkdirSync(directory);
    const source = join(directory, "пуск.paper");
    writeFileSync(join(directory, "данные.paper"), "export function answer(): i32 { return 42; }\n");
    writeFileSync(source, `
import { answer } from "./данные";
import { answer as again } from "./../модули с пробелами/данные.paper";
import { JSON } from "std:json";

thread function worker(counter: Atomic<i32>, amount: i32): void { counter.store(amount); }

async function main(): void {
    const counter = new Atomic<i32>(0);
    const handle = spawn(worker(counter, answer()));
    await yieldNow();
    join(handle);
    const arena = new ArenaMemory();
    memory (arena) {
        const input = JSON.parse("{\\"name\\":\\"Paper\\"}");
        print(JSON.asString(JSON.get(input.value, "name")));
        print(JSON.stringify(counter.load()));
        print(again());
    }
    print(memoryLogical(arena));
}
`, "utf8");

    const invoke = (...args) => capture(process.execPath, [cli, ...args]);
    output(invoke("check", source));
    const expected = "Paper\n42\n42\n0\n";
    for (const opt of ["-O0", "-O2"]) assert.equal(output(invoke("run", source, opt)), expected);

    for (const mode of ["hir", "mir"]) {
      const first = output(stage(2, source, mode));
      const second = output(stage(3, source, mode));
      assert.equal(first, second, mode);
      const ir = JSON.parse(first);
      assert.equal(ir.stage, mode);
      assert.equal(ir.functions.filter(fn => fn.name === "answer").length, 1, "canonical relative imports");
      assert.ok(ir.functions.find(fn => fn.name === "main").at.file.endsWith("/пуск.paper"));
      assert.equal(output(invoke("emit-ir", source, "--stage", mode)), first);
    }

    const bits = join(sandbox, "program.bc");
    const binary = join(sandbox, "manual.exe");
    output(invoke("build", source, "--emit", "llvm-bc", "-o", bits));
    run(clang, ["--target=" + windowsTarget, bits, ...["memory.c", "async.c", "synchronization.c", "json.c"]
      .map(file => join(root, "runtime", file)), "-lm", "-o", binary]);
    assert.equal(execute(binary, windowsTarget, { output: join(sandbox, "stdout") }), 0);
    assert.equal(readFileSync(join(sandbox, "stdout"), "utf8").replaceAll("\r\n", "\n"), expected);

    const bad = join(directory, "ошибка.paper");
    writeFileSync(bad, 'import { missing } from "./нет";\nfunction main(): void {}\n');
    const invalid = invoke("check", bad);
    output(invalid, 1);
    assert.match(invalid.stderr, /ошибка\.paper:1:\d+: error: cannot resolve source file/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
  run(process.execPath, ["--test", ...["process.test.mjs", "child-process.test.mjs", "network.test.mjs", "http.test.mjs", "bytes.test.mjs", "io.test.mjs", "modules.test.mjs", "time.test.mjs", "templates.test.mjs"]
    .map(file => join(root, "tests", file))]);
  console.log("Windows bootstrap, CLI, Unicode imports, IR and native runtime checks passed.");
}

try {
  test(process.argv[2]);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
