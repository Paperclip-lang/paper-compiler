import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { clangTargetArguments, nativeTarget, windowsTarget } from "../bin/host.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-io-"));
const cli = join(root, "bin", "paper.mjs");
const windows = process.platform === "win32" || !!process.env.PAPER_WINDOWS_RUNNER;
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(command, args) {
  const result = spawnSync(command, args, { cwd: dir, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

function sourceFile(name, source) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, source);
  return path;
}

function paper(name, source, command = "run", ...flags) {
  return invoke(process.execPath, [cli, command, sourceFile(name, source), ...flags]);
}

function runAsync(name, source) {
  const child = spawn(process.execPath, [cli, "run", sourceFile(name, source), "-O2"],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(name + " timed out"));
    }, 30_000);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", status => {
      clearTimeout(timer);
      resolve({ status, stdout: stdout.replaceAll("\r\n", "\n"), stderr });
    });
  });
}

async function listen(handler) {
  const peers = new Set();
  const server = createServer(socket => {
    peers.add(socket);
    socket.on("close", () => peers.delete(socket));
    socket.on("error", () => {});
    handler(socket);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    async close() {
      for (const socket of peers) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test("awaits file open and incremental Stream reads", () => {
  writeFileSync(join(dir, "async input.bin"), Buffer.from([0, 1, 2, 255, 4]));
  const result = paper("stream-async-read", `
    import { io } from "std:io";
    import { FsError } from "std:fs";
    async function readChunks(): void throws FsError {
      const file = await io.openReadAsync("async input.bin");
      print(file.isOpen());
      const prefix = await file.readAsync(2);
      print(prefix.length);
      print(prefix[1]);
      const tail = await file.readAsync();
      print(tail.length);
      print(tail[1]);
      const eof = await io.readAsync(file);
      print(eof.length);
      file.close();
      print(file.isOpen());
    }
    async function main(): void {
      try { await readChunks(); }
      catch (error: FsError) { print(error.message); }
      try { await io.openReadAsync("missing file.bin"); }
      catch (error: FsError) { print(error.code); print(error.path); }
      try { await io.openReadAsync("."); }
      catch (error: FsError) { print(error.path); }
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\n2\n1\n3\n255\n0\nfalse\nENOENT\nmissing file.bin\n.\n");
});

test("buffered Stream operations preserve bytes, read short chunks and pipe to EOF", () => {
  const source = String.raw`
    import { bytes, ByteBuffer } from "std:bytes";
    import { io, Stream, pipeSync } from "std:io";
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const original: Stream = io.memory();
        original.write(bytes.fromString("hi"));
        original.write(bytes.fromString("\0world"));
        original.end();
        const first: ByteBuffer = original.read(2);
        print(bytes.toString(first));
        const sink = io.memory();
        print(pipeSync(original, sink, 2));
        const rest = sink.read();
        print(rest[0] as i32);
        print(bytes.toString(bytes.slice(rest, 1, rest.length)));
        print(sink.read().length);
        sink.close();
        sink.close();
      }
      print(memoryLogical(storage));
    }
  `;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("memory-stream", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "hi\n6\n0\nworld\n0\n0\n");
  }
});

test("pipe copies files with Unicode paths in bounded chunks", () => {
  const payload = Buffer.alloc(65543);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  writeFileSync(join(dir, "вход.bin"), payload);
  writeFileSync(join(dir, "выход.bin"), "previous content");
  const run = paper("file-pipe", `
    import { io } from "std";
    async function main(): void {
      const source = io.openRead("вход.bin");
      const sink = io.openWrite("выход.bin");
      const count = await source.pipe(sink, 4093);
      print(count);
      source.close();
      sink.close();
    }
  `, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "65543\n");
  assert.deepEqual(readFileSync(join(dir, "выход.bin")), payload);
});

test("async pipe leaves the executor available while a TCP source is blocked", async () => {
  let timer;
  const marker = join(dir, "pipe-is-scheduled");
  const server = await listen(socket => {
    timer = setInterval(() => {
      if (!existsSync(marker)) return;
      clearInterval(timer);
      socket.end("slow peer");
    }, 10);
  });
  try {
    const run = await runAsync("tcp-input", `
      import { io, pipe } from "std:io";
      import { bytes } from "std:bytes";
      import { fs, FsError } from "std:fs";
      import { net } from "std:net";
      async function signal(): void throws FsError {
        await yieldNow();
        fs.writeFileSync("pipe-is-scheduled", "ready", "utf8");
      }
      async function main(): void {
        const socket = net.connect("127.0.0.1", ${server.port});
        const source = io.socket(move socket);
        const sink = io.memory();
        const job = pipe(source, sink, 2);
        try { await signal(); }
        catch (error: FsError) {
          cancel(job);
          print(error.message);
          return;
        }
        const count = await job;
        print(count);
        print(bytes.toString(sink.read()));
      }
    `);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "9\nslow peer\n");
  } finally {
    clearInterval(timer);
    await server.close();
  }
});

test("TCP sink sends EOF after the pipe and stays readable", async () => {
  let received = "";
  const server = await listen(socket => {
    socket.setEncoding("utf8");
    socket.on("data", chunk => { received += chunk; });
    socket.on("end", () => socket.end("ok"));
  });
  try {
    const run = await runAsync("tcp-output", `
      import { io } from "std:io";
      import { bytes } from "std:bytes";
      import { net } from "std:net";
      async function main(): void {
        const source = io.memory(bytes.fromString("outgoing"));
        const socket = net.connect("127.0.0.1", ${server.port});
        const sink = io.socket(move socket);
        const count = await io.pipe(source, sink, 3);
        print(count);
        let reply = "";
        while (true) {
          const chunk = sink.read(1);
          if (chunk.length == 0) { break; }
          reply = reply + bytes.toString(chunk);
        }
        print(reply);
      }
    `);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(received, "outgoing");
    assert.equal(run.stdout, "8\nok\n");
  } finally {
    await server.close();
  }
});

test("pipe diagnostics protect endpoints and check chunk size and async context", () => {
  const prelude = 'import { io } from "std:io"; import { bytes } from "std:bytes";\n';
  for (const [body, message, mode] of [
    ['const a = io.memory(); const b = io.memory(); io.pipe(a, b);', /requires an async function/, "check"],
    ['const a = io.memory(); const alias = a; alias.write(bytes.alloc(1));', /read-only alias/, "check"],
    ['io.memory().read(0);', /chunk size must be between/, "run"],
    ['const s = io.memory(); const same = copy s; io.pipeSync(s, same);', /source and sink are the same/, "run"],
    ['const s = io.memory(); s.end(); s.write(bytes.alloc(1));', /stream is not writable/, "run"],
    ['const s = io.memory(); const same = copy s; s.close(); same.read();', /stream is not readable/, "run"],
  ]) {
    const result = paper("diagnostics", prelude + "function main(): void { " + body + " }", mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }

  const busy = paper("busy", prelude + `
    async function main(): void {
      const source = io.memory(bytes.fromString("busy"));
      const sink = io.memory();
      const job = io.pipe(source, sink, 1);
      source.read(1);
      await job;
    }
  `);
  assert.equal(busy.status, 1, busy.stderr);
  assert.match(busy.stderr, /a pipe is using this stream/);
  const domain = paper("io-domain", prelude + `
    function main(): void {
      const domain = new OpaqueMemory(false);
      memory (domain) {
        const buffer = bytes.alloc(1);
        io.memory(buffer);
      }
    }
  `);
  assert.equal(domain.status, 1, domain.stderr);
  assert.match(domain.stderr, /source memory domain forbids export/);
});

test("native pipe completes each write before the next read and stops cancelled jobs", () => {
  const path = join(dir, "io-fixture.c");
  const binary = join(dir, windows ? "io-fixture.exe" : "io-fixture");
  writeFileSync(path, `
#include "paper_io.h"
#include <assert.h>

struct PaperSocket { int retains; };
static int reads, writes, ended;
static PaperIoPipe *stop_after_write;
void paper_net_retain(PaperSocket *s) { s->retains++; }
void paper_net_release(PaperSocket *s) { assert(--s->retains == 0); }
size_t paper_net_read(PaperSocket *s, char *data, size_t limit, const char *at) {
    (void)s;
    (void)at;
    assert(limit == 4 && reads == writes);
    if (reads == 3) return 0;
    data[0] = (char)++reads;
    return 1;
}
void paper_net_write(PaperSocket *s, const char *data, size_t size, const char *at) {
    (void)s;
    (void)at;
    assert(size == 1 && reads == writes + 1 && data[0] == ++writes);
    if (stop_after_write) paper_io_pipe_cancel(stop_after_write);
}
void paper_net_shutdown(PaperSocket *s, const char *at) {
    (void)s;
    (void)at;
    assert(reads == 3 && writes == 3 && !ended);
    ended = 1;
}
int main(void) {
    PaperSocket origin = {0}, destination = {0};
    PaperIoStream *source = paper_io_socket(&origin, "fixture");
    PaperIoStream *sink = paper_io_socket(&destination, "fixture");
    PaperIoPipe *cancelled = paper_io_pipe(source, sink, 4, "fixture");
    paper_io_pipe_cancel(cancelled);
    paper_io_pipe_run(cancelled);
    assert(paper_io_pipe_count(cancelled) == 0 && !reads && !writes && !ended);
    paper_io_pipe_free(cancelled);
    stop_after_write = paper_io_pipe(source, sink, 4, "fixture");
    paper_io_pipe_run(stop_after_write);
    assert(paper_io_pipe_count(stop_after_write) == 1 && reads == 1 && writes == 1 && !ended);
    paper_io_pipe_free(stop_after_write);
    stop_after_write = NULL;
    PaperIoPipe *pipe = paper_io_pipe(source, sink, 4, "fixture");
    paper_io_pipe_run(pipe);
    assert(paper_io_pipe_count(pipe) == 2 && ended);
    paper_io_pipe_free(pipe);
    paper_io_release(source);
    paper_io_release(sink);
    assert(!origin.retains && !destination.retains);
}
  `);
  const compile = invoke(process.env.PAPER_CLANG || "clang", [
    ...clangTargetArguments(windows ? windowsTarget : nativeTarget),
    "-std=gnu11", "-I", join(root, "runtime"), path, join(root, "runtime", "io.c"), "-o", binary,
  ]);
  assert.equal(compile.status, 0, compile.stderr);
  const runner = process.platform === "win32" ? undefined : process.env.PAPER_WINDOWS_RUNNER;
  const result = invoke(runner ?? binary, runner ? [binary] : []);
  assert.equal(result.status, 0, result.stderr);
});
