/**
 * "Claude hesabını bağla" kartı (K-358, MCP Apps): kişisel anahtarla bağlanan kişi kendi
 * `claude setup-token` jetonunu sohbetin içindeki karta yapıştırır; kart onu `tools/call` ile
 * yalnız görünümlere açık `save_claude_account` aracına iletir. Jeton, istemcideki modelin yazdığı
 * bir araç çağrısından geçmez; modele yalnız durum gider ("bağlandı · … tarihine kadar").
 *
 * Kart açılmayan istemcide aynı iş süreli, kişiye bağlı bir bağlantı sayfasından yapılır.
 */
import { randomBytes } from 'node:crypto';
import { shell } from './code-entry.js';
import { CARD_STYLE, UI_PROTOCOL_VERSION } from './question-card.js';

export const ACCOUNT_CARD_URI = 'ui://jarqa-studio/claude-hesabi.html';
/** Jetonun en uzun hâli (Studio da aynı sınırı uygular). */
export const ACCOUNT_TOKEN_MAX = 2000;
/** Bitişe bu kadar gün kala uyarı başlar. */
export const ACCOUNT_WARN_DAYS = 30;

export interface AccountView {
  /** absent | connected | rejected | expired | unreadable */
  state: string;
  expiresAt: string | null;
  /** Bitişe kalan tam gün; bağlı değilse null. */
  daysLeft: number | null;
  /** Kullanıcıya ve modele gösterilen tek satır; jeton içermez. */
  statusText: string;
  /** Bitişe 30 gün ya da daha az kaldıysa uyarı; yoksa null. */
  warning: string | null;
}

const date = (iso: string): string => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
};

/** Studio'nun hesap durumunu (ClaudeAccountStatus) gösterilecek hâle çevirir. */
export function accountView(
  account: { state?: unknown; expiresAt?: unknown } | null | undefined,
  now: number = Date.now(),
): AccountView {
  const state = typeof account?.state === 'string' ? account.state : 'absent';
  const expiresAt = typeof account?.expiresAt === 'string' ? account.expiresAt : null;
  if (state !== 'connected' || expiresAt === null) {
    const text: Record<string, string> = {
      absent: 'bağlı değil',
      expired: 'jetonun süresi doldu; yenisi gerekli',
      rejected: 'Claude jetonu reddetti; yenisi gerekli',
      unreadable: 'kayıtlı jeton okunamıyor; yeniden girilmeli',
    };
    return {
      state,
      expiresAt,
      daysLeft: null,
      statusText: text[state] ?? 'bağlı değil',
      warning: null,
    };
  }
  const daysLeft = Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 86_400_000));
  const warning =
    daysLeft <= ACCOUNT_WARN_DAYS
      ? `Claude jetonunun süresi ${daysLeft} gün sonra doluyor (${date(expiresAt)}). \`claude setup-token\` ile yenisini alıp karttan değiştirin.`
      : null;
  return {
    state,
    expiresAt,
    daysLeft,
    statusText: `bağlandı · ${date(expiresAt)} tarihine kadar`,
    warning,
  };
}

/** Karşı uygulamanın gördüğü (K-454): bağlı mı, değilse neden. Bitiş tarihi kişinin kendisinindir. */
export const outsideView = ({
  state,
  statusText,
}: AccountView): Pick<AccountView, 'state' | 'statusText'> => ({
  state,
  statusText: state === 'connected' ? 'bağlı' : statusText,
});

/** Studio'nun jeton reddi (details[0].message) → kullanıcıya gösterilen cümle. */
export const REFUSAL_TEXT: Record<string, string> = {
  api_key:
    'Bu bir API anahtarı (sk-ant-api…). Burada yalnız `claude setup-token` jetonu kabul edilir.',
  malformed: 'Bu bir `claude setup-token` jetonu biçiminde değil. Çıktının tamamını yapıştırın.',
  rejected: 'Claude bu jetonu kabul etmedi. `claude setup-token` ile yeni bir jeton alın.',
  expired: 'Verilen bitiş tarihi geçmişte.',
};

// ---------------------------------------------------------------------------
// Kart
// ---------------------------------------------------------------------------

const STYLE = `${CARD_STYLE}
#state{margin:0 0 12px;font-size:16px}
ol{margin:0 0 12px;padding-left:1.2em;color:var(--mut);font-size:14px}
code{font-family:var(--font-mono,ui-monospace,Menlo,monospace);font-size:13px}
input{letter-spacing:0;font-size:14px}
#acts{display:flex;gap:8px;flex-wrap:wrap}
`;

