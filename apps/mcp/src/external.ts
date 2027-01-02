/**
 * K-436: şirketin bir başka uygulaması (portal, asistan, arka plan işi) Studio'da test başlatır:
 * uygulamanın TEK anahtarı (`jsa_…`, kapsamı `tests:run` ya da geliştirme ajanınınki `fixes:write`;
 * Studio'da yönetici üretir) ve her istekte işin kimin adına yapıldığını söyleyen `X-Studio-Person`
 * başlığı. Anahtar kişiyi kanıtlamaz, uygulamayı kanıtlar: kişiyi o uygulama kendi girişinden bilir.
 *
 * Anahtar geçerli mi, kişi kim: bunları burası değil Studio bilir ve her istekte sorulur (sonuç
 * saklanmaz; iptal edilen anahtar hemen kapanır).
 */

export const EXTERNAL_KEY_PREFIX = 'jsa_';
export const PERSON_HEADER = 'x-studio-person';

export interface ExternalRefusal {
  status: 400 | 401 | 403 | 502;
  /** Karşı uygulamanın baktığı kod; metin insana. */
  code:
    | 'external_key_invalid'
    | 'person_missing'
    | 'person_unknown'
    | 'person_unusable'
    | 'studio_unreachable';
  message: string;
}

export type ExternalCaller = { user: string } | ExternalRefusal;

export const isRefusal = (caller: ExternalCaller): caller is ExternalRefusal => 'status' in caller;

const REFUSED: Record<ExternalRefusal['code'], ExternalRefusal> = {
  external_key_invalid: {
    status: 401,
    code: 'external_key_invalid',
    message:
      'Dış sistem anahtarı geçersiz, süresi dolmuş ya da iptal edilmiş. Studio yöneticisi Ayarlar → Yönetici anahtarları bölümünden yenisini üretir.',
  },
  person_missing: {
    status: 400,
    code: 'person_missing',
    message:
      "İşin kimin adına yapıldığı belli değil: istekte X-Studio-Person başlığı (kişinin Studio'ya girdiği e-posta) olmalı.",
  },
  person_unknown: {
    status: 403,
    code: 'person_unknown',
    message:
      "Bu kişi JARQA Studio'ya hiç girmemiş ya da 90 gündür kendisi girmemiş. Studio'yu açıp kendi hesabıyla giriş yapmalı.",
  },
  person_unusable: {
    status: 403,
    code: 'person_unusable',
    message:
      'Girişteki e-posta adresinde bu bağlantının taşıyamadığı bir harf (ör. ş, ğ, ı) olduğu için araçlar bu adresle çalışmaz; Studio yöneticisine bildirin.',
  },
  studio_unreachable: {
    status: 502,
    code: 'studio_unreachable',
    message: "Studio'ya ulaşılamadı; anahtar doğrulanamadı. Biraz sonra yeniden deneyin.",
  },
};

/** Bu değer bir dış uygulamanın anahtarı mı? */
export const isExternalKey = (bearer: string): boolean => bearer.startsWith(EXTERNAL_KEY_PREFIX);

/**
 * Kişi belli değilken de yanıtlanan istekler: araçların listesi herkese aynıdır, hiçbiri Studio'ya
 * gitmez. Böylece bir uygulama bağlantıyı kişi olmadan kurup araçları tanıyabilir.
 */
const WITHOUT_PERSON = new Set([
  'initialize',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'notifications/initialized',
  'notifications/cancelled',
]);
export const needsPerson = (method: unknown): boolean =>
  typeof method !== 'string' || !WITHOUT_PERSON.has(method);

/** Başlıkta taşınabilen bir kimlik: tek değer, boşluksuz, en çok 254 karakter. */
function personOf(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const person = header.trim().toLowerCase();
  return /^[\x21-\x7e]{1,254}$/.test(person) ? person : null;
}

/**
 * K-469: can this identity be written into the header that names the person to Studio? `fetch`
 * refuses a header value with a character above U+00FF (and control characters), and that refusal
 * used to surface in every tool as "Studio'ya ulaşılamadı". Studio accepts such an e-mail at its own
 * sign-in, so the door says why instead of letting each tool fail.
 */
const fitsHeader = (identity: string): boolean =>
  identity !== '' &&
  [...identity].every((c) => {
    const code = c.charCodeAt(0);
    return c.length === 1 && code >= 0x20 && code <= 0xff && code !== 0x7f;
  });

export function externalDoor(options: {
  studioBase: string;
  /** Studio'nun MCP sunucusunu tanıdığı başlık; boşsa bu kurulumda dış sistem yoktur. */
  serviceHeader: () => Record<string, string>;
  timeoutMs: number;
}): (bearer: string, personHeader: unknown) => Promise<ExternalCaller> {
  return async (bearer, personHeader) => {
    const service = options.serviceHeader();
    const invalid = REFUSED.external_key_invalid;
    if (Object.keys(service).length === 0) return invalid;
    if (!/^[\x21-\x7e]{1,200}$/.test(bearer)) return invalid;
    const person = personOf(personHeader);
    let res: Response;
    try {
      res = await fetch(`${options.studioBase}/api/external/person`, {
        headers: {
          accept: 'application/json',
          ...service,
          'x-studio-external-key': bearer,
          ...(person !== null ? { [PERSON_HEADER]: person } : {}),
        },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      return REFUSED.studio_unreachable;
    }
    const body = (await res.json().catch(() => null)) as {
      identity?: unknown;
      error?: { code?: unknown };
    } | null;
    if (res.ok && typeof body?.identity === 'string')
      return fitsHeader(body.identity) ? { user: body.identity } : REFUSED.person_unusable;
    if (res.status === 400) return REFUSED.person_missing;
    if (res.status === 403 && body?.error?.code === 'person_unknown') return REFUSED.person_unknown;
    // 404: eski ya da yerel Studio, yani dış uygulama tanımayan bir kurulum.
    if (res.status === 401 || res.status === 403 || res.status === 404) return invalid;
    return REFUSED.studio_unreachable;
  };
}
