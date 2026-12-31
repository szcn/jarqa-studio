/**
 * Canlı izleme sayfası: koşu sürerken Studio'nun verdiği son kareyi (tarayıcı ya da cihaz ekranı)
 * ve o anki durumu gösterir. Sayfa yalnız kendi imzalı adreslerine istek atar; kare olduğu gibi
 * gösterilir (gizleme yok: kurulumu yapanın tercihi, yalnız test ortamı).
 */
import { randomBytes } from 'node:crypto';

const esc = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function watchHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': [
      "default-src 'none'",
      "img-src 'self' blob:",
      "connect-src 'self'",
      "style-src 'unsafe-inline'",
      `script-src 'nonce-${nonce}'`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

export interface WatchPageInput {
  runId: string;
  title: string;
  /** Göreli, imzalı adresler. */
  frameUrl: string;
  statusUrl: string;
  answerUrl: string;
  reportUrl: string;
  /** Kare yenileme aralığı (ms). */
  intervalMs: number;
}

/* Görünüm JARQA'nın canlı koşu ekranından: aynı renkler, kart / hap biçimleri, koyu ve açık tema. */
const STYLE = `
:root{color-scheme:dark;--bg-canvas:#0f1115;--bg-sunken:#0c0e12;--bg-panel:#15171c;--bg-hover:#1a1d23;--bg-raised:#1c1f25;--border-subtle:#22252b;--bg-neutral-soft:#23262c;--border-default:#2a2d34;--border-strong:#3a3e46;--text-primary:#eceef2;--text-body:#c3c7cf;--text-secondary:#a3a7b0;--text-meta:#8b909a;--text-muted:#81868f;--brand:#f2404f;--on-brand:#fff;--link:#6cb4ee;--running:#6cb4ee;--running-soft:#132536;--passed:#4cc38a;--passed-soft:#12291f;--pending:#e8ad55;--pending-soft:#2e2412;--pending-border:#4a3a1a;--pending-surface:#1d1a12;--failed:#ff7482;--failed-soft:#3a1a20;--pulse-ring:rgba(242,64,79,.45);--pulse-clear:rgba(242,64,79,0);--font-sans:"Geist Variable",Geist,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--font-mono:"Geist Mono Variable","Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg-canvas:#f6f6f3;--bg-sunken:#eeeeea;--bg-panel:#fff;--bg-hover:#f0f0ed;--bg-raised:#ecece8;--border-subtle:#e6e6e2;--bg-neutral-soft:#e9e9e5;--border-default:#deded9;--border-strong:#cbccc7;--text-primary:#16181d;--text-body:#30333a;--text-secondary:#4a4f58;--text-meta:#5f646e;--text-muted:#666b75;--brand:#e02a3a;--link:#1d69a8;--running:#1d69a8;--running-soft:#e2eef9;--passed:#17804f;--passed-soft:#e1f3e9;--pending:#9a5d08;--pending-soft:#fbefd9;--pending-border:#ecd3a2;--pending-surface:#fdf6e7;--failed:#bf2334;--failed-soft:#fde5e8;--pulse-ring:rgba(224,42,58,.35);--pulse-clear:rgba(224,42,58,0)}}
*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0}
body{background:var(--bg-canvas);color:var(--text-primary);font:14px/1.55 var(--font-sans)}
.page{--pad:clamp(12px,1.6vw,32px);--gap:clamp(12px,1.2vw,24px);padding:var(--pad) max(var(--pad),env(safe-area-inset-right,0px)) var(--pad) max(var(--pad),env(safe-area-inset-left,0px));display:flex;flex-direction:column;gap:var(--gap)}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;border-bottom:1px solid var(--border-default);padding-bottom:var(--gap)}
.head-text{display:flex;flex-direction:column;gap:8px;min-width:0;flex:1 1 520px}
.crumb{margin:0;font-family:var(--font-mono);font-size:13px;color:var(--text-meta)}.crumb b{color:var(--brand);font-weight:400}
h1{margin:0;font-size:28px;font-weight:700;letter-spacing:-.03em;line-height:1.15;overflow-wrap:anywhere}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;font-size:13px;color:var(--text-secondary);font-variant-numeric:tabular-nums}
.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;line-height:1.5;white-space:nowrap;color:var(--fg,var(--text-secondary));background:var(--bgc,var(--bg-neutral-soft))}
.pill i{width:6px;height:6px;border-radius:3px;background:var(--fg,var(--text-secondary))}
.pill.run{--fg:var(--brand);--bgc:var(--failed-soft)}.pill.run i{animation:pulse 1.6s infinite}
.pill.ok{--fg:var(--passed);--bgc:var(--passed-soft)}.pill.bad{--fg:var(--failed);--bgc:var(--failed-soft)}.pill.wait{--fg:var(--pending);--bgc:var(--pending-soft)}
@keyframes pulse{0%{box-shadow:0 0 0 0 var(--pulse-ring)}70%{box-shadow:0 0 0 8px var(--pulse-clear)}100%{box-shadow:0 0 0 0 var(--pulse-clear)}}
@media (prefers-reduced-motion:reduce){.pill.run i{animation:none}}
.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:8px;font:inherit;font-weight:600;font-size:13px;text-decoration:none;color:var(--text-primary);border:1px solid var(--border-default);background:transparent;cursor:pointer}
.btn:hover:not(:disabled){background:var(--bg-hover)}.btn.primary{background:var(--brand);border-color:var(--brand);color:var(--on-brand)}.btn.primary:hover:not(:disabled){background:var(--brand);filter:brightness(.92)}
.btn:disabled,input:disabled{opacity:.55;cursor:default}.btn:focus-visible,input:focus-visible{outline:2px solid var(--failed);outline-offset:2px}
.cols{display:flex;flex-direction:column;gap:var(--gap)}
.main,.side{min-width:0;display:flex;flex-direction:column;gap:var(--gap)}
.card{background:var(--bg-panel);border:1px solid var(--border-default);border-radius:12px;overflow:hidden}
.chrome{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--border-default)}
.dots{display:inline-flex;gap:6px;flex:none}.dots span{width:10px;height:10px;border-radius:5px;background:var(--border-strong)}
.url{flex:1;min-width:0;height:26px;border-radius:6px;background:var(--bg-canvas);display:flex;align-items:center;padding:0 10px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-family:var(--font-mono);font-size:12px;color:var(--text-meta)}
.conn{display:inline-flex;align-items:center;gap:6px;flex:none;font-family:var(--font-mono);font-size:11px;color:var(--text-muted)}.conn.on{color:var(--running)}.conn i{width:6px;height:6px;border-radius:3px;background:currentColor}
.frame{background:var(--bg-raised);display:flex;align-items:center;justify-content:center;min-height:240px}
.frame img{display:block;max-width:100%;height:auto}
.frame.tall{padding:18px 0}.frame.tall img{max-height:min(62vh,560px);width:auto;border-radius:22px;border:1px solid var(--border-strong)}
.side .card{display:flex;flex-direction:column}.side .head-row,.side .tally{flex:none}
#empty{margin:0;padding:24px;color:var(--text-meta);text-align:center;max-width:44ch}
.now{padding:14px 16px 16px;display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--border-default)}
.kicker{margin:0;font-family:var(--font-mono);font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--text-meta)}
#what{margin:0;font-size:16px;font-weight:600;overflow-wrap:anywhere}#case{margin:0;font-size:13px;color:var(--text-secondary);overflow-wrap:anywhere}
h2{margin:0;font-size:16px;font-weight:600}
.head-row{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:14px 16px 10px}
.count{font-family:var(--font-mono);font-size:12px;color:var(--text-meta)}
ol,ul{list-style:none;margin:0;padding:0}
.steps li{display:grid;grid-template-columns:58px minmax(0,1fr);gap:10px;align-items:baseline;padding:9px 16px;border-top:1px solid var(--border-subtle);font-size:13px;color:var(--text-body)}
.steps time{font-family:var(--font-mono);font-size:11px;color:var(--text-muted)}
.steps li.cur{background:var(--running-soft);box-shadow:inset 2px 0 0 var(--running);color:var(--text-primary)}
.steps span{min-width:0;overflow-wrap:anywhere}
.tally{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid var(--border-subtle)}
.tally div{padding:12px 8px;text-align:center;border-right:1px solid var(--border-subtle)}.tally div:last-child{border-right:0}
.tally b{display:block;font-size:22px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums}.tally span{font-size:12px;color:var(--text-meta)}
.tally .p b{color:var(--passed)}.tally .f b{color:var(--failed)}
.cases li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;padding:9px 16px;border-top:1px solid var(--border-subtle);font-size:13px}
.cases li>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-body)}
.none{margin:0;padding:10px 16px 14px;font-size:13px;color:var(--text-meta);border-top:1px solid var(--border-subtle)}
.band{display:flex;flex-direction:column;gap:10px;padding:16px 18px;border-radius:12px;border:1px solid var(--pending-border);background:var(--pending-surface)}
.band b{font-size:15px}.band p{margin:0;font-size:14px;color:var(--text-body);white-space:pre-wrap;overflow-wrap:anywhere}
.band .hint{font-size:13px;color:var(--text-secondary)}.band .hint.err{color:var(--failed)}.band .hint.ok{color:var(--passed)}
.band form{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end}.band .opts{display:flex;gap:8px;flex-wrap:wrap}
.band .items{flex:1 1 14rem;min-width:0;display:flex;flex-direction:column;gap:12px}.band .items:empty{display:none}
.band .item{display:flex;flex-direction:column;gap:6px;min-width:0}.band .item input{flex:none;width:100%}
.band .lbl{font-size:14px;color:var(--text-body);white-space:pre-wrap;overflow-wrap:anywhere}
.band .btn[aria-pressed=true]{border-color:var(--brand);box-shadow:inset 0 0 0 1px var(--brand);color:var(--text-primary)}
.band input{flex:1 1 14rem;min-width:0;height:40px;font:inherit;font-size:16px;letter-spacing:.04em;padding:0 12px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-panel);color:var(--text-primary)}
.band .btn{height:40px}
.foot{margin:0;font-family:var(--font-mono);font-size:11px;color:var(--text-muted);text-align:right}
/* Geniş pencere: sayfa görüntü alanını tam kaplar, sayfa kaydırması olmaz; kare kalan alanı doldurur, listeler kendi içinde kayar. */
@media (min-width:1000px){
html,body{height:100%;overflow:hidden}
.page{height:100vh;height:100dvh}
header,.band,.foot{flex:none}
.cols{flex:1 1 0;min-height:0;flex-direction:row;align-items:stretch}
.main{flex:1 1 0;min-height:0}
.main .card{flex:1 1 0;min-height:0;display:flex;flex-direction:column}
.chrome,.now{flex:none}
.frame{flex:1 1 0;min-height:0;position:relative}
.frame img{position:absolute;inset:0;width:100%;height:100%;max-width:none;object-fit:contain}
.frame.tall{padding:0}.frame.tall img{inset:14px 0;height:calc(100% - 28px);max-height:none;border:0;border-radius:0}
.side{flex:none;width:clamp(300px,24vw,460px);min-height:0}
.side .card{flex:1 1 0;min-height:0}
.cases,.steps{flex:1 1 0;min-height:0;overflow-y:auto;overscroll-behavior:contain}
h1{font-size:clamp(22px,1.7vw,30px)}
}
@media (min-width:1800px){body{font-size:16px}.steps li,.cases li{font-size:15px;padding:11px 18px}#what{font-size:19px}#case{font-size:15px}h2{font-size:18px}.tally b{font-size:26px}.kicker,.count,.url{font-size:13px}.steps li{grid-template-columns:70px minmax(0,1fr)}.steps time{font-size:13px}}
@media (max-width:640px){.page{padding:18px 14px 24px}h1{font-size:22px}}
`;

