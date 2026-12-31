import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-process-"));
const windows = process.platform === "win32" || !!process.env.PAPER_WINDOWS_RUNNER;
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(source, command, ...flags) {
  const name = join(dir, "main.paper");
  writeFileSync(name, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, name, ...flags],
    { cwd: dir, encoding: "utf8", timeout: 30_000, env: { ...process.env, PAPER_PROCESS_PARENT: "inherited" } });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("std:process exposes native arguments, the process environment and working directory", () => {
  mkdirSync(join(dir, "подпапка"));
  const source = `
    import { process as proc } from "std";
    import { argv, cwd as currentDirectory, env, platform } from "std:process";
    import { path } from "std:path";
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const args = argv;
        print(args.length);
        print(path.basename(args[0]));
        print(args[1]);
        print(args[2]);
        print(args[3]);
        print(args[4]);
        print(proc.argv[3]);
        print(platform);
        print(env.PAPER_PROCESS_PARENT);
        const key: string = "PAPER_PROCESS_TEST_TEMP";
        proc.env[key] = "обновлено";
        print(env.PAPER_PROCESS_TEST_TEMP);
        proc.env.set(key, "set");
        print(env.get(key));
        env.PAPER_PROCESS_TEST_TEMP = "";
        print(env.has(key));
        print(env[key].length);
        env.unset(key);
        print(env.has(key));
        env.unset(key);
        print(env.has(key));
        print(env.get(key).length);
        print(currentDirectory() == path.resolve());
        proc.chdir("подпапка");
        print(path.basename(proc.cwd()));
        print(currentDirectory() == path.resolve());
      }
      print(memoryLogical(storage));
    }`;
  const expected = [
    "5", windows ? "program.exe" : "program", "hello world", "--literal", "кошка", "", "кошка",
    windows ? "win32" : process.platform, "inherited", "обновлено", "set", "true", "0", "false", "false", "0",
    "true", "подпапка", "true", "0", "",
  ].join("\n");
  for (const opt of ["-O0", "-O2"]) {
    const run = paper(source, "run", opt, "--", "hello world", "--literal", "кошка", "");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, expected);
  }
});

test("system uses the native shell, inherits updates and returns the C status", () => {
  mkdirSync(join(dir, "shell-cwd"));
  const command = windows
    ? "if exist marker (echo %PAPER_PROCESS_SHELL%& exit /B 7) else (exit /B 8)"
    : 'test -f marker || exit 8; printf "%s\\n" "$PAPER_PROCESS_SHELL"; exit 7';
  writeFileSync(join(dir, "shell-cwd", "marker"), "");
  const run = paper(`
    import { process, system } from "std:process";
    function main(): void {
      print("before");
      process.chdir("shell-cwd");
      process.env.PAPER_PROCESS_SHELL = "from-child";
      const code = system(${JSON.stringify(command)});
      print(code);
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "before\nfrom-child\n" + (windows ? "7" : "1792") + "\n");
});

test("exit terminates control flow and relays the requested status", () => {
  const source = 'import { exit } from "std:process"; function main(): i32 { print(7); exit(37); }';
  const run = paper(source, "run");
  assert.equal(run.status, 37, run.stderr);
  assert.equal(run.stdout, "7\n");
  const mir = paper(source, "emit-ir", "--stage", "mir");
  assert.equal(mir.status, 0, mir.stderr);
  assert.match(mir.stdout, /"kind":"exit"/);
  const defaultExit = paper('import { process } from "std"; async function main(): void { await yieldNow(); process.exit(); }', "run");
  assert.equal(defaultExit.status, 0, defaultExit.stderr);
});

test("process operations diagnose invalid types and NUL bytes", () => {
  const prelude = 'import { process } from "std:process"; function main(): void { ';
  for (const [body, message, mode] of [
    ["process.chdir(123);", /incompatible type/, "check"],
    ["process.cwd(\".\");", /expects no arguments/, "check"],
    ['process.env.X = 1;', /incompatible type/, "check"],
    ['process.env.X += "x";', /plain assignment/, "check"],
    ['process.env.has("bad=name");', /invalid environment variable name/, "run"],
    ['process.chdir("missing-dir");', /runtime error: process\.chdir:/, "run"],
    ['process.system("echo x\\0bad");', /argument contains a NUL byte/, "run"],
  ]) {
    const result = paper(prelude + body + " }", mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
});
