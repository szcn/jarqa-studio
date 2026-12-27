/**
 * İz kaydından (Playwright `trace.zip`) gizli değerleri siler. İz kaydı eylem girdilerini, DOM
 * anlık görüntülerini ve istek gövdelerini taşır: `{{secret:AD}}` ile çözülen değer bunların
 * içinde düz metin olarak durur. Arşiv diske yazılmadan önce her girdisi açılır, değerin bilinen
 * biçimleri maskeyle değiştirilir ve arşiv yeniden yazılır.
 *
 * Arşiv okunamıyorsa (bozuk, zip64, bilinmeyen sıkıştırma) `null` döner: çağıran iz kaydını
 * saklamaz. Gizli değer taşıyabilecek bir dosyayı olduğu gibi saklamak seçenek değildir.
 */
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN = 22;
const UTF8_FLAG = 0x0800;
/** Açılmış tek girdi için üst sınır; iz kaydı kaynakları bunun çok altındadır. */
const MAX_ENTRY_BYTES = 512 * 1024 * 1024;

export interface ZipEntry {
  name: Buffer;
  method: number;
  flags: number;
  time: number;
  date: number;
  externalAttributes: number;
  data: Buffer;
}

/** Arşivin girdileri, açılmış içerikleriyle; arşiv okunamıyorsa `null` (hata fırlatabilir). */
export function readZipEntries(zip: Buffer): ZipEntry[] | null {
  let eocd = -1;
  for (let at = zip.length - EOCD_MIN; at >= Math.max(0, zip.length - EOCD_MIN - 0xffff); at -= 1)
    if (zip.readUInt32LE(at) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  if (eocd < 0) return null;
  const count = zip.readUInt16LE(eocd + 10);
  const directorySize = zip.readUInt32LE(eocd + 12);
  const directoryAt = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || directorySize === 0xffffffff || directoryAt === 0xffffffff) return null;
  const entries: ZipEntry[] = [];
  let at = directoryAt;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL_SIGNATURE) return null;
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localAt = zip.readUInt32LE(at + 42);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localAt === 0xffffffff) return null;
    if ((flags & 0x1) !== 0 || size > MAX_ENTRY_BYTES) return null; // şifreli ya da aşırı büyük
    if (localAt + 30 > zip.length || zip.readUInt32LE(localAt) !== LOCAL_SIGNATURE) return null;
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    if (dataAt + compressedSize > zip.length) return null;
    const raw = zip.subarray(dataAt, dataAt + compressedSize);
    let data: Buffer;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
    else return null;
    entries.push({
      name: Buffer.from(zip.subarray(at + 46, at + 46 + nameLength)),
      method,
      flags,
      time: zip.readUInt16LE(at + 12),
      date: zip.readUInt16LE(at + 14),
      externalAttributes: zip.readUInt32LE(at + 38),
      data,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Girdilerden yeni bir arşiv yazar; 4 GB sınırı aşılırsa `null`. */
export function writeZipEntries(entries: readonly ZipEntry[]): Buffer | null {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const body = entry.method === 8 ? deflateRawSync(entry.data) : entry.data;
    if (body.length >= 0xffffffff || entry.data.length >= 0xffffffff) return null;
    const checksum = crc32(entry.data);
    const flags = entry.flags & UTF8_FLAG; // boyutlar başlıkta: veri tanımlayıcısı yok
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt16LE(entry.time, 10);
    local.writeUInt16LE(entry.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(entry.name.length, 26);
    local.writeUInt16LE(0, 28);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(entry.method, 10);
    header.writeUInt16LE(entry.time, 12);
    header.writeUInt16LE(entry.date, 14);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(entry.name.length, 28);
    header.writeUInt32LE(entry.externalAttributes, 38);
    header.writeUInt32LE(offset, 42);
    parts.push(local, entry.name, body);
    central.push(header, entry.name);
    offset += local.length + entry.name.length + body.length;
    if (offset >= 0xffffffff) return null;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(EOCD_MIN);
  end.writeUInt32LE(EOCD_SIGNATURE, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

function replaceAll(data: Buffer, needle: Buffer, replacement: Buffer): Buffer {
  let at = data.indexOf(needle);
  if (at < 0) return data;
  const out: Buffer[] = [];
  let from = 0;
  while (at >= 0) {
    out.push(data.subarray(from, at), replacement);
    from = at + needle.length;
    at = data.indexOf(needle, from);
  }
  out.push(data.subarray(from));
  return Buffer.concat(out);
}

/**
 * `variants` içindeki her değeri arşivin bütün girdilerinde `mask` ile değiştirir. Uzun değer
 * önce işlenir. Değer yoksa arşiv olduğu gibi döner; arşiv işlenemiyorsa `null`.
 */
export function redactZip(zip: Buffer, variants: readonly string[], mask: string): Buffer | null {
  const needles = [...new Set(variants)]
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((value) => Buffer.from(value, 'utf8'));
  if (needles.length === 0) return zip;
  try {
    const entries = readZipEntries(zip);
    if (!entries) return null;
    const replacement = Buffer.from(mask, 'utf8');
    if (entries.length > 0xfffe) return null;
    for (const entry of entries)
      for (const needle of needles) entry.data = replaceAll(entry.data, needle, replacement);
    return writeZipEntries(entries);
  } catch {
    return null;
  }
}
