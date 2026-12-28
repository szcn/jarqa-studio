/**
 * Kişisel MCP anahtarları (K-358): her kişi kendi Bearer anahtarıyla bağlanır; anahtar bir Studio
 * kullanıcısına eşlenir. Dosyada anahtarın kendisi DURMAZ, yalnız SHA-256 özeti durur:
 *
 *   [{ "user": "ad.soyad@ornek.com", "sha256": "<64 onaltılık hane>" }]
 *
 * Dosya her istekte değişim zamanına bakılarak yeniden okunur: anahtar eklemek ya da kaldırmak
 * sunucuyu yeniden başlatmayı gerektirmez.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

export interface PersonalKey {
  /** Studio'nun kişiyi tanıdığı ad (şirket girişindeki kimlik; boşluksuz). */
  user: string;
  /** Anahtarın SHA-256 özeti, onaltılık. */
  sha256: string;
  /**
   * K-360: `admin` (varsayılan; kurulum sahibinin elle ürettiği anahtar, tam yetki) ya da `user`
   * (davet koduyla kayıt olan kişi: test koşturur, yalnız kendi koşularını görür).
   */
  role: KeyRole;
}

export type KeyRole = 'admin' | 'user';

export const KEY_PREFIX = 'jsk_';
/** Boşluksuz, en çok 254 karakter (son sözü Studio söyler). */
const USER_RE = /^\S{1,254}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

export const keyDigest = (key: string): string => createHash('sha256').update(key).digest('hex');

/** Yeni anahtar: bir kez gösterilir, hiçbir yere yazılmaz. */
export const newKey = (): string => KEY_PREFIX + randomBytes(32).toString('base64url');

/** Dosya içeriğini doğrular; bozuk girdi sessizce atlanmaz, hata verir. */
export function parseKeys(raw: string): PersonalKey[] {
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error('anahtar dosyası bir dizi olmalı');
  const seen = new Set<string>();
  return data.map((entry, i) => {
    const e = entry as { user?: unknown; sha256?: unknown; role?: unknown };
    const user = typeof e?.user === 'string' ? e.user.trim().toLowerCase() : '';
    const sha256 = typeof e?.sha256 === 'string' ? e.sha256.trim().toLowerCase() : '';
    if (!USER_RE.test(user)) throw new Error(`${i + 1}. girdi: user geçersiz`);
    if (!DIGEST_RE.test(sha256))
      throw new Error(`${i + 1}. girdi: sha256 64 onaltılık hane olmalı`);
    if (seen.has(sha256)) throw new Error(`${i + 1}. girdi: aynı anahtar iki kez`);
    seen.add(sha256);
    if (e.role !== undefined && e.role !== 'admin' && e.role !== 'user')
      throw new Error(`${i + 1}. girdi: role admin ya da user olmalı`);
    return { user, sha256, role: e.role === 'user' ? 'user' : 'admin' };
  });
}

/** Anahtarın kaydı; eşleşme yoksa null. Bütün girdiler sabit zamanda karşılaştırılır. */
export function findKey(keys: readonly PersonalKey[], candidate: string): PersonalKey | null {
  const got = Buffer.from(keyDigest(candidate), 'hex');
  let found: PersonalKey | null = null;
  for (const key of keys) if (timingSafeEqual(got, Buffer.from(key.sha256, 'hex'))) found = key;
  return found;
}

/** Anahtarın sahibi; eşleşme yoksa null. */
export const userOfKey = (keys: readonly PersonalKey[], candidate: string): string | null =>
  findKey(keys, candidate)?.user ?? null;

/**
 * K-360: kayıt. Kişinin anahtarı yoksa `user` rolüyle yeni anahtar üretir, dosyaya ÖZETİNİ ekler
 * ve anahtarı döndürür (bir kez gösterilmek üzere). Kişinin zaten anahtarı varsa null: sayfa
 * başkasının kimliğine anahtar vermez; yenileme yalnız kurulum sahibinin komutuyla.
 * Dosya bozuksa hata verir (üzerine yazılmaz).
 */
export function registerKey(file: string, rawUser: string): string | null {
  const user = rawUser.trim().toLowerCase();
  let keys: PersonalKey[] = [];
  try {
    keys = parseKeys(readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (keys.some((key) => key.user === user)) return null;
  const key = newKey();
  const next = [...keys, { user, sha256: keyDigest(key), role: 'user' as const }];
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return key;
}

/**
 * K-360: davet kodu. Dosyada kodun kendisi değil SHA-256 özeti durur (tek satır, 64 onaltılık
 * hane); dosya değişince yeniden okunur, yani kod yenilenince eskisi hemen geçersiz olur. Dosya
 * yoksa ya da bozuksa kayıt kapalıdır (null).
 */
export function inviteFromFile(file: string): () => string | null {
  let stamp = -1;
  let digest: string | null = null;
  return () => {
    let mtime: number;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      stamp = -1;
      return (digest = null);
    }
    if (mtime === stamp) return digest;
    stamp = mtime;
    try {
      const text = readFileSync(file, 'utf8').trim().toLowerCase();
      digest = DIGEST_RE.test(text) ? text : null;
    } catch {
      digest = null;
    }
    return digest;
  };
}

/** Kod doğru mu (sabit zamanda). */
export function inviteOk(digest: string | null, candidate: string): boolean {
  if (digest === null) return false;
  return timingSafeEqual(Buffer.from(keyDigest(candidate), 'hex'), Buffer.from(digest, 'hex'));
}

/**
 * Dosyadan okuyan kaynak. Dosya yoksa liste boştur; bozuksa son geçerli liste kalır ve
 * `onError` haber verir (anahtar ya da özet günlüğe yazılmaz).
 */
export function keysFromFile(
  file: string,
  onError: (message: string) => void = () => {},
): () => PersonalKey[] {
  let stamp = -1;
  let keys: PersonalKey[] = [];
  return () => {
    let mtime: number;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      stamp = -1;
      keys = [];
      return keys;
    }
    if (mtime === stamp) return keys;
    stamp = mtime;
    try {
      keys = parseKeys(readFileSync(file, 'utf8'));
    } catch (err) {
      onError(`Kişisel anahtar dosyası okunamadı (${file}): ${(err as Error).message}`);
    }
    return keys;
  };
}