/** Sayfanın betiği: kareyi ve durumu aralıkla yeniler, açık soruyu yanıtlatır; koşu bitince durur. */
const SCRIPT = `
(() => {
  const cfg = JSON.parse(document.getElementById('cfg').textContent);
  const $ = (id) => document.getElementById(id);
  const img = $('frame'), empty = $('empty'), box = $('framebox');
  // K-395: the page saw the run alive; when it ends the page goes to the report by itself.
  let live = false;
  let last = null, capturedAt = null, done = false, busy = false, url = null, shownQ = null, sending = false, startedAt = null, finishedAt = null;
  const LABEL = {queued:'Sırada',pending:'Sırada',planning:'Planlıyor',running:'Canlı',paused:'Duraklatıldı',waiting:'Yanıt bekliyor',waiting_for_input:'Yanıt bekliyor',completed:'Bitti',cancelled:'Durduruldu',failed:'Hata',error:'Hata',interrupted:'Kesildi'};
  const RESULT = {passed:'Geçti',failed:'Kaldı',blocked:'Engellendi',inconclusive:'Sonuçsuz',error:'Hata'};
  const CASE = {passed:['geçti','ok'],failed:['kaldı','bad'],blocked:['engelli','wait'],inconclusive:['sonuçsuz','wait'],error:['hata','bad'],skipped:['atlandı',''],cancelled:['durduruldu','']};
  const OPT = {allow:'İzin ver',allow_read_only:'Yalnız okuma izni ver',deny:'Reddet'};
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const clock = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleTimeString('tr-TR', {hour12:false}); };
  const span = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); const m = Math.floor(s / 60); return (m >= 60 ? Math.floor(m / 60) + ' sa ' + (m % 60) + ' dk' : m > 0 ? m + ' dk ' + (s % 60) + ' sn' : s + ' sn'); };

  async function frame() {
    if (busy) return; busy = true;
    try {
      const res = await fetch(cfg.frameUrl + (last === null ? '' : '&after=' + last) + '&t=' + Date.now(), {cache: 'no-store'});
      if (res.status === 200) {
        const seq = res.headers.get('x-frame-sequence');
        capturedAt = res.headers.get('x-frame-captured-at');
        if (seq === null || seq !== last) {
          last = seq;
          const next = URL.createObjectURL(await res.blob());
          img.onload = () => box.classList.toggle('tall', img.naturalHeight > img.naturalWidth * 1.2);
          img.src = next; img.hidden = false; empty.hidden = true;
          if (url) URL.revokeObjectURL(url); url = next;
        } else { await res.body?.cancel(); }
      } else if (res.status === 304) {
        /* kare değişmedi */
      } else if (!img.src) {
        empty.textContent = res.status === 404
          ? (done ? 'Bu koşudan kare alınmadı.' : 'Henüz kare yok; koşu ekran açınca burada görünecek.')
          : 'Kare alınamadı (' + res.status + ').';
      }
    } catch { /* ağ kesintisi: sonraki turda yeniden denenir */ }
    busy = false;
  }

  /* Bir sorunun BÜTÜN maddeleri tek formda gösterilir ve tek istekte gönderilir (Studio kısmi yanıt kabul etmez). */
  let fields = [];
  function question(q) {
    const band = $('band');
    if (!q) { if (!sending) { band.hidden = true; shownQ = null; } return; }
    const items = Array.isArray(q.items) && q.items.length > 0 ? q.items : [q];
    const key = q.questionId + '/' + items.map((it) => it.itemId).join(',');
    if (shownQ === key) return;
    shownQ = key; band.hidden = false;
    const form = $('qform'), box = $('qitems'), hint = $('qhint'), send = $('qsend');
    const single = items.length === 1;
    $('qtext').textContent = single ? (items[0].text || 'Test sizden bir yanıt bekliyor.') : 'Bu sorunun ' + items.length + ' maddesi var; hepsini yanıtlayıp birlikte gönderin.';
    hint.className = 'hint';
    hint.textContent = q.waiting === false ? 'Ajan artık beklemiyor; yanıtınız testi kaldığı yerden yeniden başlatabilir.' : (items.some((it) => it.secret) ? 'Değer doğrudan test aracına gider; bu sayfada saklanmaz.' : '');
    box.textContent = ''; fields = [];
    const open = q.answerable !== false;
    // Tek maddeli, tek seçimli soruda düğmeye basmak yanıtı gönderir (ayrı "Gönder" yok).
    const instant = open && single && Array.isArray(items[0].answerValues) && items[0].answerValues.length > 0 && !items[0].multiple;
    form.hidden = false; send.hidden = !open || instant; send.disabled = false;
    for (const it of items) {
      const row = el('div', 'item');
      if (!single) row.appendChild(el('span', 'lbl', it.text || 'Yanıt'));
      const values = Array.isArray(it.answerValues) ? it.answerValues : [];
      if (!open) { box.appendChild(row); continue; }
      if (values.length > 0) {
        const opts = el('div', 'opts'); const picked = new Set();
        values.forEach((v, i) => {
          const b = el('button', instant && i === 0 ? 'btn primary' : 'btn', OPT[v] || v); b.type = 'button';
          if (!instant) b.setAttribute('aria-pressed', 'false');
          b.addEventListener('click', () => {
            if (instant) { answer(q, [{itemId: it.itemId, value: v}]); return; }
            if (it.multiple) { if (picked.has(v)) picked.delete(v); else picked.add(v); } else { picked.clear(); picked.add(v); }
            Array.from(opts.children).forEach((n, k) => n.setAttribute('aria-pressed', String(picked.has(values[k]))));
          });
          opts.appendChild(b);
        });
        row.appendChild(opts);
        fields.push({ item: it, get: () => it.multiple ? {itemId: it.itemId, values: Array.from(picked)} : {itemId: it.itemId, value: Array.from(picked)[0] || ''}, clear: () => {} });
      } else {
        const input = el('input'); input.type = it.secret ? 'password' : 'text'; input.maxLength = 4000;
        input.setAttribute('autocapitalize', 'off'); input.spellcheck = false; input.autocomplete = it.secret ? 'one-time-code' : 'off';
        input.setAttribute('aria-label', it.text || 'Yanıt');
        row.appendChild(input);
        fields.push({ item: it, get: () => ({itemId: it.itemId, value: input.value.trim()}), clear: () => { input.value = ''; } });
      }
      box.appendChild(row);
    }
    if (!open) hint.textContent = 'Bu soru bu sayfadan yanıtlanamaz; testi başlattığınız sohbetten yanıtlayın.';
    form.onsubmit = (ev) => {
      ev.preventDefault();
      if (!open || instant) return;
      const answers = fields.map((f) => f.get());
      const missing = fields.filter((f, i) => !(answers[i].values ? answers[i].values.length > 0 : answers[i].value));
      if (missing.length > 0) { hint.className = 'hint err'; hint.textContent = single ? 'Yanıtı yazıp gönderin.' : 'Yanıtlanmayan madde: ' + missing.map((f) => f.item.text || f.item.itemId).join(' · '); return; }
      answer(q, answers);
    };
  }
  async function answer(q, answers) {
    const hint = $('qhint');
    if (sending) return; sending = true;
    for (const n of $('band').querySelectorAll('input,button')) n.disabled = true;
    hint.className = 'hint'; hint.textContent = 'Gönderiliyor…';
    try {
      const res = await fetch(cfg.answerUrl, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({questionId: q.questionId, answers})});
      const body = await res.json().catch(() => ({}));
      if (res.status === 200) { for (const f of fields) f.clear(); hint.className = 'hint ok'; hint.textContent = 'Yanıt iletildi; test sürüyor.'; setTimeout(() => { sending = false; shownQ = null; status(); }, 2500); return; }
      hint.className = 'hint err'; hint.textContent = body.message || 'Yanıt iletilemedi.';
    } catch { hint.className = 'hint err'; hint.textContent = 'Yanıt iletilemedi; bağlantıyı denetleyip yeniden deneyin.'; }
    sending = false;
    for (const n of $('band').querySelectorAll('input,button')) n.disabled = false;
  }

  async function status() {
    try {
      const res = await fetch(cfg.statusUrl, {cache: 'no-store'});
      if (res.status !== 200) return;
      const s = await res.json();
      const asking = !s.final && Array.isArray(s.questions) && s.questions.length > 0;
      const pill = $('state');
      pill.className = 'pill ' + (s.final ? ({passed:'ok',failed:'bad',error:'bad'}[s.result] || (s.state === 'completed' ? 'wait' : '')) : asking ? 'wait' : 'run');
      const resultText = s.partialPass === true ? 'Kısmen geçti' : (RESULT[s.result] || s.result);
      $('statetext').textContent = s.final ? (s.result ? resultText : (LABEL[s.state] || s.state || '—')) : asking ? 'Yanıt bekliyor' : (LABEL[s.state] || s.state || '—');
      startedAt = s.startedAt || startedAt; finishedAt = s.finishedAt || null;
      $('env').textContent = s.environment ? 'Ortam: ' + s.environment : ''; $('env').hidden = !s.environment;
      $('agent').textContent = s.agent ? 'Ajan: ' + s.agent : ''; $('agent').hidden = !s.agent;
      $('target').textContent = s.target || '';
      const steps = (s.steps && s.steps.items) || [];
      $('what').textContent = s.final ? (s.result ? 'Koşu bitti: ' + String(resultText).toLocaleLowerCase('tr') : 'Koşu ' + (LABEL[s.state] || 'bitti').toLowerCase()) : asking ? 'Yanıt bekliyor' : (s.now || (steps[0] && steps[0].text) || 'Hazırlanıyor…');
      $('case').textContent = s.caseNow ? 'Senaryo ' + s.caseNow.index + ' / ' + s.caseNow.total + ' · ' + s.caseNow.title : '';
      const c = s.counts || {};
      $('np').textContent = c.passed ?? 0; $('nf').textContent = c.failed ?? 0; $('nb').textContent = c.blocked ?? 0; $('no').textContent = c.open ?? 0;
      $('ncase').textContent = (c.total ?? 0) + ' senaryo';
      const cases = $('cases'); cases.textContent = '';
      for (const k of s.cases || []) {
        const li = el('li'); li.appendChild(el('span', '', k.title));
        const [text, cls] = k.result ? (CASE[k.result] || [k.result, '']) : ['sürüyor', 'run'];
        const p = el('span', 'pill ' + cls); if (!k.result) p.appendChild(el('i')); p.appendChild(document.createTextNode(text)); li.appendChild(p); cases.appendChild(li);
      }
      $('nocase').hidden = (s.cases || []).length > 0;
      const list = $('steps'); list.textContent = '';
      steps.forEach((st, i) => { const li = el('li', i === 0 && !s.final ? 'cur' : ''); li.appendChild(el('time', '', clock(st.at))); li.appendChild(el('span', '', st.text)); list.appendChild(li); });
      $('nstep').textContent = ((s.steps && s.steps.total) || 0) + ' adım'; $('nostep').hidden = steps.length > 0;
      question(asking ? s.questions[0] : null);
      if (!s.final) live = true;
      if (s.final && !done) {
        done = true; frame();
        // Opened after the end (a link kept from before): the page stays, the button is there.
        if (live && cfg.reportUrl) setTimeout(() => { location.replace(cfg.reportUrl); }, cfg.leaveMs);
      }
    } catch { /* yoksay */ }
  }
  function tick() {
    const conn = $('conn'), fresh = $('fresh');
    if (capturedAt) { const sec = Math.max(0, Math.round((Date.now() - Date.parse(capturedAt)) / 1000)); fresh.textContent = done ? 'son kare' : 'canlı · ' + (sec < 90 ? sec + ' sn' : Math.round(sec / 60) + ' dk') + ' önce'; conn.classList.toggle('on', !done && sec < 30); }
    else fresh.textContent = done ? 'kare yok' : 'kare bekleniyor';
    if (startedAt) $('time').textContent = 'Başlangıç ' + clock(startedAt).slice(0, 5) + ' · ' + span((finishedAt ? Date.parse(finishedAt) : Date.now()) - Date.parse(startedAt));
  }
  frame(); status();
  const f = setInterval(() => { if (done) clearInterval(f); else if (!document.hidden) frame(); }, cfg.intervalMs);
  const s = setInterval(() => { if (done) clearInterval(s); else if (!document.hidden) status(); }, 3000);
  setInterval(tick, 1000);
})();
`;

