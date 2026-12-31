/**
 * K-398: ortak (kümedeki) Studio'dan bir test koşusunu bu makineye indirir: raporun ekrandaki
 * hâli (tek HTML dosyası), kayıtlar, ajan adımları, koşu olayları ve ekran görüntüleri. Web
 * girişi gerekmez; `runs:read` kapsamlı yönetici anahtarıyla, `/api/admin/read` üzerinden yalnız
 * OKUR. Anahtar hiçbir satıra ve dosyaya yazılmaz.
 *
 *   node scripts/run-pull.ts --url https://studio.example --liste [--adet 20]
 *   node scripts/run-pull.ts --url https://studio.example --kosu <koşu kimliği ya da rapor adresi> \
 *       --klasor <dizin> [--kanitsiz]
 *
 * `--vekil 127.0.0.1:1080`: Studio'ya bu makinedeki SOCKS5 tünelinden ulaşılıyorsa.
 *
 * Anahtar: `STUDIO_ADMIN_KEY` ortam değişkeni; yoksa sorulur (yazarken görünmez). Komut satırı
 * argümanı olarak kabul edilmez. Ayarlar → Yönetici anahtarları bölümünde "Test koşularını
 * okuma" seçilerek bir yönetici üretir.
 */
import { EnvironmentProxy } from '../packages/contracts/src/index.ts';
import { createSocksFetch } from '../apps/server/src/execution/socks.ts';
import { listRuns, pullRun, runIdIn, RunPullError } from '../apps/server/src/reports/run-pull.ts';
import { remoteProblem } from '../apps/server/src/secrets/vault-push.ts';
import { askHidden } from './ask-hidden.ts';

const USAGE =
  'Kullanım: node scripts/run-pull.ts --url <https://studio> ' +
  '(--liste [--adet <n>] | --kosu <kimlik ya da adres> --klasor <dizin> [--kanitsiz]) ' +
  '[--vekil 127.0.0.1:<port>]\n';
const stop = (message: string, code = 2): never => {
  process.stderr.write(message + '\n');
  process.exit(code);
};

const VALUED = new Set(['--url', '--adet', '--kosu', '--klasor', '--vekil']);
const FLAGS = new Set(['--liste', '--kanitsiz']);
const given = new Map<string, string>();
const flags = new Set<string>();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]!;
  if (VALUED.has(arg) && args[i + 1] !== undefined) given.set(arg, args[(i += 1)]!);
  else if (FLAGS.has(arg)) flags.add(arg);
  else
    stop(USAGE + '(Anahtar argüman olarak verilmez: STUDIO_ADMIN_KEY ortam değişkeni ya da soru.)');
}
const run = given.get('--kosu');
const folder = given.get('--klasor');
const count = Number(given.get('--adet') ?? '20');
if (
  !given.has('--url') ||
  flags.has('--liste') === (run !== undefined) ||
  (run !== undefined && folder === undefined) ||
  !Number.isInteger(count) ||
  count < 1 ||
  count > 100
)
  stop(USAGE);

let url: URL;
try {
  url = new URL(given.get('--url')!);
} catch {
  url = stop('--url geçerli bir adres değil');
}
const problem = remoteProblem(url);
if (problem !== null) stop(problem);
const runId = run === undefined ? null : runIdIn(run);
if (run !== undefined && runId === null) stop('--kosu bir koşu kimliği ya da rapor adresi olmalı');

const [host, port] = (given.get('--vekil') ?? '').split(':');
const proxy = given.has('--vekil')
  ? EnvironmentProxy.safeParse({ kind: 'socks5', host, port: Number(port) })
  : null;
if (proxy !== null && !proxy.success) stop('--vekil yalnız bu makinede olabilir: 127.0.0.1:<port>');

let key = (process.env.STUDIO_ADMIN_KEY ?? '').trim();
delete process.env.STUDIO_ADMIN_KEY;
if (key === '') key = await askHidden('Yönetici anahtarı: ');
if (!key.startsWith('jsa_')) stop('Yönetici anahtarı yok ya da biçimi yanlış (jsa_ ile başlar)');

const options = {
  url,
  key,
  out: (line: string) => process.stdout.write(line + '\n'),
  ...(proxy?.success ? { fetcher: createSocksFetch(proxy.data) } : {}),
};
try {
  if (runId === null) await listRuns(options, count);
  else await pullRun(options, { runId, folder: folder!, evidence: !flags.has('--kanitsiz') });
} catch (error) {
  if (!(error instanceof RunPullError)) throw error;
  stop(error.message, 1);
}
