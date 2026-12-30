/**
 * K-375: the logic of `scripts/vault-push.ts`: puts names and values into the vault of an
 * environment of a SHARED Studio, through the administrator key's door (`/api/admin/vault`).
 * Nothing here prints, logs or returns a value: every line names entries only. A run is a dry
 * run unless told to write, and an existing name is not replaced unless told to.
 */
import { EnvironmentSecretName, SetEnvironmentSecretRequest } from '@studio/contracts';

const DOOR = '/api/admin/vault';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Why this address cannot be used; null when it can. Plain http only to this machine. */
export function remoteProblem(url: URL): string | null {
  if (url.username !== '' || url.password !== '') return 'Adres kullanıcı adı / parola taşıyamaz';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return null;
  return 'Adres https olmalı (http yalnız bu makine için)';
}

/** `AD=değer` lines; `#` comments and empty lines are skipped. The value is everything after the first `=`. */
export function parseEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const at = line.indexOf('=');
    // A line's content is never quoted in the error: it may be a value.
    if (at <= 0) throw new Error(String(index + 1) + '. satır AD=değer biçiminde değil');
    const name = line.slice(0, at).trim();
    // Not quoted either: a wrapped value's start would be printed as a "name".
    if (!EnvironmentSecretName.safeParse(name).success)
      throw new Error(String(index + 1) + '. satırdaki ad geçerli değil');
    if (entries.has(name)) throw new Error('"' + name + '" adı iki kez geçiyor');
    entries.set(name, line.slice(at + 1).trim());
  });
  return entries;
}

/** One name a line; `#` comments and empty lines are skipped. */
export function parseNames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

export interface PushOptions {
  url: URL;
  key: string;
  /** The target environment's name (or id) on the shared Studio. */
  environment: string;
  entries: Map<string, string>;
  write: boolean;
  /** Replace names that are already there. */
  overwrite: boolean;
  /** Leave names that are already there as they are and write the rest. */
  onlyNew: boolean;
  fetch?: typeof fetch;
  out: (line: string) => void;
  /** Waits out the key's rate limit (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

/** The exit code: 0 done (or a clean dry run), 1 stopped. */
export async function pushVault(options: PushOptions): Promise<number> {
  const { out, entries } = options;
  const call = options.fetch ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const stopped = (line: string): number => {
    out('DURDU: ' + line);
    return 1;
  };
  const request = (method: string, path: string, body?: unknown): Promise<Response> =>
    call(new URL(path, options.url), {
      method,
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + options.key,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  /** The server's own words for a refusal: its error message never carries a value. */
  const refusal = async (response: Response): Promise<string> => {
    let said = '';
    try {
      const body = (await response.json()) as { error?: { message?: unknown } };
      if (typeof body.error?.message === 'string') said = ': ' + body.error.message;
    } catch {
      said = '';
    }
    return String(response.status) + said;
  };

  const problem = remoteProblem(options.url);
  if (problem !== null) return stopped(problem);
  if (entries.size === 0) return stopped('yazılacak giriş yok');
  for (const [name, value] of entries) {
    if (!EnvironmentSecretName.safeParse(name).success)
      return stopped(
        '"' + name + '" geçerli bir ad değil (harfle başlar; harf, rakam, alt çizgi; en çok 64)',
      );
    // The server's own rule, checked before anything is written.
    if (!SetEnvironmentSecretRequest.safeParse({ value }).success)
      return stopped('"' + name + '" değeri boş ya da çok uzun');
  }

  const listed = await request('GET', DOOR + '/environments');
  if (!listed.ok) return stopped('ortamlar okunamadı (' + (await refusal(listed)) + ')');
  const { items } = (await listed.json()) as {
    items: { id: string; name: string; kind: string }[];
  };
  const wanted = options.environment.toLocaleLowerCase('tr');
  const matches = items.filter(
    (item) => item.id === options.environment || item.name.toLocaleLowerCase('tr') === wanted,
  );
  if (matches.length !== 1) {
    out('Ortamlar: ' + items.map((item) => item.name + ' (' + item.kind + ')').join(', '));
    return stopped(
      '"' + options.environment + '" adlı ortam ' + (matches.length === 0 ? 'yok' : 'birden çok'),
    );
  }
  const target = matches[0]!;
  if (target.kind === 'production')
    return stopped('"' + target.name + '" üretim ortamı; kasasına bu yoldan yazılmaz');

  const known = await request('GET', DOOR + '/environments/' + target.id + '/names');
  if (!known.ok) return stopped('kasa adları okunamadı (' + (await refusal(known)) + ')');
  const existing = new Set(((await known.json()) as { names: string[] }).names);
  const fresh = [...entries.keys()].filter((name) => !existing.has(name));
  const present = [...entries.keys()].filter((name) => existing.has(name));

  out(
    'Ortam: ' +
      target.name +
      ' (' +
      target.kind +
      ') · kasada ' +
      String(existing.size) +
      ' ad var',
  );
  out('Yeni (' + String(fresh.length) + '): ' + (fresh.join(', ') || '-'));
  out('Kasada var (' + String(present.length) + '): ' + (present.join(', ') || '-'));
  if (!options.write) {
    out('KURU KOŞU: hiçbir şey yazılmadı. Yazmak için --yaz ekle.');
    if (present.length > 0)
      out('Var olan adlar için: --ez (üzerine yazar) ya da --yalniz-yeni (dokunmaz).');
    return 0;
  }
  if (present.length > 0 && !options.overwrite && !options.onlyNew)
    return stopped(
      'yukarıdaki adlar kasada var. --ez (üzerine yaz) ya da --yalniz-yeni (dokunma) seç. Hiçbir şey yazılmadı.',
    );
  const todo = options.overwrite ? [...entries.keys()] : fresh;
  let created = 0;
  let updated = 0;
  for (const name of todo) {
    const path = DOOR + '/environments/' + target.id + '/secrets/' + encodeURIComponent(name);
    let answer = await request('PUT', path, { value: entries.get(name) });
    if (answer.status === 429) {
      out('Hız sınırı: 61 sn bekleniyor…');
      await sleep(61_000);
      answer = await request('PUT', path, { value: entries.get(name) });
    }
    if (!answer.ok) {
      out('O ana dek: ' + String(created) + ' yeni, ' + String(updated) + ' güncellendi.');
      return stopped('"' + name + '" yazılamadı (' + (await refusal(answer)) + ')');
    }
    if (((await answer.json()) as { result?: string }).result === 'updated') updated += 1;
    else created += 1;
  }
  out(
    'YAZILDI: ' +
      String(created) +
      ' yeni, ' +
      String(updated) +
      ' güncellendi, ' +
      String(entries.size - todo.length) +
      ' dokunulmadı.',
  );
  return 0;
}
