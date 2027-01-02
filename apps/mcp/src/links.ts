/**
 * Kapsamlı, süreli bağlantılar. Rapor ve medya adresleri ana MCP belirtecini taşımaz; her adres
 * yalnız tek bir koşuyu (r), konuşmayı (c), Jira işini (j), kanıt dosyasını (m), koşunun canlı
 * izleme sayfasını (w), son karesini (f) ya da tek dosyalık raporunu (d) açar.
 * İmza: HMAC-SHA256(türetilmiş anahtar, kapsam + kimlik + bitiş saniyesi).
 *
 * K-454: `o=1` taşıyan adres salt okunurdur ve bu, imzanın parçasıdır (silinirse imza tutmaz).
 * Ondan açılan sayfa yalnız salt okunur adres üretir; canlı ekranı göstermez (`f` bu imzayla
 * açılmaz) ve sorusu yanıtlanamaz. Bağlantının kimlerin eline geçeceğini bilmediğimiz dış
 * uygulamaya yalnız bunlar verilir.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type LinkScope = 'r' | 'c' | 'j' | 'm' | 'w' | 'f' | 'd';

export interface Signer {
  sign(scope: LinkScope, id: string, exp: number, readOnly?: boolean): string;
  verify(
    scope: LinkScope,
    id: string,
    exp: unknown,
    sig: unknown,
    nowSec?: number,
    readOnly?: boolean,
  ): boolean;
}

/** Salt okunur adresin işareti (`o=1`). */
export const isReadOnlyLink = (query: { o?: unknown }): boolean => query.o === '1';

const SIG_LEN = 43; // base64url, 256 bit

export function makeSigner(secret: string): Signer {
  const key = createHmac('sha256', secret).update('jarqa-studio-mcp/link/v1').digest();
  const sign = (scope: LinkScope, id: string, exp: number, readOnly = false): string =>
    createHmac('sha256', key)
      .update(`${scope}\n${id}\n${exp}${readOnly ? '\no' : ''}`)
      .digest('base64url');
  return {
    sign,
    verify(scope, id, exp, sig, nowSec = Math.floor(Date.now() / 1000), readOnly = false) {
      if (typeof exp !== 'string' || !/^\d{9,11}$/.test(exp)) return false;
      if (typeof sig !== 'string' || sig.length !== SIG_LEN) return false;
      const e = Number(exp);
      if (e < nowSec) return false;
      const want = Buffer.from(sign(scope, id, e, readOnly));
      const got = Buffer.from(sig);
      return want.length === got.length && timingSafeEqual(want, got);
    },
  };
}

export interface LinkMaker {
  run(runId: string): string;
  conversation(conversationId: string): string;
  jira(jiraKey: string): string;
  media(evidenceId: string): string;
  /** Canlı izleme sayfası. */
  watch(runId: string): string;
  /** Koşunun son karesi (izleme sayfasının görsel kaynağı). */
  frame(runId: string): string;
  /** Studio'nun tek dosyalık raporu (indirilir). */
  download(runId: string): string;
}

/** Jira anahtarı adreste ve imzada hep büyük harftir. */
export const normJira = (key: string): string => key.trim().toUpperCase();

/**
 * `base` boşsa göreli adres üretir (sayfa içi bağlantılar: hangi alan adından açılırsa oradan çalışır).
 */
export function makeLinks(
  signer: Signer,
  base: string,
  ttl: { pageSec: number; mediaSec: number },
  nowSec: () => number = () => Math.floor(Date.now() / 1000),
  readOnly = false,
  /** Bitiş saniyesinin tavanı: sayfanın içindeki adres, sayfanın kendi adresinden uzun yaşamaz. */
  until = Infinity,
): LinkMaker {
  const link = (scope: LinkScope, id: string, ttlSec: number): string => {
    // Medya adresi saat başına yuvarlanır: aynı kanıt aynı adresi alır, tarayıcı önbelleği çalışır.
    const raw = nowSec() + ttlSec;
    const exp = Math.min(scope === 'm' ? Math.ceil(raw / 3600) * 3600 : raw, until);
    return `${base}/${scope}/${encodeURIComponent(id)}?e=${exp}&k=${signer.sign(scope, id, exp, readOnly)}${readOnly ? '&o=1' : ''}`;
  };
  return {
    run: (id) => link('r', id, ttl.pageSec),
    conversation: (id) => link('c', id, ttl.pageSec),
    jira: (key) => link('j', normJira(key), ttl.pageSec),
    media: (id) => link('m', id, ttl.mediaSec),
    watch: (id) => link('w', id, ttl.pageSec),
    frame: (id) => link('f', id, ttl.pageSec),
    download: (id) => link('d', id, ttl.pageSec),
  };
}
