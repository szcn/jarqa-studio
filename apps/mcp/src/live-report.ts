/**
 * K-430: süren koşunun raporu. "Raporu aç" koşu sürerken de raporu açar: Studio'nun o ana kadarki
 * kayıtlardan kurduğu ara rapor (`report.html`), üstünde "Koşu sürüyor" şeridi ve kendini yenileyen
 * küçük bir betikle. Eskiden aynı adres canlı izleme sayfasına dönüyordu (K-395); o sayfadaki
 * "Raporu aç" düğmesi bu yüzden kişiyi aynı yerde bırakıyordu.
 *
 * Studio'nun dosyası betiksizdir ve görselleri içinde taşır (10 MB'ı bulur). Burada üç şey değişir:
 *  1. Dosyanın kendi `<meta>` politikası çıkar; yerine izleme sayfasınınki (yalnız bu yanıtın
 *     nonce'u, yalnız bu adresin kendisi) yanıt başlığıyla gelir.
 *  2. Gömülü ekran görüntüleri imzalı adrese (`/m/<kanıt>`) döner: her yenilemede yeniden inmez,
 *     tarayıcı belleğinden gelir.
 *  3. Şerit ve betik eklenir. Betik durumu izler; rapor değiştiyse aynı adresi yeniden okuyup
 *     sayfanın içeriğini yerinde değiştirir (açık testler, süzgeç, kaydırma yeri ve büyütülmüş
 *     görsel kalır). Koşu bitince gelen kesin raporda şerit yoktur; yenileme orada durur.
 */
import { randomBytes } from 'node:crypto';
import { escapeHtml as esc } from './mask.js';
import { READER_BACKDROP_STYLE } from './shell.js';

export interface LiveReportInput {
  /** Studio'nun `report.html` yanıtı. */
  html: string;
  /** Hepsi bu sunucunun, köke göre ve imzalı adresleri. */
  reportUrl: string;
  statusUrl: string;
  watchUrl: string;
  /** Salt okunur adresten açıldı: canlı ekran gösterilmez, soru yanıtlanamaz. */
  readOnly?: boolean | undefined;
  /** Koşunun Studio'daki sohbeti; Studio'nun adresi bilinmiyorsa null (düğme çizilmez). */
  studioUrl: string | null;
  mediaUrl(evidenceId: string): string;
  /** Durum bu aralıkla sorulur (ms). */
  pollMs?: number | undefined;
}

/** Durumun sorulma aralığı; canlı izleme sayfasınınkiyle aynı. */
export const LIVE_REPORT_POLL_MS = 3000;
/** Hiçbir test değişmeden yalnız adım ilerlediyse rapor en çok bu sıklıkta yeniden okunur. */
export const LIVE_REPORT_STEP_GAP_MS = 12_000;

const STYLE = `<style id="canli-bicem">${[
  '.canli{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;margin-top:18px;padding:14px 18px;border:1px solid var(--line);border-left:4px solid var(--ok);border-radius:14px;background:var(--okbg)}',
  '.canli[data-durum="yanit"]{border-left-color:var(--amb);background:var(--ambbg)}',
  '.canli>div{flex:1 1 320px}',
  '.canli b{display:inline-flex;align-items:center;gap:10px;font-weight:800}',
  '.canli b::before{content:"";flex:none;width:9px;height:9px;border-radius:50%;background:var(--ok);animation:canli 1.6s ease-in-out infinite}',
  '.canli[data-durum="yanit"] b::before{background:var(--amb)}',
  '.canli .adim:not(:empty)::before{content:"·";margin:0 8px 0 4px;color:var(--mut)}',
  '.canli .dip{margin-top:2px;font-size:14px}',
  '.canli>p{display:flex;flex-wrap:wrap;gap:8px}',
  '.canli .btn{text-decoration:none;color:var(--ink)}',
  '.canli .btn:focus-visible{outline:3px solid var(--ok);outline-offset:2px}',
  '@keyframes canli{50%{opacity:.35}}',
  '@media(prefers-reduced-motion:reduce){.canli b::before{animation:none}}',
  '@media print{.canli{display:none}}',
].join('')}</style>`;

/*
 * Sayfanın betiği. Yanıtın HTML'i `DOMParser` ile okunur: içindeki betik ve olay öznitelikleri
 * çalışmaz, sayfanın politikası da nonce'suz betiğe izin vermez.
 */
