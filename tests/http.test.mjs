import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { request as httpRequest, createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import { nativeTarget, programPath, windowsTarget } from "../bin/host.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-http-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command = "run", env = process.env) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, source);
  const child = spawn(process.execPath, [join(root, "bin", "paper.mjs"), command, path],
    { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(name + " timed out"));
    }, 30_000);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => {
      clearTimeout(timer);
      resolve({ status, stdout: stdout.replaceAll("\r\n", "\n"), stderr });
    });
  });
}

async function listen(server) {
  const connections = new Set();
  server.on("connection", socket => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    async close() {
      for (const socket of connections) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test("HTTP client sends a POST with headers and round-trips bytes with Node HTTP", async () => {
  const observations = [];
  const server = await listen(createHttpServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      observations.push([request.method, request.url, request.headers["x-client"], body]);
      response.writeHead(201, { "Content-Type": "application/octet-stream", "Content-Length": body.length });
      response.end(body);
    });
  }));
  try {
    const result = await paper("post", String.raw`
      import { http } from "std";
      import { HttpResponse, header as readHeader } from "std:http";
      function main(): void {
        const response: HttpResponse = http.request("POST", "http://127.0.0.1:${server.port}/echo?paper=1",
          "a\0b", ["X-Client: Paper"]);
        print(response.status);
        print(readHeader(response.headers, "CONTENT-TYPE"));
        print(response.body.length);
        print(response.body[1] as i32);
        print(response.error.length);
      }
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "201\napplication/octet-stream\n3\n0\n0\n");
    assert.deepEqual(observations, [["POST", "/echo?paper=1", "Paper", Buffer.from([97, 0, 98])]]);
  } finally {
    await server.close();
  }
});

test("HTTP client handles informational responses, chunked framing, HEAD and EOF", async () => {
  const replies = [
    ["HTTP/1.1 103 Early Hints\r\nLink: </main.css>\r\n\r\nHTTP/1.1 200 OK\r",
      "\nTransfer-Encoding: chunked\r\nX-Result: final\r\n\r\n",
      "2\r\nab\r\n3;name=value\r\ncde\r\n0\r\nX-Trailer: yes\r\n\r\n"],
    ["HTTP/1.1 200 OK\r\nContent-Length: 42\r\nConnection: close\r\n\r\n"],
    ["HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nclose framed"],
    ["HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nshort"],
  ];
  let requests = 0;
  const server = await listen(createServer(socket => {
    socket.on("error", () => {});
    let request = "";
    socket.on("data", async chunk => {
      request += chunk;
      if (!request.includes("\r\n\r\n")) return;
      socket.removeAllListeners("data");
      const parts = replies[requests++];
      for (const part of parts.slice(0, -1)) {
        socket.write(part);
        await delay(15);
      }
      socket.end(parts.at(-1));
    });
  }));
  try {
    const result = await paper("framing", `
      import { get, request, header } from "std:http";
      function main(): void {
        const url = "http://127.0.0.1:${server.port}";
        const chunked = get(url);
        print(chunked.status);
        print(header(chunked.headers, "x-result"));
        print(chunked.body);
        const head = request("HEAD", url);
        print(head.body.length);
        const eof = get(url);
        print(eof.body);
        const short = get(url);
        print(short.status);
        print(short.error);
      }
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "200\nfinal\nabcde\n0\nclose framed\n0\ntruncated HTTP body\n");
    assert.equal(requests, 4);
  } finally {
    await server.close();
  }
});

async function exchange(port, request) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const socket = createConnection({ port, host: "127.0.0.1" });
    try {
      return await new Promise((resolve, reject) => {
        let reply = "";
        socket.setTimeout(5000, () => socket.destroy(new Error("server reply timed out")));
        socket.on("error", reject);
        socket.on("data", chunk => { reply += chunk; });
        socket.on("end", () => resolve(reply));
        socket.on("connect", () => socket.write(request));
      });
    } catch (error) {
      socket.destroy();
      if (error.code !== "ECONNREFUSED" || Date.now() >= deadline) throw error;
      await delay(40);
    }
  }
}

