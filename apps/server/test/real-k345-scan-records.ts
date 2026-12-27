/**
 * K-345: kayıtlı koşularda oturum belirteci kalmış mı? Yalnız SAYAR.
 *
 * Verilen Studio veritabanını salt okunur açar, her tablonun her metin sütununu
 * `maskCredentials` kalıplarıyla tarar ve tablo.sütun başına kaç satırda eşleşme olduğunu
 * yazar. Hiçbir değer, satır kimliği ya da metin parçası yazdırılmaz; veritabanı değişmez.
 *
 * İkinci bağımsız değişken verilirse (veri dizininin `runs` klasörü) kanıt dosyalarını da tarar:
 * metin türündeki dosyalar (20 MB'a kadar), dosya türü klasörü başına kaç dosyada eşleşme olduğu.
 *
 * Çalıştırma: `cd apps/server && node test/real-k345-scan-records.ts <studio.db> [<runs dizini>]`
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { maskCredentials } from '../src/providers/redact.ts';

const file = process.argv[2];
if (file === undefined) {
  process.stderr.write('kullanım: node test/real-k345-scan-records.ts <studio.db>\n');
  process.exit(2);
}
const db = new DatabaseSync(file, { readOnly: true });
const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  .all() as Array<{ name: string }>;
const KINDS: Array<[string, RegExp]> = [
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/],
  ['bearer', /\b(?:Bearer|Basic)\s+(?!\*\*\*)[A-Za-z0-9._~+/=-]{8,}/i],
];
let rowsScanned = 0;
let total = 0;
const hits: Array<{ column: string; rows: number; jwt: number; bearer: number; other: number }> =
  [];
for (const { name } of tables) {
  const columns = (
    db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; type: string }>
  )
    .filter((c) => /TEXT|CLOB|CHAR|JSON|^$/i.test(c.type))
    .map((c) => c.name);
  for (const column of columns) {
    let rows = 0;
    let jwt = 0;
    let bearer = 0;
    for (const row of db
      .prepare(`SELECT "${column}" AS v FROM "${name}" WHERE "${column}" IS NOT NULL`)
      .iterate() as Iterable<{ v: unknown }>) {
      if (typeof row.v !== 'string' || row.v.length < 16) continue;
      rowsScanned += 1;
      if (maskCredentials(row.v) === row.v) continue;
      rows += 1;
      if (KINDS[0]![1].test(row.v)) jwt += 1;
      else if (KINDS[1]![1].test(row.v)) bearer += 1;
    }
    if (rows > 0) {
      hits.push({ column: `${name}.${column}`, rows, jwt, bearer, other: rows - jwt - bearer });
      total += rows;
    }
  }
}
db.close();
process.stdout.write(
  `${JSON.stringify(
    { tables: tables.length, valuesScanned: rowsScanned, rowsWithCredential: total, hits },
    null,
    1,
  )}\n`,
);

const runs = process.argv[3];
if (runs !== undefined) {
  const byKind = new Map<string, { files: number; withCredential: number; jwt: number }>();
  let skipped = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const kind = path.basename(path.dirname(full));
      const head = readFileSync(full).subarray(0, 4096);
      if (head.includes(0) || statSync(full).size > 20_000_000) {
        skipped += 1;
        continue;
      }
      const text = readFileSync(full, 'utf8');
      const row = byKind.get(kind) ?? { files: 0, withCredential: 0, jwt: 0 };
      row.files += 1;
      if (maskCredentials(text) !== text) {
        row.withCredential += 1;
        if (KINDS[0]![1].test(text)) row.jwt += 1;
      }
      byKind.set(kind, row);
    }
  };
  walk(runs);
  process.stdout.write(
    `${JSON.stringify({ binaryOrLargeSkipped: skipped, files: Object.fromEntries(byKind) }, null, 1)}\n`,
  );
}
