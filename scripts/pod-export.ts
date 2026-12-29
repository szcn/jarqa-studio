/**
 * K-342 (FAZ 10): yerel Studio verisini pod için paketler (`docs/POD.md` §6).
 *
 *   STUDIO_SECRET_KEY=<pod anahtarı> node scripts/pod-export.ts <veri-dizini> <çıktı-dizini>
 *       [--with-claude-tokens] [--map <yerel kimlik>=<pod kimliği (e-posta)>]...
 *
 * K-370: `--with-claude-tokens` (açık seçimle) kişilerin Claude jetonlarını da taşır;
 * varsayılan taşımaz. `--map` kopyadaki kullanıcı kimliğini pod girişinin göndereceği e-postaya
 * çevirir (kaynak değişmez); kimliği e-posta olmayan kullanıcının jetonu yoksa sahipsiz kalır.
 *
 * Veritabanının tutarlı kopyası, veri dizinindeki dosyalar ve veritabanının andığı bütün gizli
 * değerler (macOS anahtar zincirinden okunup pod anahtarıyla mühürlenerek) çıktı dizinine yazılır.
 * Kaynakta hiçbir şey değişmez. Hiçbir değer ekrana yazılmaz; rapor yalnız ad ve sayı taşır.
 * Anahtar zinciri her değer için izin isteyebilir.
 */
import path from 'node:path';
import { keychainBackend, takeSecretKey } from '../apps/server/src/secrets/backend.ts';
import { exportForPod } from '../apps/server/src/secrets/export.ts';

const args = process.argv.slice(2);
const paths: string[] = [];
const identityMap: Record<string, string> = {};
let claudeTokens = false;
let bad = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]!;
  if (arg === '--with-claude-tokens') claudeTokens = true;
  else if (arg === '--map') {
    const pair = args[(i += 1)] ?? '';
    const at = pair.indexOf('=');
    if (at <= 0 || at === pair.length - 1) bad = true;
    else identityMap[pair.slice(0, at)] = pair.slice(at + 1);
  } else if (arg.startsWith('--')) bad = true;
  else paths.push(arg);
}
const [dataDir, outDir] = paths;
if (bad || !dataDir || !outDir || paths.length !== 2) {
  process.stderr.write(
    'Kullanım: STUDIO_SECRET_KEY=<anahtar> node scripts/pod-export.ts <veri-dizini> <çıktı-dizini> [--with-claude-tokens] [--map <yerel kimlik>=<e-posta>]...\n',
  );
  process.exit(2);
}
try {
  const report = await exportForPod({
    dataDir: path.resolve(dataDir),
    outDir: path.resolve(outDir),
    source: keychainBackend(),
    key: takeSecretKey(process.env),
    claudeTokens,
    identityMap,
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
  if (report.claude.asked) {
    out(`Taşınan Claude jetonu: ${report.claude.carried.length} / ${report.claude.accounts}`);
    for (const name of report.claude.carried) out(`  + ${name}`);
    if (report.claude.missing.length > 0) {
      out(`Claude jetonu anahtar zincirinde BULUNAMAYAN: ${report.claude.missing.length}`);
      for (const name of report.claude.missing) out(`  ! ${name}`);
    }
  } else if (report.claude.accounts > 0)
    out(
      `Claude jetonu taşınmadı: ${report.claude.accounts} hesap (taşımak için --with-claude-tokens; yoksa herkes pod'da kendi jetonunu girer)`,
    );
  if (report.mapped > 0) out(`Eşlenen kullanıcı kimliği: ${report.mapped}`);
  if (report.review.length > 0) {
    out("Pod'da gözden geçirilecek:");
    for (const line of report.review) out(`  - ${line}`);
  }
  out(`Çıktı: ${path.resolve(outDir)} (bu dizin pod'un /data diskine kopyalanır)`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : 'hata'}\n`);
  process.exit(1);
}