const SCRIPT = `
(() => {
  const $ = (id) => document.getElementById(id);
  const pending = new Map(); let nextId = 1; let busy = false;
  const post = (msg) => window.parent.postMessage(msg, '*');
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++; pending.set(id, { resolve, reject });
    post({ jsonrpc: '2.0', id, method, params });
  });
  const notify = (method, params) => post({ jsonrpc: '2.0', method, params: params || {} });

  function theme(ctx) {
    if (!ctx) return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') document.documentElement.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars) for (const k of Object.keys(vars)) if (/^--[a-z0-9-]+$/.test(k) && typeof vars[k] === 'string') document.documentElement.style.setProperty(k, vars[k]);
  }
  function note(text, kind) { const n = $('note'); n.textContent = text || ''; n.className = kind || ''; }
  function lock(on) { busy = on; for (const el of document.querySelectorAll('input,button')) el.disabled = on; }
  function form(on) { $('how').hidden = !on; $('form').hidden = !on; $('acts').hidden = on; if (on) $('value').focus(); }

  function render(data) {
    if (!data || typeof data.state !== 'string') return;
    if (data.personal === false) {
      $('state').textContent = data.statusText || '';
      $('how').hidden = true; $('form').hidden = true; $('acts').hidden = true; return;
    }
    const connected = data.state === 'connected';
    $('state').textContent = 'Claude hesabı: ' + (data.statusText || '');
    form(!connected);
    note(data.warning || '', data.warning ? 'err' : '');
  }
  const textOf = (res) => ((res && res.content) || []).map((c) => c.text || '').join(' ').trim();
  const tell = (text) => request('ui/update-model-context', { content: [{ type: 'text', text }] }).catch(() => {});

  async function save() {
    if (busy) return;
    const value = $('value').value.trim();
    if (!value) { note('Jetonu yapıştırıp Bağla düğmesine basın.', 'err'); return; }
    lock(true); note('Jeton Claude ile deneniyor…', '');
    try {
      const res = await request('tools/call', { name: 'save_claude_account', arguments: { token: value } });
      $('value').value = '';
      lock(false);
      if (res && res.isError) { note(textOf(res) || 'Jeton kaydedilemedi.', 'err'); return; }
      render(res.structuredContent);
      note('Hesap bağlandı. Testi yeniden isteyebilirsiniz.', 'ok');
      // Modele yalnız durum gider; jeton gitmez.
      tell('Kullanıcı Claude hesabını sohbetteki karttan bağladı (' + ((res.structuredContent && res.structuredContent.statusText) || 'bağlandı') + '). Jeton doğrudan Studio’ya iletildi; kullanıcıdan jeton istemeyin. Kullanıcının istediği testi şimdi yeniden başlatabilirsiniz.');
    } catch (err) {
      $('value').value = '';
      lock(false); note('Jeton iletilemedi: ' + ((err && err.message) || 'bilinmeyen hata'), 'err');
    }
  }
  async function remove() {
    if (busy) return;
    lock(true); note('Kaldırılıyor…', '');
    try {
      const res = await request('tools/call', { name: 'remove_claude_account', arguments: {} });
      lock(false);
      if (res && res.isError) { note(textOf(res) || 'Hesap kaldırılamadı.', 'err'); return; }
      render(res.structuredContent);
      note('Hesap kaldırıldı.', 'ok');
      tell('Kullanıcı Claude hesabını karttan kaldırdı; yeni bir test başlatılmadan önce hesabın yeniden bağlanması gerekir.');
    } catch (err) {
      lock(false); note('Hesap kaldırılamadı: ' + ((err && err.message) || 'bilinmeyen hata'), 'err');
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const m = ev.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.method === undefined && m.id !== undefined) {
      const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'hata')); else p.resolve(m.result);
      return;
    }
    if (m.method === 'ui/notifications/tool-result') render(m.params && m.params.structuredContent);
    else if (m.method === 'ui/notifications/host-context-changed') theme(m.params);
    else if (m.method === 'ui/notifications/tool-cancelled') note('Araç çağrısı iptal edildi.', 'err');
    else if (m.id !== undefined) post({ jsonrpc: '2.0', id: m.id, result: {} });
  });

  $('form').addEventListener('submit', (ev) => { ev.preventDefault(); save(); });
  $('change').addEventListener('click', () => { form(true); note('', ''); });
  $('remove').addEventListener('click', remove);

  const size = () => notify('ui/notifications/size-changed', { width: Math.ceil(document.documentElement.scrollWidth), height: Math.ceil(document.documentElement.scrollHeight) });
  request('ui/initialize', { appInfo: { name: 'jarqa-studio-claude-hesabi', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '${UI_PROTOCOL_VERSION}' })
    .then((res) => {
      theme(res && res.hostContext); notify('ui/notifications/initialized'); size();
      if (typeof ResizeObserver === 'function') new ResizeObserver(size).observe(document.documentElement);
    })
    .catch(() => note('Sohbet penceresiyle bağlantı kurulamadı.', 'err'));
})();
`;

