/**
 * K-360: davet kodlu kendi kendine kayıt (`/kayit`). Kişi e-postasını ve davet kodunu yazar;
 * kod doğruysa ve o e-postanın anahtarı yoksa kişisel anahtar üretilir ve sayfada BİR KEZ
 * gösterilir, yanında Claude Desktop için hazır yapılandırma. Kod ve anahtar adrese, günlüğe ve
 * yeniden gösterilen forma girmez.
 */
import { shell } from './code-entry.js';

/** Yanlış kod denemelerine sınır: IP başına ve (dağıtık deneme için) toplamda. */
export class AttemptLimiter {
  readonly #perKey = new Map<string, number[]>();
  #all: number[] = [];
  readonly #windowMs: number;
  readonly #maxPerKey: number;
  readonly #maxAll: number;
  readonly #now: () => number;

  constructor(
    options: { windowMs?: number; maxPerKey?: number; maxAll?: number; now?: () => number } = {},
  ) {
    this.#windowMs = options.windowMs ?? 15 * 60_000;
    this.#maxPerKey = options.maxPerKey ?? 5;
    this.#maxAll = options.maxAll ?? 50;
    this.#now = options.now ?? Date.now;
  }

  #fresh(times: number[]): number[] {
    const since = this.#now() - this.#windowMs;
    return times.filter((at) => at > since);
  }

  /** Bu adres şu an deneyemez (sınırı doldurdu). */
  blocked(key: string): boolean {
    this.#all = this.#fresh(this.#all);
    const mine = this.#fresh(this.#perKey.get(key) ?? []);
    if (mine.length === 0) this.#perKey.delete(key);
    else this.#perKey.set(key, mine);
    return mine.length >= this.#maxPerKey || this.#all.length >= this.#maxAll;
  }

  /** Yanlış bir deneme. */
  failed(key: string): void {
    const at = this.#now();
    this.#all.push(at);
    this.#perKey.set(key, [...(this.#perKey.get(key) ?? []), at]);
    if (this.#perKey.size > 5000) for (const k of this.#perKey.keys()) if (this.blocked(k)) break;
  }
}

export const EMAIL_MAX = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Biçimi geçerli e-posta, küçük harfle; değilse null. Alan adı sınırı yoktur. */
export function normalEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  return email.length <= EMAIL_MAX && EMAIL_RE.test(email) ? email : null;
}

const esc = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** Kayıt formu. Kod sayfaya geri yazılmaz; e-posta yazılır (yeniden yazmasın diye). */
export function registrationFormPage(error?: string, email = ''): string {
  return shell(
    'JARQA Studio · kayıt',
    `<h1>JARQA Studio'ya kayıt</h1>
<p>E-postanızı ve size verilen davet kodunu yazın. Size özel bir bağlantı anahtarı üretilir ve bir kez gösterilir.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post" autocomplete="off">
<label for="eposta">E-posta</label>
<input id="eposta" name="eposta" type="email" inputmode="email" autocapitalize="off" spellcheck="false" maxlength="${EMAIL_MAX}" value="${esc(email)}" required style="font-size:1rem;letter-spacing:0">
<label for="kod" style="margin-top:12px">Davet kodu</label>
<input id="kod" name="kod" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="200" required style="font-size:1rem;letter-spacing:0">
<button type="submit">Kayıt ol</button>
</form>
<small>Anahtar yalnız bir kez gösterilir; kaybederseniz kurulum sahibinden yenisini isteyin.</small>`,
  );
}

/** Claude Desktop için hazır yapılandırma (anahtar içinde). */
export function desktopConfig(mcpUrl: string, key: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        'jarqa-studio': {
          command: 'npx',
          // Boşluk içeren başlık değeri bazı sistemlerde bölündüğü için ortam değişkeninden okunur.
          args: ['-y', 'mcp-remote', mcpUrl, '--header', 'Authorization:${JARQA_AUTH}'],
          env: { JARQA_AUTH: `Bearer ${key}` },
        },
      },
    },
    null,
    2,
  );
}

const DONE_STYLE = `
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:12px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;margin:0 0 8px}
ol{padding-left:1.2em;margin:0 0 16px}li{margin-bottom:6px}code{font:13px ui-monospace,Menlo,Consolas,monospace}
h2{font-size:1rem;margin:20px 0 8px}main{max-width:44rem!important;margin-top:4vh!important}
button.copy{width:auto;margin:0 0 12px;padding:8px 14px;font-size:.9rem}
`;

/**
 * Başarı sayfası: anahtar ve hazır yapılandırma. `nonce` sayfadaki tek betiğin (Kopyala)
 * içerik güvenliği damgasıdır.
 */
export function registrationDonePage(
  input: { email: string; key: string; mcpUrl: string },
  nonce: string,
): string {
  const config = desktopConfig(input.mcpUrl, input.key);
  return shell(
    'JARQA Studio · kayıt tamam',
    `<style>${DONE_STYLE}</style>
<h1 class="ok">Kayıt tamam</h1>
<p><b>${esc(input.email)}</b> için anahtar üretildi. <b>Bu sayfa bir daha gösterilmez</b>; aşağıdakileri şimdi kopyalayın. Anahtarı kimseyle paylaşmayın.</p>
<h2>1. Claude Desktop yapılandırması</h2>
<pre id="cfg">${esc(config)}</pre>
<button type="button" class="copy" data-copy="cfg">Yapılandırmayı kopyala</button>
<ol>
<li>Bilgisayarınızda <b>Node.js 18 ya da üstü</b> kurulu olmalı (<code>node --version</code>).</li>
<li>Claude Desktop → Ayarlar → Geliştirici → "Yapılandırmayı düzenle" ile şu dosyayı açın:<br>
macOS: <code>~/Library/Application Support/Claude/claude_desktop_config.json</code><br>
Windows: <code>%APPDATA%\\Claude\\claude_desktop_config.json</code></li>
<li>Dosya boşsa yukarıdaki metni olduğu gibi yapıştırın. Dosyada zaten <code>mcpServers</code> varsa yalnız <code>"jarqa-studio": {…}</code> bölümünü onun içine ekleyin.</li>
<li>Claude Desktop'ı <b>tamamen kapatıp</b> yeniden açın (macOS: ⌘Q; Windows: sistem tepsisinden Çıkış).</li>
<li>Sohbette bir test isteyin. İlk seferde "Claude hesabını bağla" kartı açılır: terminalde <code>claude setup-token</code> çalıştırıp çıkan jetonu karta yapıştırın.</li>
</ol>
<h2>2. Yalnız anahtar (başka bir istemci için)</h2>
<pre id="key">${esc(input.key)}</pre>
<button type="button" class="copy" data-copy="key">Anahtarı kopyala</button>
<p>Adres: <code>${esc(input.mcpUrl)}</code> · başlık: <code>Authorization: Bearer &lt;anahtar&gt;</code></p>
<script nonce="${nonce}">
for (const b of document.querySelectorAll('button.copy')) b.addEventListener('click', async () => {
  const text = document.getElementById(b.dataset.copy).textContent;
  try { await navigator.clipboard.writeText(text); b.textContent = 'Kopyalandı'; }
  catch { const r = document.createRange(); r.selectNodeContents(document.getElementById(b.dataset.copy)); const s = getSelection(); s.removeAllRanges(); s.addRange(r); b.textContent = 'Seçildi: ⌘C / Ctrl+C'; }
});
</script>`,
  );
}
