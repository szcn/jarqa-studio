/**
 * Soru kartı: koşan testin kullanıcıya sorduğu soruyu sohbetin içinde gösteren MCP Apps görünümü
 * (uzantı `io.modelcontextprotocol/ui`, şartname 2026-01-26). Kullanıcı yanıtı karta yazar; kart
 * onu `tools/call` ile yalnız görünümlere açık `submit_answer` aracına iletir. Yanıt, istemcideki
 * modelin yazdığı bir araç çağrısından geçmez.
 *
 * Tek dosya, dış kaynak yok: görünüm ağ isteği atmaz, yalnız ana pencereyle JSON-RPC konuşur.
 */
export const QUESTION_CARD_URI = 'ui://jarqa-studio/soru-karti.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const UI_PROTOCOL_VERSION = '2026-01-26';

export const CARD_STYLE = `
:root{color-scheme:light dark;--bg:var(--color-background-primary,#fff);--fg:var(--color-text-primary,#16181d);--mut:var(--color-text-secondary,#5b6472);--line:var(--color-border-primary,#d9dde3);--acc:#0b5fff;--err:#b42318;--ok:#1a7f37;--field:var(--color-background-secondary,#f6f7f9)}
@media (prefers-color-scheme:dark){:root{--bg:var(--color-background-primary,#1a1d24);--fg:var(--color-text-primary,#eceef2);--mut:var(--color-text-secondary,#9aa3b2);--line:var(--color-border-primary,#2c313b);--acc:#6ea0ff;--err:#ff8a80;--ok:#5bd17a;--field:var(--color-background-secondary,#111318)}}
:root[data-theme="dark"]{--bg:var(--color-background-primary,#1a1d24);--fg:var(--color-text-primary,#eceef2);--mut:var(--color-text-secondary,#9aa3b2);--line:var(--color-border-primary,#2c313b);--acc:#6ea0ff;--err:#ff8a80;--ok:#5bd17a;--field:var(--color-background-secondary,#111318)}
:root[data-theme="light"]{--bg:var(--color-background-primary,#fff);--fg:var(--color-text-primary,#16181d);--mut:var(--color-text-secondary,#5b6472);--line:var(--color-border-primary,#d9dde3);--acc:#0b5fff;--err:#b42318;--ok:#1a7f37;--field:var(--color-background-secondary,#f6f7f9)}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--bg);color:var(--fg);font:15px/1.5 var(--font-sans,system-ui,-apple-system,"Segoe UI",sans-serif);padding:16px}
h1{font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--mut);margin:0 0 6px}
#q{margin:0 0 14px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:16px}
form{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end}
#items{flex:1 1 12rem;min-width:0;display:flex;flex-direction:column;gap:12px}
.item{display:flex;flex-direction:column;gap:6px;min-width:0}.item input{flex:none;width:100%}
.lbl{white-space:pre-wrap;overflow-wrap:anywhere}.opts{display:flex;gap:8px;flex-wrap:wrap}
button[aria-pressed=true]{border-color:var(--acc);box-shadow:inset 0 0 0 1px var(--acc)}
input{flex:1 1 12rem;min-width:0;font:inherit;font-size:17px;letter-spacing:.06em;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--field);color:var(--fg)}
button{font:inherit;font-weight:600;padding:10px 16px;border:1px solid transparent;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer}
button.alt{background:transparent;color:var(--fg);border-color:var(--line)}
button:disabled,input:disabled{opacity:.55;cursor:default}
#opts{display:flex;gap:8px;flex-wrap:wrap}
#note{margin:12px 0 0;color:var(--mut);font-size:13px;min-height:1.4em}
#note.err{color:var(--err)}#note.ok{color:var(--ok)}
[hidden]{display:none!important}
`;