test("HTTP server reads requests from TCP and can reply after a malformed request", async () => {
  const spare = await listen(createServer());
  const port = spare.port;
  await spare.close();
  const running = paper("server", `
    import { net, TcpSocket } from "std:net";
    import { http, HttpRequest } from "std:http";
    function serve(client: TcpSocket): void {
      const incoming: HttpRequest = http.readRequest(client);
      if (incoming.error.length > 0) {
        http.respond(client, 400, "bad request");
      } else {
        const header = "X-Request: " + incoming.method + " " + incoming.target;
        http.respond(client, 201, incoming.body, [move header]);
      }
    }
    function main(): void {
      const server = net.listen("127.0.0.1", ${port});
      for (let i = 0; i < 2; i++) {
        const client = net.accept(server);
        serve(client);
      }
    }
  `);
  try {
    const malformed = await exchange(port, "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: -1\r\n\r\n");
    assert.match(malformed, /^HTTP\/1\.1 400 Bad Request\r\n/);
    const valid = await exchange(port, "POST /echo?x=1 HTTP/1.1\r\nHost: localhost\r\n" +
      "Transfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n");
    assert.match(valid, /^HTTP\/1\.1 201 Created\r\nX-Request: POST \/echo\?x=1\r\n/);
    assert.match(valid, /\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi$/);
  } finally {
    const result = await running;
    assert.equal(result.status, 0, result.stderr);
  }
});

test("HTTP rejects invalid URL and headers and checks message field and socket types", async () => {
  const result = await paper("errors", `
    import { http } from "std:http";
    function main(): void {
      const invalid = http.get("ftp://example.test");
      print(invalid.status);
      print(invalid.error);
      const header = http.request("GET", "http://127.0.0.1", "", ["Host: forged.test"]);
      print(header.status);
      print(header.error);
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\nexpected an http:// or https:// URL\n0\nreserved outgoing HTTP header\n");

  const prelude = 'import { http } from "std:http"; import { net } from "std:net";\n';
  for (const [body, message] of [
    ['const listener = net.listen("127.0.0.1", 0); http.readRequest(listener);', /incompatible type/],
    ['const response = http.get("http://127.0.0.1"); response.body = "x";', /read-only/],
  ]) {
    const check = await paper("invalid", prelude + "function main(): void {" + body + "}", "check");
    assert.equal(check.status, 1, check.stderr);
    assert.match(check.stderr, message);
  }
});

test("HTTP client pipes a binary file larger than the buffered limit in both directions", async () => {
  const size = 17 * 1024 * 1024 + 19;
  const data = Buffer.alloc(size);
  for (let i = 0; i < size; i++) data[i] = (i ^ (i >>> 8)) & 255;
  const file = join(dir, "upload.bin");
  writeFileSync(file, data);
  const observed = [];
  const server = await listen(createHttpServer((request, response) => {
    const hash = createHash("sha256");
    request.on("data", chunk => hash.update(chunk));
    request.on("end", () => {
      observed.push([request.method, request.headers["transfer-encoding"], request.headers["x-stream"], hash.digest("hex")]);
      response.writeHead(201, { "Content-Length": size, "X-Stream": "download" });
      createReadStream(file).pipe(response);
    });
  }));
  try {
    const result = await paper("large-stream", `
      import { HttpStreamResponse, openRequest, readResponse, header } from "std:http";
      import { io, pipe } from "std:io";
      async function main(): void {
        const input = io.openRead("upload.bin");
        const upload = openRequest("POST", "http://127.0.0.1:${server.port}/upload", ["X-Stream: upload"]);
        const sent = await pipe(input, upload, 65521);
        const response: HttpStreamResponse = readResponse(upload);
        print(response.error.length);
        print(response.status);
        print(header(response.headers, "x-stream"));
        const file = io.openWrite("download.bin");
        const received = await pipe(response.body, file, 32381);
        print(sent);
        print(received);
      }
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `0\n201\ndownload\n${size}\n${size}\n`);
    assert.deepEqual(observed, [["POST", "chunked", "upload", createHash("sha256").update(data).digest("hex")]]);
    assert.deepEqual(readFileSync(join(dir, "download.bin")), data);
  } finally {
    await server.close();
  }
});

