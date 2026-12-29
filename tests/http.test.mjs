import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-http-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command = "run") {
  const path = join(dir, name + ".paper");
  writeFileSync(path, source);
  const child = spawn(process.execPath, [join(root, "bin", "paper.mjs"), command, path],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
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
      const invalid = http.get("https://example.test");
      print(invalid.status);
      print(invalid.error);
      const header = http.request("GET", "http://127.0.0.1", "", ["Host: forged.test"]);
      print(header.status);
      print(header.error);
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\nexpected an http:// URL\n0\nreserved outgoing HTTP header\n");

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
