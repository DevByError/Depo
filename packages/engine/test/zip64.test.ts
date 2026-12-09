import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { extractZip, listZip, readZipEntry } from "../src/util/unzip";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

/**
 * A ZIP64 archive the way big GitHub downloads are written: every entry keeps its sizes and offset
 * in the ZIP64 extra field, and the end record points to a ZIP64 end record.
 */
function zip64(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(45, 4);
    loc.writeUInt16LE(8, 8);
    loc.writeUInt32LE(0xffffffff, 18);
    loc.writeUInt32LE(0xffffffff, 22);
    loc.writeUInt16LE(nameBuf.length, 26);
    const locExtra = Buffer.concat([Buffer.from([1, 0, 16, 0]), u64(raw.length), u64(data.length)]);
    loc.writeUInt16LE(locExtra.length, 28);
    const local = Buffer.concat([loc, nameBuf, locExtra, data]);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(45, 4);
    cen.writeUInt16LE(45, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(0xffffffff, 20);
    cen.writeUInt32LE(0xffffffff, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    // An unrelated extra field first, as real archives have (0x5455 = timestamp).
    const other = Buffer.from([0x55, 0x54, 5, 0, 1, 0, 0, 0, 0]);
    const z64 = Buffer.concat([Buffer.from([1, 0, 24, 0]), u64(raw.length), u64(data.length), u64(offset)]);
    cen.writeUInt16LE(other.length + z64.length, 30);
    cen.writeUInt32LE(0xffffffff, 42);
    central.push(Buffer.concat([cen, nameBuf, other, z64]));
    locals.push(local);
    offset += local.length;
  }
  const cd = Buffer.concat(central);
  const cdOffset = offset;
  const count = central.length;
  const rec = Buffer.alloc(56);
  rec.writeUInt32LE(0x06064b50, 0);
  rec.writeBigUInt64LE(44n, 4);
  rec.writeUInt16LE(45, 12);
  rec.writeUInt16LE(45, 14);
  rec.writeBigUInt64LE(BigInt(count), 24);
  rec.writeBigUInt64LE(BigInt(count), 32);
  rec.writeBigUInt64LE(BigInt(cd.length), 40);
  rec.writeBigUInt64LE(BigInt(cdOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(cdOffset + cd.length), 8);
  locator.writeUInt32LE(1, 16);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([...locals, cd, rec, locator, end]);
}

describe("ZIP64 archives (big GitHub downloads such as Bun's)", () => {
  test("lists, reads and extracts entries whose sizes and offsets are in the ZIP64 fields", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "depo-zip64-"));
    dirs.push(dir);
    const file = path.join(dir, "bun-main.zip");
    fs.writeFileSync(
      file,
      zip64({
        "bun-main/docs/runtime/index.md": "# Bun runtime\nBun is a fast JavaScript runtime.\n".repeat(20),
        "bun-main/docs/test/writing.mdx": "# Writing tests\nUse bun:test.\n",
        "bun-main/src/main.zig": "pub fn main() void {}",
      }),
    );
    const entries = listZip(file);
    expect(entries.map((e) => e.name)).toEqual([
      "bun-main/docs/runtime/index.md",
      "bun-main/docs/test/writing.mdx",
      "bun-main/src/main.zig",
    ]);
    expect(entries[0]?.size).toBe("# Bun runtime\nBun is a fast JavaScript runtime.\n".length * 20);
    expect(readZipEntry(file, entries[1] as (typeof entries)[0]).toString()).toContain("bun:test");
    const out = path.join(dir, "out");
    const written = extractZip(file, out, { strip: 1, filter: (n) => n.includes("/docs/") });
    expect(written.sort()).toEqual(["docs/runtime/index.md", "docs/test/writing.mdx"]);
    expect(fs.readFileSync(path.join(out, "docs/runtime/index.md"), "utf8")).toContain(
      "fast JavaScript runtime",
    );
  });

  test("a ZIP64 end record without its locator is reported as damaged, not read wrongly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "depo-zip64-"));
    dirs.push(dir);
    const good = zip64({ "a/b.md": "# B\ntext" });
    // Drop the locator (20 bytes before the 22-byte end record).
    const broken = Buffer.concat([good.subarray(0, good.length - 42), good.subarray(good.length - 22)]);
    const file = path.join(dir, "broken.zip");
    fs.writeFileSync(file, broken);
    expect(() => listZip(file)).toThrow(/damaged/);
  });
});
