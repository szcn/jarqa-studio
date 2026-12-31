/**
 * Reads the package name an APK declares, from the file itself: the name Bitrise reports is not
 * what `adb` installs. Asked before every installation, so that a production package never
 * reaches a device.
 *
 * It reads only as much as that needs: the zip directory, `AndroidManifest.xml`, and in it the
 * `package` attribute of the root element (Android's binary XML). Anything unexpected, also
 * anything Android might read differently (two manifests, two values), is null.
 *
 * What Android does was read in AOSP (`libandroidfw/ResourceTypes.cpp`,
 * `libziparchive/zip_archive.cc`; Android 12 and main). Where it repairs and might see another name
 * this gives up; what it merely skips is skipped here too, so that real files stay readable.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { AppPackageName } from '@studio/contracts';

const MANIFEST = 'AndroidManifest.xml';
const DIRECTORY_MAX = 64 * 1024 * 1024;
const MANIFEST_MAX = 8 * 1024 * 1024;
/** In the XML "no string" and "no namespace"; in a zip "see the zip64 record". */
const NONE = 0xffffffff;

export async function apkPackageName(file: string): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const manifest = await manifestOf(handle);
    return manifest && (AppPackageName.safeParse(packageOf(manifest)).data ?? null);
  } catch {
    // Reading past the end of a damaged file, or a broken compressed stream.
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/* ------------------------------------------------------------------------ zip */

async function read(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new RangeError('dosya kısa');
  return buffer;
}

/** The one `AndroidManifest.xml` of the zip; null when there is none, or more than one. */
async function manifestOf(handle: FileHandle): Promise<Buffer | null> {
  const stat = await handle.stat();
  // Below 4 GB no 32-bit position in the zip can be one that stands for a zip64 record.
  if (!stat.isFile() || stat.size >= NONE) return null;

  // The end record is last; only a comment, whose length it names, follows. Android takes the last
  // signature it finds and refuses the file when that length does not fit.
  const tail = await read(
    handle,
    Math.max(0, stat.size - 22 - 0xffff),
    Math.min(stat.size, 22 + 0xffff),
  );
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'), tail.length - 22);
  if (end < 0 || tail.readUInt16LE(end + 20) !== tail.length - end - 22) return null;
  // Any field at its maximum: the real values, and maybe another directory, are in a zip64 record.
  const shorts = [8, 10, 20].map((at) => tail.readUInt16LE(end + at));
  const entries = tail.readUInt16LE(end + 10);
  const directorySize = tail.readUInt32LE(end + 12);
  const directoryAt = tail.readUInt32LE(end + 16);
  if (shorts.includes(0xffff) || directorySize > DIRECTORY_MAX) return null;

  const directory = await read(handle, directoryAt, directorySize);
  const found: Array<{ method: number; packed: number; size: number; at: number }> = [];
  let count = 0;
  for (let at = 0; at < directory.length; count += 1) {
    if (directory.readUInt32LE(at) !== 0x02014b50) return null;
    const nameEnd = at + 46 + directory.readUInt16LE(at + 28);
    if (directory.toString('latin1', at + 46, nameEnd) === MANIFEST)
      found.push({
        method: directory.readUInt16LE(at + 10),
        packed: directory.readUInt32LE(at + 20),
        size: directory.readUInt32LE(at + 24),
        at: directory.readUInt32LE(at + 42),
      });
    at = nameEnd + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  // Android reads as many entries as the end record says, not to the end of the directory.
  if (count !== entries) return null;
  const [entry, ...others] = found;
  if (!entry || others.length > 0) return null;
  if (entry.packed > MANIFEST_MAX || entry.size > MANIFEST_MAX) return null;

  const local = await read(handle, entry.at, 30);
  if (local.readUInt32LE(0) !== 0x04034b50) return null;
  const dataAt = entry.at + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  const data = await read(handle, dataAt, entry.packed);
  if (entry.method === 0) return entry.size === entry.packed ? data : null;
  if (entry.method !== 8) return null;
  const inflated = inflateRawSync(data, { maxOutputLength: MANIFEST_MAX });
  return inflated.length === entry.size ? inflated : null;
}

/* ----------------------------------------------------------------- binary XML */

const XML = 0x0003;
const STRING_POOL = 0x0001;
const START_ELEMENT = 0x0102;
const TYPE_STRING = 0x03;

/**
 * The `package` attribute of the root element, which must be `<manifest>`. Of several string pools
 * before it Android uses the last one; build tools write one, so a second one makes this null.
 */
function packageOf(xml: Buffer): string | null {
  const end = xml.readUInt32LE(4);
  if (xml.readUInt16LE(0) !== XML || end > xml.length) return null;
  let pool: number | null = null;
  for (let at = xml.readUInt16LE(2); at < end;) {
    const type = xml.readUInt16LE(at);
    const header = xml.readUInt16LE(at + 2);
    const size = xml.readUInt32LE(at + 4);
    // Android refuses these files.
    if (header < 8 || header > size || size > end - at || ((header | size) & 3) !== 0) return null;
    if (type === STRING_POOL) {
      if (pool !== null) return null;
      pool = at;
    }
    if (type === START_ELEMENT) return pool === null ? null : packageAttribute(xml, pool, at);
    at += size;
  }
  return null;
}

function packageAttribute(xml: Buffer, pool: number, element: number): string | null {
  const node = element + xml.readUInt16LE(element + 2);
  if (stringAt(xml, pool, xml.readUInt32LE(node + 4)) !== 'manifest') return null;
  const first = node + xml.readUInt16LE(node + 8);
  const size = xml.readUInt16LE(node + 10);
  const count = xml.readUInt16LE(node + 12);
  const values: Array<string | null> = [];
  for (let i = 0; i < count; i += 1) {
    const at = first + i * size;
    const name = stringAt(xml, pool, xml.readUInt32LE(at + 4));
    // An unreadable name may be `package` to Android, and so may one in a namespace: it takes a
    // namespace it cannot look up for none.
    if (name === null) return null;
    if (name !== 'package') continue;
    if (xml.readUInt32LE(at) !== NONE) return null;
    // The value is there twice, as text and as a typed value; they have to agree.
    const text = stringAt(xml, pool, xml.readUInt32LE(at + 8));
    const typed =
      xml.readUInt8(at + 15) === TYPE_STRING
        ? stringAt(xml, pool, xml.readUInt32LE(at + 16))
        : null;
    values.push(text === typed ? text : null);
  }
  return values.length === 1 ? values[0]! : null;
}

/** Null also for the ways to write a string that no build tool uses but Android understands. */
function stringAt(xml: Buffer, pool: number, index: number): string | null {
  if (index >= xml.readUInt32LE(pool + 8)) return null;
  const isUtf8 = (xml.readUInt32LE(pool + 16) & (1 << 8)) !== 0;
  const offsets = pool + xml.readUInt16LE(pool + 2);
  const offset = xml.readUInt32LE(offsets + 4 * index);
  const at = pool + xml.readUInt32LE(pool + 20) + offset;
  if (!isUtf8) {
    // Android rounds an odd offset down. A length with its top bit set takes two units.
    const length = xml.readUInt16LE(at);
    if (offset % 2 !== 0 || length >= 0x8000) return null;
    const text = slice(xml, at + 2, length * 2 + 2).toString('utf16le');
    return text.endsWith('\0') ? text.slice(0, -1) : null;
  }
  // The length in characters, then in bytes; one with its top bit set takes two bytes.
  const length = xml.readUInt8(at + 1);
  if (xml.readUInt8(at) >= 0x80 || length >= 0x80) return null;
  const text = slice(xml, at + 2, length + 1).toString('utf8');
  return text.endsWith('\0') ? text.slice(0, -1) : null;
}

function slice(xml: Buffer, at: number, length: number): Buffer {
  if (at + length > xml.length) throw new RangeError('manifest kısa');
  return xml.subarray(at, at + length);
}