const SCRIPT = `
(() => {
  const cfg = JSON.parse(document.getElementById('canli-ayar').textContent);
  const $ = (id) => document.getElementById(id);
  let tests = null, all = null, readAt = Date.now(), busy = false, done = false, misses = 0;

  const nameOf = (d) => d.dataset.case ? 'test:' + d.dataset.case
    : d.classList.contains('grp') ? 'grup:' + d.dataset.platform
    : d.className + ':' + ((d.querySelector('summary') || {}).textContent || '').slice(0, 80);
  const railOf = (f) => { const d = f.closest('details'); return (d ? nameOf(d) : '') + '|' + [].indexOf.call((d || document).querySelectorAll('.film>div'), f); };

  function state() {
    const open = new Map(), on = new Set(), rails = new Map();
    for (const d of document.querySelectorAll('main details')) open.set(nameOf(d), d.open);
    for (const i of document.querySelectorAll('input[id]')) if (i.checked) on.add(i.id);
    for (const f of document.querySelectorAll('.film>div')) if (f.scrollLeft > 0) rails.set(railOf(f), f.scrollLeft);
    // The test at the top of the window stays where it is, whatever grows above it.
    let anchor = null;
    if (window.scrollY > 0)
      for (const c of document.querySelectorAll('.case')) {
        const r = c.getBoundingClientRect();
        if (r.height > 0 && r.bottom > 80) { anchor = { name: nameOf(c), top: r.top }; break; }
      }
    const at = document.activeElement;
    const focus = !at || at === document.body ? null : at.id ? { id: at.id } : at.tagName === 'SUMMARY' ? { name: nameOf(at.parentElement) } : null;
    return { open, on, rails, anchor, focus, y: window.scrollY };
  }
  const detailsOf = (name) => { for (const d of document.querySelectorAll('main details')) if (nameOf(d) === name) return d; return null; };

  function swap(next) {
    const was = state();
    const styles = Array.from(next.head.querySelectorAll('style'), (n) => document.adoptNode(n));
    const parts = Array.from(next.body.childNodes).filter((n) => n.nodeName !== 'SCRIPT').map((n) => document.adoptNode(n));
    const fresh = document.createDocumentFragment(); fresh.append(...parts);
    // Pictures that are already on the page stay: no flicker, no second read.
    for (const z of fresh.querySelectorAll('figure>input.zoom[id]')) {
      const old = $(z.id); const box = old && old.closest('figure');
      if (box) z.parentElement.replaceWith(box);
    }
    const band = $('canli'), newBand = fresh.querySelector('#canli');
    if (band && newBand) newBand.replaceWith(band);
    for (const n of Array.from(document.head.querySelectorAll('style'))) n.remove();
    document.head.append(...styles);
    for (const n of Array.from(document.body.childNodes)) if (n.nodeName !== 'SCRIPT') n.remove();
    document.body.prepend(fresh);
    document.title = next.title;
    for (const d of document.querySelectorAll('main details')) { const v = was.open.get(nameOf(d)); if (v !== undefined && d.open !== v) d.open = v; }
    // Only what was chosen is chosen again: a filter whose value is gone falls back to "Tümü".
    for (const i of document.querySelectorAll('input[id]')) if (was.on.has(i.id) && !i.checked) i.checked = true;
    for (const f of document.querySelectorAll('.film>div')) { const x = was.rails.get(railOf(f)); if (x !== undefined) f.scrollLeft = x; }
    const held = was.anchor && detailsOf(was.anchor.name);
    if (held) window.scrollBy({ top: held.getBoundingClientRect().top - was.anchor.top, behavior: 'instant' });
    else if (window.scrollY !== was.y) window.scrollTo({ top: was.y, behavior: 'instant' });
    if (was.focus) {
      const d = was.focus.id ? $(was.focus.id) : detailsOf(was.focus.name);
      const target = d && was.focus.name ? d.querySelector('summary') : d;
      if (target) target.focus({ preventScroll: true });
    }
  }

  async function read() {
    const res = await fetch(cfg.reportUrl, { cache: 'no-store' });
    if (res.status !== 200 || res.redirected) { await res.body?.cancel(); return false; }
    const next = new DOMParser().parseFromString(await res.text(), 'text/html');
    if (!next.querySelector('main .hero')) return false;
    swap(next);
    readAt = Date.now();
    // The finished report carries no band: nothing more will change.
    done = next.getElementById('canli') === null && $('canli') === null;
    if (!done) $('canli-saat').textContent = 'Son yenileme ' + new Date().toLocaleTimeString('tr-TR', { hour12: false }) + '.';
    return true;
  }

  function tell(s) {
    const asking = !s.final && Array.isArray(s.questions) && s.questions.length > 0;
    const steps = (s.steps && s.steps.items) || [];
    const c = s.counts || {};
    $('canli').dataset.durum = asking ? 'yanit' : 'suruyor';
    $('canli-durum').textContent = s.final ? 'Koşu bitti' : asking ? 'Test yanıt bekliyor' : s.state === 'paused' ? 'Koşu duraklatıldı' : 'Koşu sürüyor';
    $('canli-adim').textContent = s.final ? 'Kesin rapor yükleniyor…' : asking ? cfg.askedText : (s.now || (steps[0] && steps[0].text) || 'Hazırlanıyor…');
    $('canli-sayi').textContent = c.total > 0 ? (c.total - (c.open || 0)) + ' / ' + c.total + ' test bitti. ' : '';
  }

  async function turn() {
    if (busy || done || document.hidden) return;
    busy = true;
    try {
      const res = await fetch(cfg.statusUrl, { cache: 'no-store' });
      if (res.status !== 200) throw new Error('durum');
      const s = await res.json();
      misses = 0;
      tell(s);
      const now = JSON.stringify([s.counts, s.cases]);
      const every = now + '|' + ((s.steps && s.steps.total) || 0);
      if (s.final || now !== tests || (every !== all && Date.now() - readAt >= cfg.stepGapMs))
        if (await read()) { tests = now; all = every; }
    } catch {
      misses += 1;
      if (misses >= 3 && $('canli-saat')) $('canli-saat').textContent = 'Bağlantı kurulamıyor; yeniden deneniyor.';
    }
    busy = false;
  }
  turn();
  const timer = setInterval(() => { if (done) clearInterval(timer); else turn(); }, cfg.pollMs);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) turn(); });
})();
`;

