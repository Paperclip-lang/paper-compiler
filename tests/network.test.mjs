import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-network-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(source, command = "run", ...flags) {
  const name = join(dir, "main.paper");
  writeFileSync(name, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, name, ...flags],
    { cwd: dir, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("TCP listens on an ephemeral port, accepts, transfers bytes and supports half-close", () => {
  const source = String.raw`
    import { net, TcpSocket, TcpListener } from "std:net";
    function collect(socket: TcpSocket): string {
      let text = "";
      while (true) {
        const part = net.read(socket, 2);
        if (part.length == 0) { break; }
        text = text + part;
      }
      return move text;
    }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const listener: TcpListener = net.listen("127.0.0.1", 0);
        const port = net.localPort(listener);
        const original = net.connect("127.0.0.1", port);
        const client = copy original;
        net.close(move original);
        const server = net.accept(listener);
        print(net.localPort(server) == port);
        net.write(client, "a\0b");
        net.shutdown(client);
        const request = collect(server);
        print(request.length);
        print(request[1] as i32);
        net.write(server, "reply");
        net.shutdown(server);
        print(collect(client));
        net.close(move listener);
      }
      print(memoryLogical(storage));
    }
  `;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper(source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "true\n3\n0\nreply\n0\n");
  }
});

test("UDP preserves packet boundaries, empty datagrams and the sender endpoint over IPv4 and IPv6", () => {
  const source = `
    import { dgram, Datagram, UdpSocket } from "std:dgram";
    function roundTrip(host: string): void {
      const origin: UdpSocket = dgram.bind(host, 0);
      const target = dgram.bind(host, 0);
      const port = dgram.localPort(target);
      dgram.send(origin, "", host, port);
      dgram.send(origin, "hello", host, port);
      const empty: Datagram = dgram.receive(target, 32);
      const next = dgram.receive(target, 32);
      print(empty.data.length);
      print(next.data);
      print(next.address == host);
      print(next.port == dgram.localPort(origin) && empty.port == next.port);
      dgram.close(move target);
    }
    function main(): void {
      roundTrip("127.0.0.1");
      roundTrip("::1");
    }
  `;
  const run = paper(source, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "0\nhello\ntrue\ntrue\n".repeat(2));
});

test("DNS lookup filters IPv4 and IPv6, reverse uses the system resolver", () => {
  const source = `
    import { dns } from "std";
    import { lookup as addresses, resolveNs } from "std:dns";
    function nameservers(host: string): string[] { return resolveNs(host); }
    function main(): void {
      const names = addresses("localhost", 4);
      const v6 = dns.lookup("::1", 6);
      const automatic = dns.lookup("127.0.0.1");
      print(names.length > 0);
      print(v6[0]);
      print(automatic[0]);
      print(dns.reverse("127.0.0.1").length > 0);
    }
  `;
  const run = paper(source);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "true\n::1\n127.0.0.1\ntrue\n");
  const mir = paper(source, "emit-ir", "--stage", "mir");
  assert.equal(mir.status, 0, mir.stderr);
  assert.ok(JSON.parse(mir.stdout).functions.find(fn => fn.name === "nameservers").effects.includes("io"));
});