export const ACCOUNT_CARD_HTML = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Claude hesabını bağla</title><style>${STYLE}</style></head>
<body>
<h1>Claude hesabını bağla</h1>
<p id="state">Durum yükleniyor…</p>
<ol id="how" hidden><li>Kendi bilgisayarınızda terminali açıp <code>claude setup-token</code> çalıştırın.</li><li>Çıkan jetonu (<code>sk-ant-oat…</code>) aşağıya yapıştırın. Sohbete yazmayın.</li></ol>
<form id="form" autocomplete="off" hidden><input id="value" name="value" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="${ACCOUNT_TOKEN_MAX}" placeholder="sk-ant-oat…" aria-label="Claude jetonu"><button type="submit">Bağla</button></form>
<div id="acts" hidden><button type="button" id="change" class="alt">Jetonu değiştir</button><button type="button" id="remove" class="alt">Hesabı kaldır</button></div>
<p id="note" role="status"></p>
<script>${SCRIPT}</script>
</body></html>`;

// ---------------------------------------------------------------------------
// Yedek: bağlantı sayfası
// ---------------------------------------------------------------------------

export interface AccountTicket {
  token: string;
  user: string;
  expiresAt: number;
  attempts: number;
}

const MAX_ATTEMPTS = 5;

/** Kişiye bağlı, süreli, tek kullanımlık bağlantılar (yalnız bellekte). */
export class AccountTickets {
  readonly #byToken = new Map<string, AccountTicket>();
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  #alive(ticket: AccountTicket): boolean {
    return ticket.attempts < MAX_ATTEMPTS && ticket.expiresAt > this.#now();
  }

  /** Kişinin geçerli bileti varsa onu verir. */
  issue(user: string): AccountTicket {
    for (const [token, ticket] of this.#byToken) {
      if (!this.#alive(ticket)) this.#byToken.delete(token);
      else if (ticket.user === user) return ticket;
    }
    const ticket: AccountTicket = {
      token: randomBytes(24).toString('base64url'),
      user,
      expiresAt: this.#now() + this.#ttlMs,
      attempts: 0,
    };
    this.#byToken.set(ticket.token, ticket);
    return ticket;
  }

  get(token: string): AccountTicket | null {
    const ticket = this.#byToken.get(token);
    if (!ticket) return null;
    if (!this.#alive(ticket)) {
      this.#byToken.delete(token);
      return null;
    }
    return ticket;
  }

  consume(ticket: AccountTicket): void {
    this.#byToken.delete(ticket.token);
  }

  failed(ticket: AccountTicket): void {
    ticket.attempts += 1;
    if (!this.#alive(ticket)) this.#byToken.delete(ticket.token);
  }
}

const esc = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** Jeton formu. Değer sayfaya hiçbir zaman geri yazılmaz. */
export function accountFormPage(error?: string): string {
  return shell(
    'Claude hesabını bağla',
    `<h1>Claude hesabını bağla</h1>
<p>Kendi bilgisayarınızda terminalde <code>claude setup-token</code> çalıştırın; çıkan jetonu aşağıya yapıştırın.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post" autocomplete="off">
<label for="jeton">Jeton</label>
<input id="jeton" name="jeton" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="${ACCOUNT_TOKEN_MAX}" required autofocus>
<button type="submit">Bağla</button>
</form>
<small>Jeton doğrudan test aracına gider ve orada şifreli saklanır; sohbete ve rapora yazılmaz. Bu bağlantı size özeldir ve tek kullanımlıktır.</small>`,
  );
}
