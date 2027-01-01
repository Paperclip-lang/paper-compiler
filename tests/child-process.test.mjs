import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { clangTargetArguments, nativeTarget, programPath, windowsTarget } from "../bin/host.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-child-"));
const windows = process.platform === "win32" || !!process.env.PAPER_WINDOWS_RUNNER;
const target = windows ? windowsTarget : nativeTarget;
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(command, args) {
  const result = spawnSync(command, args, { cwd: dir, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

function paper(source, command = "run", ...flags) {
  const name = join(dir, "main.paper");
  writeFileSync(name, source);
  return invoke(process.execPath, [join(root, "bin", "paper.mjs"), command, name, ...flags]);
}

const literal = JSON.stringify;
let fixture;
function child() {
  if (fixture) return fixture;
  const spaced = join(dir, "тест с пробелами");
  mkdirSync(spaced, { recursive: true });
  const cFile = join(dir, "fixture.c");
  const executable = join(spaced, windows ? "child.exe" : "child");
  writeFileSync(cFile, String.raw`
#ifdef _WIN32
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <wchar.h>
#else
#define _POSIX_C_SOURCE 200809L
#include <time.h>
#endif
#include <stdio.h>
#include <string.h>

#ifdef _WIN32
#define ENTRY int wmain(int argc, wchar_t **argv)
#define ARG_IS(text) (wcscmp(argv[1], L##text) == 0)
static void delay(void) { Sleep(10); }
static void print_arg(const wchar_t *arg) {
    char text[1024];
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, arg, -1, text, sizeof(text), NULL, NULL)) return;
    printf("<%s>\n", text);
}
#else
#define ENTRY int main(int argc, char **argv)
#define ARG_IS(text) (strcmp(argv[1], text) == 0)
static void delay(void) { nanosleep(&(struct timespec){0, 10000000}, NULL); }
static void print_arg(const char *arg) { printf("<%s>\n", arg); }
#endif

ENTRY {
#ifdef _WIN32
    _setmode(_fileno(stdout), _O_BINARY);
    _setmode(_fileno(stderr), _O_BINARY);
#endif
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
#endif
    if (argc > 1 && ARG_IS("produce")) {
        if (getchar() != EOF) return 90;
        unsigned char data[4096];
        for (size_t i = 0; i < sizeof(data); i++) data[i] = (unsigned char)i;
        for (int i = 0; i < 256; i++) {
            if (fwrite(data, 1, sizeof(data), stdout) != sizeof(data) ||
                fwrite(data, 1, sizeof(data), stderr) != sizeof(data)) return 92;
        }
        return 12;
    }
    if (argc > 1 && ARG_IS("consume")) {
        unsigned char data[6000];
        size_t length;
        while ((length = fread(data, 1, sizeof(data), stdin)) != 0) {
            if (fwrite(data, 1, length, stdout) != length) return 93;
        }
        fputs("consumed", stderr);
        return ferror(stdin) ? 94 : 17;
    }
    if (getchar() != EOF) return 90;
    if (argc > 1 && ARG_IS("bulk")) {
        char data[4096];
        memset(data, 'o', sizeof(data));
        for (int i = 0; i < 256; i++) fwrite(data, 1, sizeof(data), stdout);
        memset(data, 'e', sizeof(data));
        for (int i = 0; i < 256; i++) fwrite(data, 1, sizeof(data), stderr);
        fputc(0, stdout);
        fputc(255, stderr);
        return 42;
    }
    if (argc > 1 && ARG_IS("gate")) {
        for (int i = 0; i < 300; i++) {
            FILE *gate = fopen("gate", "rb");
            if (gate) {
                fclose(gate);
                fputs("released", stdout);
                return 0;
            }
            delay();
        }
        fputs("gate was never opened", stderr);
        return 91;
    }
    for (int i = 1; i < argc; i++) print_arg(argv[i]);
    fputs("separate stderr", stderr);
    return 23;
}
`);
  const result = invoke(process.env.PAPER_CLANG || "clang", [
    ...clangTargetArguments(target), ...(windows ? ["-municode"] : []), cFile, "-o", executable,
  ]);
  assert.equal(result.status, 0, result.stderr);
  fixture = literal(programPath(executable, target));
  return fixture;
}

test("spawnSync preserves argument boundaries, Unicode, separate streams and a nonzero exit", () => {
  const args = ["", "two words", "a\"b", "trailing\\", "a\\\"b", "кошка", "$HOME; echo ignored"];
  const run = paper(`
    import { ChildProcessResult, spawnSync as launch } from "std:child_process";
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const result: ChildProcessResult = launch(${child()}, [${args.map(literal).join(", ")}]);
        print(result.stdout.trim());
        print(result.stderr);
        print(result.status);
        print(result.signal);
        print(result.error.length);
      }
      print(memoryLogical(storage));
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, [...args.map(arg => "<" + arg + ">"), "separate stderr", "23", "0", "0", "0", ""].join("\n"));
});

test("execSync and exec capture shell output, inherit cwd and env, and report a decoded exit code", () => {
  mkdirSync(join(dir, "shell-cwd"));
  writeFileSync(join(dir, "shell-cwd", "marker"), "");
  const command = windows
    ? "if exist marker (echo %PAPER_CHILD_TEST%& echo diagnostic>&2& exit /B 7) else (exit /B 8)"
    : 'test -f marker || exit 8; printf "%s\\n" "$PAPER_CHILD_TEST"; printf "diagnostic\\n" >&2; exit 7';
  const run = paper(`
    import { child_process, process } from "std";
    import { exec } from "std:child_process";
    async function main(): void {
      process.chdir("shell-cwd");
      process.env.PAPER_CHILD_TEST = "inherited";
      const first = child_process.execSync(${literal(command)});
      const second = await exec(${literal(command)});
      print(first.stdout.trim());
      print(first.stderr.trim());
      print(first.status);
      print(first.error.length);
      print(second.stdout == first.stdout);
      print(second.stderr == first.stderr);
      print(second.status);
      print(second.error.length);
    }`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "inherited\ndiagnostic\n7\n0\ntrue\ntrue\n7\n0\n");
});

test("both capture paths drain large stdout and stderr, preserving raw bytes", () => {
  const run = paper(`
    import { child_process, spawnSync } from "std:child_process";
    async function main(): void {
      const synchronous = spawnSync(${child()}, ["bulk"]);
      const asynchronous = await child_process.spawn(${child()}, ["bulk"]);
      print(synchronous.stdout.length);
      print(synchronous.stderr.length);
      print(synchronous.stdout[1048576] as i32);
      print(synchronous.stderr[1048576] as i32);
      print(synchronous.status);
      print(synchronous.error.length);
      print(synchronous.stdout == asynchronous.stdout);
      print(synchronous.stderr == asynchronous.stderr);
      print(asynchronous.status);
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "1048577\n1048577\n0\n255\n42\n0\ntrue\ntrue\n42\n");
});

test("the executor wakes for a timer while waiting for a child, and pending tasks can be dropped", () => {
  const run = paper(`
    import { spawn, ChildProcessResult } from "std:child_process";
    import { fs, FsError } from "std:fs";
    import { Time } from "std:time";
    async function release(): void throws FsError {
      await Time.sleep(10);
      const concurrent = await spawn(${child()}, ["second child"]);
      print(concurrent.stdout.trim());
      print(concurrent.status);
      fs.writeFileSync("gate", "go", "utf8");
    }
    async function main(): void {
      const task = spawn(${child()}, ["gate"]);
      const timer = Time.sleep(60000);
      try { await release(); }
      catch (error: FsError) {
        cancel(task);
        cancel(timer);
        print(error.message);
        return;
      }
      const result: ChildProcessResult = await task;
      print(result.stdout);
      print(result.status);
      print(result.stderr.length);
      const abandoned = spawn(${child()});
      cancel(abandoned);
      cancel(timer);
      print("cancelled");
    }`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "<second child>\n23\nreleased\n0\n0\ncancelled\n");
});

test("distinguishes launch errors, invalid arguments and signal termination from exit codes", () => {
  const prelude = 'import { child_process } from "std:child_process";\n';
  const run = paper(prelude + String.raw`
    function main(): void {
      const missing = child_process.spawnSync("./paper-child-command-that-does-not-exist");
      const invalid = child_process.spawnSync("test", ["bad\0argument"]);
      print(missing.status);
      print(missing.error.length > 0);
      print(missing.stdout.length);
      print(missing.stderr.length);
      print(invalid.status);
      print(invalid.error);
      ${windows ? "" : 'const killed = child_process.execSync("kill -TERM $$"); print(killed.status); print(killed.signal); print(killed.error.length);'}
    }`);
  assert.equal(run.status, 0, run.stderr);
  const expected = "-1\ntrue\n0\n0\n-1\nspawn: argument contains a NUL byte\n";
  assert.equal(run.stdout, expected + (windows ? "" : "-1\n15\n0\n"));
  for (const [body, message] of [
    ['child_process.spawn("cmd");', /require an async function/],
    ['child_process.spawnSync("cmd", [1]);', /incompatible type/],
    ['child_process.execSync("cmd", ["arg"]);', /expects one command string/],
  ]) {
    const invalid = paper(prelude + "function main(): void { " + body + " }", "check");
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, message);
  }
  const effects = paper(prelude + 'function main(): void { child_process.execSync("true"); }',
    "emit-ir", "--stage", "mir");
  assert.equal(effects.status, 0, effects.stderr);
  assert.ok(JSON.parse(effects.stdout).functions.find(fn => fn.name === "main").effects.includes("io"));
});

test("streams pipe binary data between children and drain independent outputs concurrently", () => {
  const run = paper(`
    import { ChildProcess, child_process, spawnStream, wait } from "std:child_process";
    import { io, pipe } from "std:io";
    import { bytes } from "std:bytes";
    async function main(): void {
      const producer: ChildProcess = spawnStream(${child()}, ["produce"]);
      const consumer = child_process.spawnStream(${child()}, ["consume"]);
      producer.stdin.end();
      const output = io.memory();
      const producerError = io.memory();
      const consumerError = io.memory();
      const forward = pipe(producer.stdout, consumer.stdin, 511);
      const drain = consumer.stdout.pipe(output, 1009);
      const diagnostics = pipe(producer.stderr, producerError);
      const note = pipe(consumer.stderr, consumerError);
      const sent = await forward;
      print(sent);
      const received = await drain;
      print(received);
      const logged = await diagnostics;
      print(logged);
      const noted = await note;
      print(noted);
      const producerStatus = await producer.wait();
      print(producerStatus);
      const consumerStatus = await wait(consumer);
      print(consumerStatus);
      const data = output.read(1048576);
      const fromError = producerError.read(1048576);
      print(data.length);
      print(bytes.readU8(data, 0));
      print(bytes.readU8(data, 255));
      print(bytes.toString(data) == bytes.toString(fromError));
      print(bytes.toString(consumerError.read()));
    }`, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "1048576\n1048576\n1048576\n8\n12\n17\n1048576\n0\n255\ntrue\nconsumed\n");
});

test("copies retain process streams and a cancelled wait leaves the child running", () => {
  const run = paper(`
    import { ChildProcess, spawnStream } from "std:child_process";
    import { bytes } from "std:bytes";
    function launch(): ChildProcess {
      const original = spawnStream(${child()}, ["consume"]);
      return copy original;
    }
    async function main(): void {
      const proc = launch();
      const pending = proc.wait();
      await yieldNow();
      cancel(pending);
      proc.stdin.write(bytes.fromString("hello"));
      proc.stdin.end();
      print(bytes.toString(proc.stdout.read()));
      print(bytes.toString(proc.stderr.read()));
      const firstStatus = await proc.wait();
      const secondStatus = await proc.wait();
      print(firstStatus);
      print(secondStatus);
    }`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "hello\nconsumed\n17\n17\n");
});

test("streaming process errors identify invalid launch arguments, direction and broken pipes", () => {
  for (const [body, message] of [
    ['spawnStream("./paper-child-command-that-does-not-exist");', /main\.paper:\d+:\d+: runtime error: spawn:/],
    [String.raw`spawnStream("test", ["bad\0argument"]);`, /spawn: argument contains a NUL byte/],
    [`const child = spawnStream(${child()}); child.stdin.read();`, /stream is not readable/],
    [`const child = spawnStream(${child()}); child.stdout.write(bytes.fromString("x"));`, /stream is not writable/],
    [`const child = spawnStream(${child()}); child.wait();`, /requires an async function/],
    [`const child = spawnStream(${child()}); child.stdin = io.memory();`, /fields are read-only/],
  ]) {
    const run = paper(`
      import { spawnStream } from "std:child_process";
      import { bytes } from "std:bytes";
      import { io } from "std:io";
      function main(): void { ${body} }
    `);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, message);
  }
  const broken = paper(`
    import { spawnStream } from "std:child_process";
    import { bytes } from "std:bytes";
    async function main(): void {
      const child = spawnStream(${child()}, ["produce"]);
      child.stdout.close();
      child.stderr.close();
      // The producer returns immediately because stdin supplied a byte instead of EOF.
      child.stdin.write(bytes.fromString("x"));
      const status = await child.wait();
      print(status);
      child.stdin.write(bytes.fromString("y"));
    }
  `);
  assert.equal(broken.status, 1, broken.stderr);
  assert.equal(broken.stdout, "90\n");
  assert.match(broken.stderr, /write child pipe/i);
});
