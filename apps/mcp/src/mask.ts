/** Metin yardımcıları: sır maskesi, HTML kaçışı, kısaltma. */

export const MASK = '•••';

export function makeMasker(secrets: string[]): (s: string) => string {
  const literals = secrets.filter((s) => s && s.length >= 4);
  return (input: string) => {
    let s = input;
    for (const lit of literals) s = s.split(lit).join(MASK);
    return (
      s
        // Önce şema + değer: "Authorization: Bearer <değer>" satırında anahtar=değer kuralı yalnız
        // "Bearer" sözcüğünü değer sanıp asıl belirteci açıkta bırakıyordu.
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`)
        // JWT
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, MASK)
        // anahtar: değer / anahtar=değer (parola, şifre, token, secret, api key, cookie …)
        .replace(
          /((?:pass(?:word|wd)?|parola|[şs]ifre|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|authorization|cookie|session[_-]?id|otp)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&)}\]]+)/gi,
          `$1${MASK}`,
        )
        // URL içi kimlik bilgisi (kullanıcı:parola@)
        .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${MASK}@`)
    );
  };
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}
