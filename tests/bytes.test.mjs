import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(root, "build", "paper-bytes-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(name, source, command = "run", ...flags) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, source);
  const result = spawnSync(process.execPath, [join(root, "bin", "paper.mjs"), command, path, ...flags],
    { cwd: dir, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  result.stdout = result.stdout.replaceAll("\r\n", "\n");
  return result;
}

test("std:bytes matches DataView for signed, unsigned and floating-point values in both orders", () => {
  const cases = [
    ["U8", 1, "255", "setUint8", 255],
    ["I8", 1, "-128", "setInt8", -128],
    ["U16", 2, "4660", "setUint16", 4660],
    ["I16", 2, "-30001", "setInt16", -30001],
    ["U32", 4, "2309737967", "setUint32", 2309737967],
    ["I32", 4, "-2147483648", "setInt32", -2147483648],
    ["U64", 8, "18364758544493064720", "setBigUint64", 18364758544493064720n],
    ["I64", 8, "-9223372036854775808", "setBigInt64", -9223372036854775808n],
    ["F32", 4, "13.625", "setFloat32", 13.625],
    ["F64", 8, "-123.25", "setFloat64", -123.25],
  ];
  const capacity = 2 + cases.reduce((total, [, width]) => total + (width === 1 ? width : width * 2), 0);
  const expected = new Uint8Array(capacity);
  const view = new DataView(expected.buffer);
  const writes = [], reads = [];
  let offset = 1;
  for (const [type, width, literal, setter, value] of cases) {
    for (const order of width === 1 ? [""] : ["LE", "BE"]) {
      view[setter](offset, value, order === "LE");
      writes.push(`bytes.write${type}${order}(buffer, ${offset}, ${literal});`);
      reads.push(`print(bytes.read${type}${order}(buffer, ${offset}) == ${literal});`);
      offset += width;
    }
  }
  const source = `
    import { bytes, ByteBuffer } from "std";
    import { readU8 as atByte } from "std:bytes";
    function main(): void {
      const buffer: ByteBuffer = bytes.alloc(${capacity});
      ${writes.join("\n")}
      for (let i: usize = 0; i < buffer.length; i++) print(atByte(buffer, i));
      ${reads.join("\n")}
    }
  `;
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("numbers", source, "run", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trimEnd().split("\n"), [...expected].map(String).concat(reads.map(() => "true")));
  }
});

test("byte buffers interoperate with filesystem bytes and copy slices and strings", () => {
  const source = String.raw`
    import { bytes, ByteBuffer } from "std:bytes";
    import { fs, FsError } from "std:fs";
    function roundTrip(): void throws FsError {
      const data: ByteBuffer = bytes.fromString("é\0x");
      const segment = bytes.slice(data, 1, 3);
      print(segment.length);
      print(segment[0] as i32);
      print(segment[1] as i32);
      const frozen = bytes.toString(segment);
      bytes.writeU8(segment, 0, 7);
      print(frozen[0] as i32);
      print(data[1] as i32);
      fs.writeFileSync("bytes.bin", data);
      const readBack: ByteBuffer = fs.readFileSync("bytes.bin");
      print(bytes.readU16BE(readBack, 0));
      print(bytes.readU16LE(readBack, 2));
      const empty = bytes.alloc(0);
      print(bytes.slice(empty, 0, 0).length);
    }
    function main(): void {
      try { roundTrip(); }
      catch (error: FsError) { print(error.message); }
    }
  `;
  const run = paper("interop", source);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "2\n169\n0\n169\n169\n50089\n30720\n0\n");
});

test("byte access spans mapped pages and respects memory-domain lifetimes", () => {
  const source = `
    import { bytes, ByteBuffer } from "std:bytes";
    function setValue(buffer: ByteBuffer): void {
      bytes.writeU64BE(buffer, 4093, 18446744073709551615);
    }
    function main(): void {
      const storage = new TieredMemory(16384);
      memory (storage) {
        const buffer = bytes.alloc(8200);
        print(bytes.readU64LE(buffer, 4093));
        setValue(buffer);
        print(bytes.readU64BE(buffer, 4093));
        const sliced = bytes.slice(buffer, 4091, 4103);
        print(bytes.readU64BE(sliced, 2));
      }
      print(memoryLogical(storage));
    }
  `;
  const run = paper("tiered", source, "run", "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "0\n18446744073709551615\n18446744073709551615\n0\n");
});

test("writes require exclusive access and invalid byte ranges produce source diagnostics", () => {
  const prelude = 'import { bytes } from "std:bytes";\n';
  for (const [name, body, message, mode] of [
    ["alias", 'const b = bytes.alloc(4); const alias = b; bytes.writeU8(alias, 0, 1);',
      /read-only alias cannot supply exclusive access/, "check"],
    ["live-view", 'const b = bytes.alloc(4); const alias = b; bytes.writeU8(b, 0, 1); print(alias.length);',
      /conflicting access/, "check"],
    ["bad-value", 'const b = bytes.alloc(4); bytes.writeU16LE(b, 0, 65536);',
      /out of range/, "check"],
    ["bad-type", 'bytes.readU32LE("abcd", 0);', /incompatible type/, "check"],
    ["read-overflow", 'const b = bytes.alloc(1); bytes.readU16BE(b, 18446744073709551615);',
      /runtime error: byte buffer access is out of bounds/, "run"],
    ["write-overflow", 'const b = bytes.alloc(4); bytes.writeU16LE(b, 3, 0);',
      /runtime error: byte buffer access is out of bounds/, "run"],
    ["slice-order", 'const b = bytes.alloc(4); bytes.slice(b, 3, 2);',
      /runtime error: byte buffer slice bounds are out of range/, "run"],
  ]) {
    const result = paper(name, prelude + `function main(): void { ${body} }`, mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message, name);
  }
  const indirect = paper("indirect-write", prelude + `
    function setFirst(buffer: u8[]): void { bytes.writeU8(buffer, 0, 1); }
    function main(): void {
      const buffer = bytes.alloc(1);
      const view = buffer;
      setFirst(view);
    }
  `, "check");
  assert.equal(indirect.status, 1, indirect.stderr);
  assert.match(indirect.stderr, /read-only alias cannot supply exclusive access/);
  const global = paper("global-snapshot", prelude + `
    class Holder { static buffer: u8[] = bytes.alloc(1); }
    function main(): void { bytes.writeU8(Holder.buffer, 0, 1); }
  `, "check");
  assert.equal(global.status, 1, global.stderr);
  assert.match(global.stderr, /replace a managed static field/);
});

test("copying a byte range to a different domain requires export permission", () => {
  const result = paper("no-export", `
    import { bytes, ByteBuffer } from "std:bytes";
    class Holder { data: ByteBuffer; }
    function main(): void {
      const secret = new OpaqueMemory(false);
      const target = new OpaqueMemory();
      memory (secret) {
        const holder = new Holder(bytes.alloc(4));
        bytes.writeU16BE(holder.data, 1, 256);
        memory (target) { bytes.slice(holder.data, 1, 3); }
      }
    }
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /source memory domain forbids export/);
});
