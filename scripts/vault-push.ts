/**
 * K-375: ortak (kümedeki) Studio'nun bir ortam kasasına DIŞARIDAN ad ve değer yazar; yönetici
 * anahtarıyla, `/api/admin/vault` üzerinden. Hiçbir değer ekrana, günlüğe ya da hata iletisine
 * yazılmaz. Varsayılan KURU KOŞUDUR: yalnız adları ve "yeni / kasada var" farkını gösterir.
 *
 * Kaynak A, dosya (`AD=değer` satırları; izni 0600 olmalı):
 *   node scripts/vault-push.ts --url https://studio.example --ortam <ortam adı> --dosya <dosya>
 *
 * Kaynak B, bu makinedeki Studio'nun kasası (düz dosyaya hiç değer yazılmaz):
 *   node scripts/vault-push.ts --url https://studio.example --ortam <ortam adı> \
 *       --yerel-ortam <yerel ortam adı> --adlar <ad listesi dosyası> [--yerel-url http://127.0.0.1:8901]
 *
 * Yazmak için `--yaz`. Kasada zaten olan adlar için `--ez` (üzerine yazar) ya da
 * `--yalniz-yeni` (dokunmaz); ikisi de yoksa yazma durur.
 *
 * Anahtar: `STUDIO_ADMIN_KEY` ortam değişkeni; yoksa sorulur (yazarken görünmez). Komut satırı
 * argümanı olarak kabul edilmez (kabuk geçmişine düşmesin). Anahtarı Ayarlar → Yönetici
 * anahtarları bölümünden bir yönetici üretir.
 */
import { readFileSync, statSync } from 'node:fs';
import { EnvironmentSecrets } from '../apps/server/src/execution/environment-secrets.ts';
import { KeychainJiraSecrets } from '../apps/server/src/jira/credentials.ts';
import { keychainBackend } from '../apps/server/src/secrets/backend.ts';
import {
  parseEntries,
  parseNames,
  pushVault,
  remoteProblem,
} from '../apps/server/src/secrets/vault-push.ts';

const USAGE =
  'Kullanım: node scripts/vault-push.ts --url <https://studio> --ortam <ad> ' +
  '(--dosya <AD=değer dosyası> | --yerel-ortam <ad> --adlar <dosya> [--yerel-url <adres>]) ' +
  '[--yaz] [--ez | --yalniz-yeni]\n';
const stop = (message: string, code = 2): never => {
  process.stderr.write(message + '\n');
  process.exit(code);
};

const VALUED = new Set(['--url', '--ortam', '--dosya', '--yerel-ortam', '--adlar', '--yerel-url']);
const FLAGS = new Set(['--yaz', '--ez', '--yalniz-yeni']);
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
const urlText = given.get('--url');
const environment = given.get('--ortam');
const file = given.get('--dosya');
const localEnvironment = given.get('--yerel-ortam');
const namesFile = given.get('--adlar');
if (
  !urlText ||
  !environment ||
  (file === undefined) === (localEnvironment === undefined) ||
  (localEnvironment !== undefined) !== (namesFile !== undefined) ||
  (flags.has('--ez') && flags.has('--yalniz-yeni'))
)
  stop(USAGE);

let url: URL;
try {
  url = new URL(urlText!);
} catch {
  url = stop('--url geçerli bir adres değil');
}
const problem = remoteProblem(url);
if (problem !== null) stop(problem);

/** Source A: a file only its owner reads. */
function fromFile(path: string): Map<string, string> {
  try {
    if ((statSync(path).mode & 0o077) !== 0)
      stop('Dosyayı başkaları da okuyabiliyor; önce: chmod 600 ' + path);
    return parseEntries(readFileSync(path, 'utf8'));
  } catch (error) {
    return stop('Dosya okunamadı: ' + (error instanceof Error ? error.message : 'bilinmeyen hata'));
  }
}

/** Source B: the named entries of an environment of the Studio on this machine (its keychain). */
async function fromLocal(name: string, listPath: string): Promise<Map<string, string>> {
  const local = new URL(given.get('--yerel-url') ?? 'http://127.0.0.1:8901');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(local.hostname))
    stop('--yerel-url yalnız bu makinedeki Studio olabilir');
  const wanted = parseNames(readFileSync(listPath, 'utf8'));
  if (wanted.length === 0) stop('Ad listesi boş');
  const listed = await fetch(new URL('/api/environments', local));
  if (!listed.ok) stop('Yerel Studio yanıt vermedi (' + String(listed.status) + ')', 1);
  const { items } = (await listed.json()) as { items: { id: string; name: string }[] };
  const found = items.filter(
    (item) =>
      item.id === name || item.name.toLocaleLowerCase('tr') === name.toLocaleLowerCase('tr'),
  );
  if (found.length !== 1) stop('Yerel Studio içinde "' + name + '" adlı tek bir ortam yok', 1);
  const backend = keychainBackend();
  if (!backend.available) stop('Bu makinede anahtar zinciri yok', 1);
  const vault = new EnvironmentSecrets(
    new KeychainJiraSecrets((account) => backend.entry(account)),
  );
  const values = await vault.values(found[0]!.id);
  const missing = wanted.filter((entry) => !values.has(entry));
  if (missing.length > 0) stop('Yerel kasada yok: ' + missing.join(', '), 1);
  return new Map(wanted.map((entry) => [entry, values.get(entry)!]));
}

/** The key, typed without echo. */
function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const input = process.stdin;
    if (!input.isTTY) return resolve('');
    process.stderr.write(question);
    input.setRawMode(true);
    input.resume();
    let typed = '';
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n' || char === '\x04') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stderr.write('\n');
          return resolve(typed.trim());
        }
        if (char === '\x03') process.exit(130);
        if (char === '\x7f') typed = typed.slice(0, -1);
        else typed += char;
      }
    };
    input.on('data', onData);
  });
}

const entries =
  file !== undefined ? fromFile(file) : await fromLocal(localEnvironment!, namesFile!);
let key = (process.env.STUDIO_ADMIN_KEY ?? '').trim();
delete process.env.STUDIO_ADMIN_KEY;
if (key === '') key = await ask('Yönetici anahtarı: ');
if (!key.startsWith('jsa_')) stop('Yönetici anahtarı yok ya da biçimi yanlış (jsa_ ile başlar)');

process.exit(
  await pushVault({
    url,
    key,
    environment: environment!,
    entries,
    write: flags.has('--yaz'),
    overwrite: flags.has('--ez'),
    onlyNew: flags.has('--yalniz-yeni'),
    out: (line) => process.stdout.write(line + '\n'),
  }),
);
