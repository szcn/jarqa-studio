/**
 * Kapsamlı, süreli bağlantılar. Rapor ve medya adresleri ana MCP belirtecini taşımaz; her adres
 * yalnız tek bir koşuyu (r), konuşmayı (c), Jira işini (j), kanıt dosyasını (m), koşunun canlı
 * izleme sayfasını (w), son karesini (f) ya da tek dosyalık raporunu (d) açar.
 * İmza: HMAC-SHA256(türetilmiş anahtar, kapsam + kimlik + bitiş saniyesi).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type LinkScope = 'r' | 'c' | 'j' | 'm' | 'w' | 'f' | 'd';

export interface Signer {
  sign(scope: LinkScope, id: string, exp: number): string;
  verify(scope: LinkScope, id: string, exp: unknown, sig: unknown, nowSec?: number): boolean;
}

const SIG_LEN = 43; // base64url, 256 bit

export function makeSigner(secret: string): Signer {
  const key = createHmac('sha256', secret).update('jarqa-studio-mcp/link/v1').digest();
  const sign = (scope: LinkScope, id: string, exp: number): string =>
    createHmac('sha256', key).update(`${scope}\n${id}\n${exp}`).digest('base64url');
  return {
    sign,
    verify(scope, id, exp, sig, nowSec = Math.floor(Date.now() / 1000)) {
      if (typeof exp !== 'string' || !/^\d{9,11}$/.test(exp)) return false;
      if (typeof sig !== 'string' || sig.length !== SIG_LEN) return false;
      const e = Number(exp);
      if (e < nowSec) return false;
      const want = Buffer.from(sign(scope, id, e));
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
): LinkMaker {
  const link = (scope: LinkScope, id: string, ttlSec: number): string => {
    // Medya adresi saat başına yuvarlanır: aynı kanıt aynı adresi alır, tarayıcı önbelleği çalışır.
    const raw = nowSec() + ttlSec;
    const exp = scope === 'm' ? Math.ceil(raw / 3600) * 3600 : raw;
    return `${base}/${scope}/${encodeURIComponent(id)}?e=${exp}&k=${signer.sign(scope, id, exp)}`;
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