test("HTTP server pipes a chunked request body straight into its chunked response", async () => {
  const spare = await listen(createServer());
  const port = spare.port;
  await spare.close();
  const running = paper("stream-server", `
    import { net } from "std:net";
    import { HttpStreamRequest, http } from "std:http";
    import { pipe } from "std:io";
    async function main(): void {
      const listener = net.listen("127.0.0.1", ${port});
      const socket = net.accept(listener);
      const upload: HttpStreamRequest = http.readRequestStream(socket);
      if (upload.error.length != 0) {
        http.respond(socket, 400, upload.error);
        return;
      }
      const reply = http.respondStream(socket, 200, ["X-Echo: bytes"]);
      const amount = await pipe(upload.body, reply, 347);
      print(amount);
    }
  `);
  const data = Buffer.alloc(250_123);
  for (let i = 0; i < data.length; i++) data[i] = i & 255;
  try {
    const deadline = Date.now() + 20_000;
    let reply;
    for (;;) {
      try {
        reply = await new Promise((resolve, reject) => {
          const request = httpRequest({ host: "127.0.0.1", port, path: "/echo", method: "POST" }, response => {
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("error", reject);
            response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
          });
          request.setTimeout(5000, () => request.destroy(new Error("streamed echo timed out")));
          request.on("error", reject);
          request.write(data.subarray(0, 1000));
          request.end(data.subarray(1000));
        });
        break;
      } catch (error) {
        if (error.code !== "ECONNREFUSED" || Date.now() >= deadline) throw error;
        await delay(40);
      }
    }
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["x-echo"], "bytes");
    assert.equal(reply.headers["transfer-encoding"], "chunked");
    assert.deepEqual(reply.body, data);
  } finally {
    const result = await running;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, data.length + "\n");
  }
});

test("HTTP download streams decode framing and report malformed bodies during transfer", async () => {
  const replies = [
    "HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;part=yes\r\na\0b\r\n0\r\nX-Trailer: yes\r\n\r\n",
    "HTTP/1.0 200 OK\r\n\r\nclose framed",
    "HTTP/1.1 204 No Content\r\n\r\n",
    "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nshort",
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc!\n0\r\n\r\n",
  ];
  let requests = 0;
  const server = await listen(createServer(socket => {
    socket.on("error", () => {});
    let request = "";
    socket.on("data", data => {
      request += data;
      if (!request.includes("\r\n\r\n")) return;
      socket.removeAllListeners("data");
      const reply = replies[requests++];
      socket.end(reply);
    });
  }));
  const imports = `
    import { getStream } from "std:http";
    import { io } from "std:io";
    import { bytes } from "std:bytes";
    function download(): void {
      const response = getStream("http://127.0.0.1:${server.port}/", ["X-Client: stream"]);
      print(response.status);
      const output = io.memory();
      print(io.pipeSync(response.body, output, 2));
      print(bytes.toString(output.read()));
    }
  `;
  try {
    const ok = await paper("stream-framing", imports + "function main(): void { download(); download(); download(); }");
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, "200\n3\na\0b\n200\n12\nclose framed\n204\n0\n\n");
    for (const [name, error] of [["truncated", "truncated HTTP body"], ["chunk-terminator", "missing HTTP chunk terminator"]]) {
      const bad = await paper(name, imports + "function main(): void { download(); }");
      assert.equal(bad.status, 1, bad.stderr);
      assert.match(bad.stderr, new RegExp(name + "\\.paper:\\d+:\\d+: runtime error: HTTP: " + error));
    }
  } finally {
    await server.close();
  }
});