export function renderWatchPage(input: WatchPageInput): { html: string; nonce: string } {
  const nonce = randomBytes(16).toString('base64');
  const cfg = JSON.stringify({
    frameUrl: input.frameUrl,
    statusUrl: input.statusUrl,
    answerUrl: input.answerUrl,
    reportUrl: input.reportUrl,
    leaveMs: 2500,
    intervalMs: input.intervalMs,
  }).replace(/</g, '\\u003c');
  const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Canlı izleme · ${esc(input.title)}</title><style>${STYLE}</style></head><body>
<div class="page">
<header>
  <div class="head-text">
    <p class="crumb">JARQA Studio / koşular / <b>${esc(input.runId.slice(0, 8))}</b></p>
    <h1>${esc(input.title)}</h1>
    <div class="meta"><span id="state" class="pill"><i></i><span id="statetext">—</span></span><span id="env" hidden></span><span id="time"></span><span id="agent" hidden></span></div>
  </div>
  <a class="btn" href="${esc(input.reportUrl)}">Raporu aç</a>
</header>
<section class="band" id="band" hidden aria-live="polite">
  <b>Test sizden yanıt bekliyor</b>
  <p id="qtext"></p>
  <form id="qform" autocomplete="off"><div class="items" id="qitems"></div><button id="qsend" class="btn primary" type="submit">Gönder</button></form>
  <p class="hint" id="qhint" role="status"></p>
</section>
<div class="cols">
  <div class="main">
    <section class="card" aria-label="Canlı ekran">
      <div class="chrome"><span class="dots"><span></span><span></span><span></span></span><span class="url" id="target"></span><span class="conn" id="conn"><i></i><span id="fresh">kare bekleniyor</span></span></div>
      <div class="frame" id="framebox"><img id="frame" alt="Koşunun son ekran karesi" hidden><p id="empty">Kare bekleniyor…</p></div>
      <div class="now"><p class="kicker">Ajan şu an</p><p id="what">—</p><p id="case"></p></div>
    </section>
  </div>
  <aside class="side">
    <section class="card" aria-label="Senaryolar">
      <div class="head-row"><h2>Senaryolar</h2><span class="count" id="ncase"></span></div>
      <div class="tally"><div class="p"><b id="np">0</b><span>geçti</span></div><div class="f"><b id="nf">0</b><span>kaldı</span></div><div><b id="nb">0</b><span>engelli</span></div><div><b id="no">0</b><span>sürüyor</span></div></div>
      <ul class="cases" id="cases"></ul><p class="none" id="nocase">Henüz senaryo açılmadı.</p>
    </section>
    <section class="card" aria-label="Son adımlar">
      <div class="head-row"><h2>Son adımlar</h2><span class="count" id="nstep"></span></div>
      <ol class="steps" id="steps"></ol><p class="none" id="nostep">Henüz adım yok.</p>
    </section>
  </aside>
</div>
<p class="foot">Bağlantı yalnız bu koşuyu gösterir ve sürelidir.</p>
</div>
<script type="application/json" id="cfg">${cfg}</script>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
  return { html, nonce };
}
