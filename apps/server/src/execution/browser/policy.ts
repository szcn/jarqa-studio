/** Ortam politikasının tarayıcıya uygulanışı: hangi istek, hangi gezinme serbest. */
import type { OriginPolicy } from '../ports.ts';
import { BrowserEngineError } from './errors.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Başka kökenden yüklenmesi serbest olan (ama kayda geçen) durağan alt kaynaklar; Studio'nun
 * adresleri, bu makinenin ortam dışı portları ve iç adresler hariç (`allowsStatic`, G-04).
 */
const STATIC_TYPES = new Set(['image', 'font', 'stylesheet', 'script', 'media', 'texttrack']);

export function isWriteMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

/** `guard`: yönlendirme bekçisi kurulamadı; istek denetlenemeyeceği için gönderilmedi. */
export type BlockReason = 'scheme' | 'origin' | 'write' | 'guard';

function allows(policy: OriginPolicy, url: string): boolean {
  try {
    return policy.allows(url);
  } catch {
    return false;
  }
}

function allowsStatic(policy: OriginPolicy, url: string): boolean {
  try {
    return policy.allowsStatic(url);
  } catch {
    return false;
  }
}

/** İstek engellenecekse nedenini, serbestse null döner. */
export function classifyRequest(
  policy: OriginPolicy,
  request: { url: string; method: string; resourceType: string },
): BlockReason | null {
  const isHttp = /^https?:/i.test(request.url);
  if (!isHttp) {
    // `data:` ve `blob:` alt kaynakları sayfanın kendi içeriğidir; belge olarak açılamazlar.
    return request.resourceType === 'document' ? 'scheme' : null;
  }
  const permitted = STATIC_TYPES.has(request.resourceType)
    ? allowsStatic(policy, request.url)
    : allows(policy, request.url);
  if (!permitted) return 'origin';
  if (
    !policy.allowWrites &&
    isWriteMethod(request.method) &&
    // K-321: a login form or token request to the environment's identity provider.
    policy.allowsAuthWrite?.(request.url) !== true
  )
    return 'write';
  return null;
}

/** Ana çerçevenin bulunabileceği adres mi (gezinme sonrası denetim; yönlendirmeler için). */
export function documentUrlAllowed(policy: OriginPolicy, url: string): boolean {
  if (url === 'about:blank' || url === '' || url.startsWith('chrome-error://')) return true;
  if (/^https?:/i.test(url)) return allows(policy, url);
  if (url.startsWith('blob:')) return allows(policy, url.slice('blob:'.length));
  return false;
}

export function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? parsed.protocol : parsed.origin;
  } catch {
    return url.slice(0, 80);
  }
}

/**
 * `open`/`goto` hedefini gezinmeden önce denetler; mutlak adresi döner.
 * `mask`: hata iletisine sır sızmaması için.
 */
export function checkNavigable(
  raw: string,
  policy: OriginPolicy,
  mask: (text: string) => string,
): string {
  const trimmed = raw.trim();
  if (trimmed === 'about:blank') return trimmed;
  let url: URL;
  try {
    url = new URL(trimmed, policy.baseUrl);
  } catch {
    throw new BrowserEngineError('invalid', `Geçersiz adres: ${mask(trimmed.slice(0, 200))}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserEngineError(
      'policy',
      `Adres açılamaz: "${url.protocol}" şeması yasak. Yalnız ortamın http(s) adresleri açılabilir.`,
    );
  }
  if (!allows(policy, url.href)) {
    throw new BrowserEngineError(
      'policy',
      `Adres ortam politikasında izinli değil: ${mask(url.origin)}. Koşu yalnız kayıtlı ortamın kökenlerine gidebilir.`,
    );
  }
  return url.href;
}

export function blockMessage(reason: BlockReason, url: string): string {
  const origin = originOf(url);
  if (reason === 'write') {
    return `Gezinme engellendi: ortam salt okunur, veri değiştiren istek (form gönderimi) gönderilemez (${origin}).`;
  }
  if (reason === 'guard') {
    return `Gezinme engellendi: yönlendirme denetimi kurulamadı, istek denetlenemeden gönderilmez (${origin}). Yeniden dene.`;
  }
  if (reason === 'scheme') return `Gezinme engellendi: "${origin}" şeması yasak.`;
  return `Gezinme engellendi: ${origin} ortam politikasında izinli değil.`;
}