/** Görünümün betiği. Ana pencereyle JSON-RPC 2.0 (postMessage) konuşur. */
const SCRIPT = `
(() => {
  const $ = (id) => document.getElementById(id);
  const pending = new Map(); let nextId = 1; let q = null; let sent = false;
  const post = (msg) => window.parent.postMessage(msg, '*');
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++; pending.set(id, { resolve, reject });
    post({ jsonrpc: '2.0', id, method, params });
  });
  const notify = (method, params) => post({ jsonrpc: '2.0', method, params: params || {} });
  const LABEL = { allow: 'İzin ver', allow_read_only: 'Yalnız okuma izni ver', deny: 'Reddet' };

  function theme(ctx) {
    if (!ctx) return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') document.documentElement.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars) for (const k of Object.keys(vars)) if (/^--[a-z0-9-]+$/.test(k) && typeof vars[k] === 'string') document.documentElement.style.setProperty(k, vars[k]);
  }
  function note(text, kind) { const n = $('note'); n.textContent = text || ''; n.className = kind || ''; }
  function lock(on) { for (const el of document.querySelectorAll('input,button')) el.disabled = on; }

  /* Bir sorunun BÜTÜN maddeleri tek formda gösterilir ve tek çağrıyla gönderilir (Studio kısmi yanıt kabul etmez). */
  let fields = [];
  function render(data) {
    if (!data || !data.questionId || sent) return;
    q = data;
    const items = Array.isArray(data.items) && data.items.length > 0 ? data.items : [data];
    q.items = items;
    const single = items.length === 1;
    $('q').textContent = single ? (items[0].text || 'Test sizden bir yanıt bekliyor.') : 'Bu sorunun ' + items.length + ' maddesi var; hepsini yanıtlayıp birlikte gönderin.';
    const opts = $('opts'), box = $('items'); opts.textContent = ''; box.textContent = ''; fields = [];
    const first = Array.isArray(items[0].answerValues) ? items[0].answerValues : [];
    // Tek maddeli, tek seçimli soruda düğmeye basmak yanıtı gönderir.
    const instant = single && first.length > 0 && !items[0].multiple;
    $('form').hidden = instant; opts.hidden = !instant;
    if (instant) {
      first.forEach((v, i) => {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = LABEL[v] || v;
        if (i > 0) b.className = 'alt';
        b.addEventListener('click', () => submit([{ itemId: items[0].itemId, value: v }])); opts.appendChild(b);
      });
    } else {
      for (const it of items) {
        const row = document.createElement('div'); row.className = 'item';
        if (!single) { const l = document.createElement('span'); l.className = 'lbl'; l.textContent = it.text || 'Yanıt'; row.appendChild(l); }
        const values = Array.isArray(it.answerValues) ? it.answerValues : [];
        if (values.length > 0) {
          const group = document.createElement('div'); group.className = 'opts'; const picked = new Set();
          values.forEach((v, k) => {
            const b = document.createElement('button'); b.type = 'button'; b.className = 'alt'; b.textContent = LABEL[v] || v; b.setAttribute('aria-pressed', 'false');
            b.addEventListener('click', () => {
              if (it.multiple) { if (picked.has(v)) picked.delete(v); else picked.add(v); } else { picked.clear(); picked.add(v); }
              Array.from(group.children).forEach((n, j) => n.setAttribute('aria-pressed', String(picked.has(values[j]))));
            });
            group.appendChild(b);
          });
          row.appendChild(group);
          fields.push({ item: it, get: () => it.multiple ? { itemId: it.itemId, values: Array.from(picked) } : { itemId: it.itemId, value: Array.from(picked)[0] || '' }, clear: () => {} });
        } else {
          const input = document.createElement('input'); input.type = it.secret ? 'password' : 'text'; input.maxLength = 4000;
          input.setAttribute('autocapitalize', 'off'); input.spellcheck = false; input.setAttribute('aria-label', it.text || 'Yanıt');
          if (single) input.id = 'value';
          if (it.secret) { input.autocomplete = 'one-time-code'; if (single) input.placeholder = 'Kod'; }
          row.appendChild(input);
          fields.push({ item: it, input, get: () => ({ itemId: it.itemId, value: input.value.trim() }), clear: () => { input.value = ''; } });
        }
        box.appendChild(row);
      }
    }
    if (data.status && data.status !== 'open') { lock(true); note('Bu soru artık açık değil.', 'err'); return; }
    note(data.waiting === false ? 'Test artık beklemiyor; yanıtınız testi yeniden başlatabilir.' : (items.some((it) => it.secret) ? 'Değer doğrudan test aracına gider.' : ''), '');
    const focus = fields.find((f) => f.input); if (focus) focus.input.focus();
  }

  // Kartın gerçekten açıldığı sunucuya bildirilir: kart göstermeyen istemcide (terminal) model
  // soruyu sohbette sormaya böyle yönlendirilir.
  let told = false;
  function opened() {
    if (!q || told) return; told = true;
    for (const it of q.items) request('tools/call', { name: 'card_opened', arguments: { questionId: q.questionId, itemId: it.itemId } }).catch(() => {});
  }

  async function submit(answers) {
    if (!q || sent) return;
    const missing = q.items.filter((it) => { const a = answers.find((x) => x.itemId === it.itemId); return !a || !(a.values ? a.values.length > 0 : a.value); });
    if (missing.length > 0) { note(q.items.length === 1 ? 'Yanıtı yazıp gönderin.' : 'Yanıtlanmayan madde: ' + missing.map((it) => it.text || it.itemId).join(' · '), 'err'); return; }
    lock(true); note('Gönderiliyor…', '');
    try {
      // Tek maddeli soruda eski biçim; çok maddelide bütün maddeler tek çağrıda.
      const args = q.items.length === 1 && answers[0].values === undefined
        ? { questionId: q.questionId, itemId: answers[0].itemId, value: answers[0].value }
        : { questionId: q.questionId, answers };
      const res = await request('tools/call', { name: 'submit_answer', arguments: args });
      if (res && res.isError) {
        const text = (res.content || []).map((c) => c.text || '').join(' ').trim();
        lock(false); note(text || 'Yanıt iletilemedi.', 'err'); return;
      }
      sent = true; for (const f of fields) f.clear();
      note('Yanıt iletildi; test sürüyor.', 'ok');
      // Modele yalnız yanıtlandığı bilgisi gider; değer gitmez.
      request('ui/update-model-context', { content: [{ type: 'text', text: 'Kullanıcı testin sorusunu sohbetteki karttan yanıtladı (soru ' + q.questionId + '). Yanıt doğrudan Studio’ya iletildi; kullanıcıdan yeniden isteme, get_run_status ile izlemeyi sürdür.' }] }).catch(() => {});
    } catch (err) {
      lock(false); note('Yanıt iletilemedi: ' + ((err && err.message) || 'bilinmeyen hata'), 'err');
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
    if (m.method === 'ui/notifications/tool-result') { render(m.params && m.params.structuredContent); opened(); }
    else if (m.method === 'ui/notifications/host-context-changed') theme(m.params);
    else if (m.method === 'ui/notifications/tool-cancelled') note('Araç çağrısı iptal edildi.', 'err');
    else if (m.id !== undefined) post({ jsonrpc: '2.0', id: m.id, result: {} }); // ui/resource-teardown, ping
  });

  $('form').addEventListener('submit', (ev) => { ev.preventDefault(); submit(fields.map((f) => f.get())); });

  const size = () => notify('ui/notifications/size-changed', { width: Math.ceil(document.documentElement.scrollWidth), height: Math.ceil(document.documentElement.scrollHeight) });
  request('ui/initialize', { appInfo: { name: 'jarqa-studio-soru-karti', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '${UI_PROTOCOL_VERSION}' })
    .then((res) => {
      theme(res && res.hostContext); notify('ui/notifications/initialized'); size();
      // Boyut bildirimi el sıkışmadan önce gitmez.
      if (typeof ResizeObserver === 'function') new ResizeObserver(size).observe(document.documentElement);
    })
    .catch(() => note('Sohbet penceresiyle bağlantı kurulamadı.', 'err'));
})();
`;

export const QUESTION_CARD_HTML = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test sorusu</title><style>${CARD_STYLE}</style></head>
<body>
<h1>Test sizden yanıt bekliyor</h1>
<p id="q">Soru yükleniyor…</p>
<form id="form" autocomplete="off"><div id="items"></div><button type="submit">Gönder</button></form>
<div id="opts" hidden></div>
<p id="note" role="status"></p>
<script>${SCRIPT}</script>
</body></html>`;