const band = (input: LiveReportInput): string =>
  `\n<section class="canli" id="canli" data-durum="suruyor" aria-label="Süren koşu"><div><b id="canli-durum" role="status">Koşu sürüyor</b> <span class="adim" id="canli-adim"></span><p class="dip"><span id="canli-sayi"></span>Bu rapor kendini yeniler: biten testler eklendikçe burada görünür. <span id="canli-saat"></span></p></div><p>${
    input.readOnly === true
      ? ''
      : `<a class="btn" href="${esc(input.watchUrl)}">Canlı ekranı izle</a>`
  }${
    input.studioUrl === null
      ? ''
      : `<a class="btn" href="${esc(input.studioUrl)}" target="_blank" rel="noopener noreferrer">Studio’da izle</a>`
  }</p></section>`;

/** Bir metnin içindeki ilk eşleşmenin hemen ardına ekler; eşleşme yoksa null. */
const after = (text: string, mark: string, insert: string): string | null => {
  const at = text.indexOf(mark);
  return at < 0 ? null : text.slice(0, at + mark.length) + insert + text.slice(at + mark.length);
};

/**
 * Ara raporun canlı sayfası. `null`: dosya beklenen düzende değil (Studio daha eski bir sürüm);
 * çağıran o zaman canlı izleme sayfasına yönlendirir.
 */
export function renderLiveReport(input: LiveReportInput): { html: string; nonce: string } | null {
  const head = input.html.indexOf('</head>');
  const end = input.html.lastIndexOf('</body>');
  if (head < 0 || end < head) return null;
  const nonce = randomBytes(16).toString('base64');
  const cfg = JSON.stringify({
    reportUrl: input.reportUrl,
    statusUrl: input.statusUrl,
    pollMs: input.pollMs ?? LIVE_REPORT_POLL_MS,
    stepGapMs: LIVE_REPORT_STEP_GAP_MS,
    askedText:
      input.readOnly === true
        ? 'Testi başlatan kişi JARQA Studio’da yanıtlar.'
        : 'Yanıtı canlı ekrandan verebilirsin.',
  }).replace(/</g, '\\u003c');
  const top = input.html
    .slice(0, head)
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\n?/i, '');
  const body = input.html
    .slice(head, end)
    .replace(
      /(<label for="g-([\w-]{1,80})"><img alt="[^"]*" src=")data:image\/[^"]*"/g,
      (_, start: string, id: string) => `${start}${esc(input.mediaUrl(id))}"`,
    );
  // Şerit ince başlığın altında durur; başlıksız dosyada (kurum markası öncesi) sayfanın başında.
  const marked = after(body, '</header>', band(input)) ?? after(body, '<main>', band(input));
  if (marked === null) return null;
  return {
    html: `${top}${READER_BACKDROP_STYLE}${STYLE}${marked}<script type="application/json" id="canli-ayar">${cfg}</script>\n<script nonce="${nonce}">${SCRIPT}</script>\n${input.html.slice(end)}`,
    nonce,
  };
}