test("network diagnostics cover ownership, port validation, DNS errors and datagram truncation", () => {
  const prelude = 'import { net, dgram, dns } from "std"; function main(): void { ';
  for (const [body, message, mode] of [
    ['const s = dgram.bind("127.0.0.1", 0); net.read(s, 1);', /incompatible type/, "check"],
    ['const s = net.listen("127.0.0.1", 0); net.close(s);', /owned value/, "check"],
    ['net.listen("127.0.0.1", 65536);', /port must be between 0 and 65535/, "run"],
    ['dns.lookup("127.0.0.1", 5);', /family must be 0, 4 or 6/, "run"],
    ['dns.reverse("not an IP address");', /runtime error: dns\.reverse:/, "run"],
    [`const s = dgram.bind("127.0.0.1", 0);
      dgram.send(s, "too long", "127.0.0.1", dgram.localPort(s));
      dgram.receive(s, 2);`, /runtime error: dgram\.receive:/, "run"],
  ]) {
    const result = paper(prelude + body + " }", mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
});

test("resolveNs queries NS and returns unique nameserver names through the native DNS APIs", () => {
  const windows = process.platform === "win32" || !!process.env.PAPER_WINDOWS_RUNNER;
  const target = windows ? "x86_64-w64-windows-gnu" : "x86_64-unknown-linux-gnu";
  const fixture = join(dir, "dns-fixture.c");
  const source = join(dir, "nameservers.paper");
  const generated = join(dir, "nameservers.c");
  const binary = join(dir, windows ? "nameservers.exe" : "nameservers");
  writeFileSync(source, `
    import { resolveNs } from "std:dns";
    import { argv } from "std:process";
    function main(): void {
      const args = argv;
      const records = resolveNs(args[1]);
      print(records.length);
      for (let i: usize = 0; i < records.length; i++) print(records[i]);
    }
  `);
  writeFileSync(fixture, `
#include <string.h>
#ifdef _WIN32
#include <winsock2.h>
#include <windns.h>

DNS_STATUS WINAPI DnsQuery_A(PCSTR name, WORD type, DWORD options, PIP4_ARRAY servers,
                             PDNS_RECORD *result, PVOID *reserved) {
    static DNS_RECORDA records[3];
    if (strcmp(name, "example.test") || type != DNS_TYPE_NS) return DNS_ERROR_RCODE_NAME_ERROR;
    for (int i = 0; i < 3; i++) {
        records[i].pNext = i < 2 ? &records[i + 1] : NULL;
        records[i].wType = DNS_TYPE_NS;
        records[i].Flags.S.Section = DnsSectionAnswer;
        records[i].Data.NS.pNameHost = i == 1 ? "ns2.example.test" : "ns1.example.test";
    }
    *result = (PDNS_RECORD)records;
    return 0;
}

VOID WINAPI DnsFree(PVOID data, DNS_FREE_TYPE type) { (void)data; (void)type; }
#else
#include <resolv.h>

int res_nquery(res_state state, const char *name, int klass, int type,
               unsigned char *answer, int capacity) {
    // Compressed DNS response with a repeated NS answer. Each target name
    // consists of an nsN label followed by a pointer to the question name.
    static const unsigned char response[] = {
        0x11, 0x22, 0x81, 0x80, 0, 1, 0, 3, 0, 0, 0, 0,
        7, 'e','x','a','m','p','l','e', 4, 't','e','s','t', 0, 0, 2, 0, 1,
        0xc0, 12, 0, 2, 0, 1, 0, 0, 0, 30, 0, 6, 3, 'n','s','1', 0xc0, 12,
        0xc0, 12, 0, 2, 0, 1, 0, 0, 0, 30, 0, 6, 3, 'n','s','2', 0xc0, 12,
        0xc0, 12, 0, 2, 0, 1, 0, 0, 0, 30, 0, 6, 3, 'n','s','1', 0xc0, 12,
    };
    if (strcmp(name, "example.test") || klass != ns_c_in || type != ns_t_ns || capacity < sizeof(response)) {
        state->res_h_errno = 3;
        return -1;
    }
    memcpy(answer, response, sizeof(response));
    return sizeof(response);
}
#endif
  `);
  function invoke(command, args) {
    const result = spawnSync(command, args, { cwd: dir, encoding: "utf8", timeout: 30_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replaceAll("\r\n", "\n");
  }
  invoke(process.execPath, [join(root, "bin", "paper.mjs"), "build", source, "--emit", "c", "-o", generated]);
  invoke(process.env.PAPER_CLANG || "clang", [
    "--target=" + target, "-I", join(root, "runtime"), generated, fixture,
    ...["net.c", "memory.c", "process.c"].map(file => join(root, "runtime", file)),
    ...(windows ? ["-municode", "-lws2_32", "-ldnsapi"] : ["-pthread", "-lresolv"]), "-lm", "-o", binary,
  ]);
  const runner = process.platform === "win32" ? undefined : process.env.PAPER_WINDOWS_RUNNER;
  assert.equal(invoke(runner ?? binary, runner ? [binary, "example.test"] : ["example.test"]),
    "2\nns1.example.test\nns2.example.test\n");
});
