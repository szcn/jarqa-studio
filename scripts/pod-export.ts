/**
 * K-342 (FAZ 10): yerel Studio verisini pod için paketler (`docs/POD.md` §6).
 *
 *   STUDIO_SECRET_KEY=<pod anahtarı> node scripts/pod-export.ts <veri-dizini> <çıktı-dizini>
 *
 * Veritabanının tutarlı kopyası, veri dizinindeki dosyalar ve veritabanının andığı bütün gizli
 * değerler (macOS anahtar zincirinden okunup pod anahtarıyla mühürlenerek) çıktı dizinine yazılır.
 * Kaynakta hiçbir şey değişmez. Hiçbir değer ekrana yazılmaz; rapor yalnız ad ve sayı taşır.
 * Anahtar zinciri her değer için izin isteyebilir.
 */
import path from 'node:path';
import { keychainBackend, takeSecretKey } from '../apps/server/src/secrets/backend.ts';
import { exportForPod } from '../apps/server/src/secrets/export.ts';

const [dataDir, outDir] = process.argv.slice(2);
if (!dataDir || !outDir) {
  process.stderr.write(
    'Kullanım: STUDIO_SECRET_KEY=<anahtar> node scripts/pod-export.ts <veri-dizini> <çıktı-dizini>\n',
  );
  process.exit(2);
}
try {
  const report = await exportForPod({
    dataDir: path.resolve(dataDir),
    outDir: path.resolve(outDir),
    source: keychainBackend(),
    key: takeSecretKey(process.env),
  });
  const out = (line: string): boolean => process.stdout.write(`${line}\n`);
  out(`Veritabanı: şema ${report.database.schemaVersion}`);
  out(`Kopyalanan: ${report.copied.join(', ') || '(yok)'}`);
  out(`Taşınan gizli değer: ${report.secrets.carried.length}`);
  for (const name of report.secrets.carried) out(`  + ${name}`);
  if (report.secrets.missing.length > 0) {
    out(`Anahtar zincirinde BULUNAMAYAN: ${report.secrets.missing.length}`);
    for (const name of report.secrets.missing) out(`  ! ${name}`);
  }
  if (report.review.length > 0) {
    out("Pod'da gözden geçirilecek:");
    for (const line of report.review) out(`  - ${line}`);
  }
  out(`Çıktı: ${path.resolve(outDir)} (bu dizin pod'un /data diskine kopyalanır)`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : 'hata'}\n`);
  process.exit(1);
}
