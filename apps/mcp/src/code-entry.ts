/**
 * "Kod gir" sayfası: koşan test tek kullanımlık bir kod (ya da başka bir gizli girdi) istediğinde
 * kullanıcı onu bu sayfaya yazar; değer buradan doğrudan Studio'ya gider. İstemcideki modelin
 * sohbetine, araç çağrısına ve bu sunucunun günlüğüne girmez.
 *
 * Bağlantı yetkinin kendisidir: tahmin edilemez, tek soruya bağlı, süreli, tek kullanımlık.
 * Bilet yalnız bellekte durur; sunucu yeniden başlarsa bağlantılar geçersiz olur.
 */
import { randomBytes } from 'node:crypto';

export interface CodeTicket {
  token: string;
  questionId: string;
  /** Sorunun içindeki tek girdinin kimliği (`questions[i].id`). */
  itemId: string;
  conversationId: string;
  /** Sayfada gösterilen soru metni. */
  label: string;
  expiresAt: number;
  /** İletilemeyen gönderim sayısı. */
  attempts: number;
  used: boolean;
}

export const CODE_MAX_ATTEMPTS = 5;
/** Bir değerin en uzun hâli (tek kullanımlık kodlar kısadır; parola da sığar). */
export const CODE_MAX_LENGTH = 200;

export class CodeTickets {
  readonly #byToken = new Map<string, CodeTicket>();
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  #alive(ticket: CodeTicket): boolean {
    return !ticket.used && ticket.attempts < CODE_MAX_ATTEMPTS && ticket.expiresAt > this.#now();
  }

  #sweep(): void {
    for (const [token, ticket] of this.#byToken)
      if (!this.#alive(ticket)) this.#byToken.delete(token);
  }

  /** Aynı girdi için geçerli bir bilet varsa onu verir (durum her sorulduğunda yenisi üretilmez). */
  issue(input: Pick<CodeTicket, 'questionId' | 'itemId' | 'conversationId' | 'label'>): CodeTicket {
    this.#sweep();
    for (const ticket of this.#byToken.values())
      if (ticket.questionId === input.questionId && ticket.itemId === input.itemId) return ticket;
    const ticket: CodeTicket = {
      ...input,
      token: randomBytes(24).toString('base64url'),
      expiresAt: this.#now() + this.#ttlMs,
      attempts: 0,
      used: false,
    };
    this.#byToken.set(ticket.token, ticket);
    return ticket;
  }

  /** Geçerli bilet; yoksa, süresi dolduysa, kullanıldıysa ya da deneme hakkı bittiyse null. */
  get(token: string): CodeTicket | null {
    const ticket = this.#byToken.get(token);
    if (!ticket) return null;
    if (!this.#alive(ticket)) {
      this.#byToken.delete(token);
      return null;
    }
    return ticket;
  }

  /** Bilet bir daha kullanılamaz (değer iletildi ya da soru kapandı). */
  consume(ticket: CodeTicket): void {
    ticket.used = true;
    this.#byToken.delete(ticket.token);
  }

  failed(ticket: CodeTicket): void {
    ticket.attempts += 1;
    if (!this.#alive(ticket)) this.#byToken.delete(ticket.token);
  }
}

const esc = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export const CODE_PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#16181d;--mut:#5b6472;--card:#fff;--line:#d9dde3;--acc:#0b5fff;--err:#b42318;--ok:#1a7f37}
@media (prefers-color-scheme:dark){:root{--bg:#111318;--fg:#eceef2;--mut:#9aa3b2;--card:#1a1d24;--line:#2c313b;--acc:#6ea0ff;--err:#ff8a80;--ok:#5bd17a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:28rem;margin:10vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:1.25rem;margin:0 0 8px}p{margin:0 0 16px;color:var(--mut)}.q{color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere}
label{display:block;font-weight:600;margin-bottom:6px}
input{width:100%;font:inherit;font-size:1.25rem;letter-spacing:.08em;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
button{margin-top:16px;width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer}
.err{color:var(--err)}.ok{color:var(--ok)}small{display:block;margin-top:16px;color:var(--mut)}
`;

export function shell(title: string, body: string): string {
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><div class="card">${body}</div></main></body></html>`;
}

/** Giriş formu. Değer sayfaya hiçbir zaman geri yazılmaz. */
export function codeFormPage(ticket: CodeTicket, error?: string): string {
  return shell(
    'Kod gir',
    `<h1>Test sizden bir kod bekliyor</h1>
<p class="q">${esc(ticket.label)}</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post" autocomplete="off">
<label for="kod">Kod</label>
<input id="kod" name="kod" type="text" inputmode="text" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="${CODE_MAX_LENGTH}" required autofocus>
<button type="submit">Gönder</button>
</form>
<small>Kod doğrudan test aracına gider; sohbete ve rapora yazılmaz. Bu bağlantı tek kullanımlıktır.</small>`,
  );
}

export function codeMessagePage(kind: 'ok' | 'err', title: string, text: string): string {
  return shell(title, `<h1 class="${kind}">${esc(title)}</h1><p>${esc(text)}</p>`);
}