test("HTTPS verifies the peer and reuses the buffered and streaming HTTP APIs", async () => {
  const fixtures = join(root, "tests", "fixtures");
  const targetsWindows = nativeTarget === windowsTarget || !!process.env.PAPER_WINDOWS_RUNNER;
  const target = targetsWindows ? windowsTarget : nativeTarget;
  const trusted = { ...process.env, SSL_CERT_FILE: programPath(join(fixtures, "https-ca.pem"), target) };
  const clean = { ...process.env };
  delete clean.SSL_CERT_FILE;
  const data = Buffer.alloc(524_313);
  for (let i = 0; i < data.length; i++) data[i] = i & 255;
  writeFileSync(join(dir, "https-upload.bin"), data);
  const observed = [];
  const server = await listen(createHttpsServer({
    cert: readFileSync(join(fixtures, "https-server.pem")),
    key: readFileSync(join(fixtures, "https-server-key.pem")), // Public test fixture.
  }, (request, response) => {
    observed.push([request.method, request.url, request.socket.servername]);
    if (request.url === "/metadata") {
      const metadata = '{"name":"example","version":"1.0.0"}';
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": metadata.length });
      response.end(metadata);
    } else if (request.method === "PUT") {
      const chunks = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => response.end(Buffer.concat(chunks)));
    } else {
      response.writeHead(200, { "Content-Length": data.length });
      response.end(data);
    }
  }));
  try {
    const url = "https://localhost:" + server.port;
    const run = await paper("https", `
      import { http } from "std:http";
      import { io, pipe } from "std:io";
      import { JSON } from "std:json";
      function printVersion(body: string): void {
        const parsed = JSON.parse(body);
        try {
          print(JSON.asString(JSON.get(parsed.value, "version")));
        } catch (error) {
          print(error.message);
        }
      }
      async function main(): void {
        const metadata = http.get("${url}/metadata");
        print(metadata.status);
        printVersion(metadata.body);
        const response = http.getStream("${url}/archive");
        const archive = io.openWrite("https-download.bin");
        const received = await pipe(response.body, archive);
        print(received);
        const file = io.openRead("https-upload.bin");
        const upload = http.openRequest("PUT", "${url}/archive");
        const sent = await pipe(file, upload);
        print(sent);
        const result = http.readResponse(upload);
        const echo = io.openWrite("https-echo.bin");
        const echoed = await pipe(result.body, echo);
        print(echoed);
        const asyncResponse = await http.getStreamAsync("${url}/archive");
        const asyncFile = io.openWrite("https-async.bin");
        const asyncCount = await pipe(asyncResponse.body, asyncFile);
        print(asyncCount);
      }
    `, "run", trusted);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `200\n1.0.0\n${data.length}\n${data.length}\n${data.length}\n${data.length}\n`);
    assert.deepEqual(readFileSync(join(dir, "https-download.bin")), data);
    assert.deepEqual(readFileSync(join(dir, "https-echo.bin")), data);
    assert.deepEqual(readFileSync(join(dir, "https-async.bin")), data);
    assert.deepEqual(observed, [
      ["GET", "/metadata", "localhost"], ["GET", "/archive", "localhost"], ["PUT", "/archive", "localhost"],
      ["GET", "/archive", "localhost"],
    ]);

    const check = (name, host, env) => paper(name, `
      import { getStream } from "std:http";
      function main(): void {
        const bad = getStream("https://${host}:${server.port}/metadata");
        print(bad.status);
        print(bad.error);
      }
    `, "run", env);
    const wrongName = await check("https-identity", "127.0.0.1", trusted);
    assert.equal(wrongName.status, 0, wrongName.stderr);
    assert.match(wrongName.stdout, /^0\nIP address mismatch\n$/);
    const unknownCa = await check("https-untrusted", "localhost", clean);
    assert.equal(unknownCa.status, 0, unknownCa.stderr);
    assert.match(unknownCa.stdout, /^0\n.*(?:certificate|trust roots|issuer).*\n$/i);
    assert.equal(observed.length, 4);
  } finally {
    await server.close();
  }
});

test("async HTTP workers can wait for headers without blocking another request", async () => {
  let pending;
  let released = false;
  function release() {
    if (pending && released) {
      pending.writeHead(200, { "Content-Length": 4 });
      pending.end("data");
    }
  }
  const server = await listen(createHttpServer((request, response) => {
    if (request.url === "/pending") {
      pending = response;
      release();
    } else {
      released = true;
      response.writeHead(204).end();
      release();
    }
  }));
  try {
    const url = "http://127.0.0.1:" + server.port;
    const run = await paper("async-http", `
      import { getAsync, getStreamAsync, requestAsync } from "std:http";
      import { io, pipe } from "std:io";
      import { bytes } from "std:bytes";

      async function main(): void {
        const pending = getStreamAsync("${url}/pending");
        const response = await requestAsync("POST", "${url}/release");
        print(response.status);
        const stream = await pending;
        print(stream.status);
        const output = io.memory();
        const length = await pipe(stream.body, output);
        print(length);
        print(bytes.toString(output.read()));
        const invalid = await getAsync("ftp://unused.invalid");
        print(invalid.status);
        print(invalid.error.length > 0);
        const abandoned = getStreamAsync("${url}/pending");
        cancel(abandoned);
      }
    `);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "204\n200\n4\ndata\n0\ntrue\n");

    const sync = await paper("async-http-in-sync", `
      import { getAsync } from "std:http";
      function main(): void { getAsync("http://127.0.0.1"); }
    `, "check");
    assert.equal(sync.status, 1, sync.stderr);
    assert.match(sync.stderr, /async HTTP methods require an async function/);
  } finally {
    await server.close();
  }
});
