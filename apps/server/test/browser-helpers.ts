/**
 * Tarayıcı motoru testlerinin ortak düzeneği: iki yerel köken (`app` izinli, `other` izinsiz),
 * satır içi HTML sayfaları ve oturum açma yardımcıları. Sahte veri yalnız burada yaşar.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DEFAULT_BROWSER_CONFIG } from '@studio/contracts';
import type { BrowserConfig } from '@studio/contracts';

import { createBrowserEngine } from '../src/execution/browser/index.ts';
import { isInternalAddress } from '../src/execution/policy.ts';
import type {
  BrowserEngine,
  BrowserSession,
  CallOptions,
  OriginPolicy,
} from '../src/execution/ports.ts';

export interface TestSite {
  origin: string;
  /** Sunucuya ulaşan istekler: `GET /yol`. */
  hits: string[];
  close(): Promise<void>;
}

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

async function startSite(handler: Handler): Promise<TestSite> {
  const hits: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    hits.push(`${req.method} ${url.pathname}`);
    if (handler(req, res, url)) return;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('yok');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>${title}</title>` +
  `<meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${body}</body></html>`;

function pages(other: string, app: string): Record<string, string> {
  const appPort = new URL(app).port;
  return {
    // Site dışı (localhost ≠ 127.0.0.1) alt çerçeve: Chromium bunu ayrı süreçte açmak ister.
    '/frame-host': page(
      'Çerçeve',
      `<h1>Çerçeve</h1>
      <iframe title="Aynı köken" src="/frame-inner" width="300" height="60"></iframe>
      <iframe title="Site dışı" src="http://localhost:${appPort}/frame-inner" width="300" height="60"></iframe>`,
    ),
    '/frame-inner': page(
      'İç',
      `<p id="out">bekliyor</p>
      <script>
        fetch('/frame-data').then((ok) => fetch('/redirect-api').then(
          (r) => { document.getElementById('out').textContent = 'veri ' + ok.status + ', yönlendirme ' + r.status; },
          () => { document.getElementById('out').textContent = 'veri ' + ok.status + ', yönlendirme engellendi'; },
        ));
      </script>`,
    ),
    '/regex': page('Desen', `<h1>Desen</h1><p id="long">${'a'.repeat(60)}!</p><p id="empty"></p>`),
    '/multi': page(
      'Çoklu',
      `<h1>Çoklu indirme</h1><button id="all">Hepsini indir</button><button id="big">Büyük indir</button>
      <script>
        const get = (href) => { const a = document.createElement('a'); a.href = href; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); };
        document.getElementById('all').onclick = () => { for (let i = 0; i < 8; i++) get('/report.csv?i=' + i); };
        document.getElementById('big').onclick = () => get('/big.bin');
      </script>`,
    ),
    '/login': page(
      'Giriş',
      `<h1>Giriş</h1>
      <form id="f" novalidate>
        <label for="email">E-posta</label>
        <input id="email" name="email" type="email" required maxlength="50" aria-describedby="email-hint">
        <span id="email-hint" hidden>Geçerli bir e-posta yaz</span>
        <label for="pw">Parola</label>
        <input id="pw" name="password" type="password" required minlength="4">
        <button type="submit">Giriş yap</button>
      </form>
      <div id="error" aria-live="polite"></div>
      <script>
        const f = document.getElementById('f');
        f.addEventListener('submit', async (event) => {
          event.preventDefault();
          const email = document.getElementById('email');
          const hint = document.getElementById('email-hint');
          const error = document.getElementById('error');
          if (!email.value.includes('@')) {
            email.setAttribute('aria-invalid', 'true');
            hint.hidden = false;
            return;
          }
          email.removeAttribute('aria-invalid');
          hint.hidden = true;
          const res = await fetch('/api/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: email.value, password: document.getElementById('pw').value }),
          });
          if (res.ok) location.href = '/list';
          else error.textContent = 'E-posta ya da parola hatalı';
        });
      </script>`,
    ),
    '/list': page(
      'Ürünler',
      `<h1>Ürünler</h1>
      <nav aria-label="Ana"><a href="/login">Çıkış</a></nav>
      <input placeholder="Ara" id="q">
      <p id="result"></p>
      <button data-testid="add" id="add">Ekle</button>
      <button disabled>Kaydet</button>
      <button id="fav" aria-pressed="false">Favori</button>
      <label><input type="checkbox" id="stock"> Stokta</label>
      <label for="sort">Sıralama</label>
      <select id="sort"><option value="name">Ada göre</option><option value="price">Fiyata göre</option></select>
      <p id="sorted">name</p>
      <ul id="items" aria-label="Ürün listesi">
        <li>Kalem <button>Sil</button></li>
        <li>Defter <button>Sil</button></li>
        <li>Silgi <button>Sil</button></li>
      </ul>
      <section aria-label="Arşiv"><ul><li>Eski kalem <button>Geri al</button></li></ul></section>
      <div id="tip" tabindex="0">İpucu alanı</div>
      <p id="tip-out"></p>
      <p id="ghost" style="display:none">Görünmez metin</p>
      <button id="ghost-button" style="display:none">Gizli düğme</button>
      <script>
        const items = document.getElementById('items');
        items.addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') e.target.parentElement.remove(); });
        let n = 0;
        document.getElementById('add').addEventListener('click', () => {
          n += 1;
          const li = document.createElement('li');
          li.innerHTML = 'Yeni ' + n + ' <button>Sil</button>';
          items.appendChild(li);
        });
        const fav = document.getElementById('fav');
        fav.addEventListener('click', () => fav.setAttribute('aria-pressed', fav.getAttribute('aria-pressed') === 'true' ? 'false' : 'true'));
        document.getElementById('sort').addEventListener('change', (e) => { document.getElementById('sorted').textContent = e.target.value; });
        document.getElementById('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('result').textContent = 'Aranan: ' + e.target.value; });
        document.getElementById('tip').addEventListener('mouseenter', () => { document.getElementById('tip-out').textContent = 'İpucu açık'; });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.getElementById('result').textContent = 'Kapatıldı'; });
      </script>`,
    ),
    '/dialog': page(
      'İletişim',
      `<h1>İletişim kutuları</h1>
      <button id="a">Uyar</button><button id="c">Onayla</button><button id="p">Sor</button>
      <p id="out">-</p>
      <script>
        const out = document.getElementById('out');
        document.getElementById('a').onclick = () => { alert('Merhaba'); out.textContent = 'uyarı kapandı'; };
        document.getElementById('c').onclick = () => { out.textContent = confirm('Emin misin?') ? 'evet' : 'hayır'; };
        document.getElementById('p').onclick = () => { out.textContent = 'yanıt: ' + prompt('Adın ne?'); };
      </script>`,
    ),
    '/files': page(
      'Dosyalar',
      `<h1>Dosyalar</h1>
      <a href="/report.csv">Rapor indir</a>
      <label for="up">Dosya</label><input id="up" type="file">
      <p id="info">-</p>
      <script>
        document.getElementById('up').addEventListener('change', async (e) => {
          const file = e.target.files[0];
          document.getElementById('info').textContent = file.name + ' | ' + (await file.text());
        });
      </script>`,
    ),
    '/net': page(
      'Ağ',
      `<h1>Ağ</h1>
      <button id="post">Gönder</button>
      <button id="ext">Dış istek</button>
      <button id="break">Kır</button>
      <button id="ws">Soket aç</button>
      <button id="drop">Kopar</button>
      <a href="${other}/">Dış bağlantı</a>
      <a href="/redirect-out">Yönlendiren bağlantı</a>
      <img alt="Dış görsel" src="${other}/pixel.png" width="1" height="1">
      <form method="post" action="/api/form"><input name="x" value="1" aria-label="X"><button>Formu gönder</button></form>
      <p id="out">-</p>
      <script>
        const out = document.getElementById('out');
        document.getElementById('post').onclick = async () => {
          try { const r = await fetch('/api/items', { method: 'POST', body: '{}' }); out.textContent = 'durum ' + r.status; }
          catch { out.textContent = 'gönderilemedi'; }
        };
        document.getElementById('ext').onclick = async () => {
          try { const r = await fetch('${other}/api/data'); out.textContent = 'dış durum ' + r.status; }
          catch { out.textContent = 'dış istek başarısız'; }
        };
        document.getElementById('break').onclick = async () => {
          console.error('patladı: sepet boş');
          console.warn('dikkat');
          console.log('bilgi satırı');
          const r = await fetch('/api/missing');
          out.textContent = 'kırık ' + r.status;
        };
        document.getElementById('drop').onclick = async () => {
          try { await fetch('/drop'); out.textContent = 'kopmadı'; }
          catch { out.textContent = 'bağlantı koptu'; }
        };
        document.getElementById('ws').onclick = () => {
          const ws = new WebSocket('${other.replace('http', 'ws')}/socket');
          ws.onerror = () => { out.textContent = 'soket hatası'; };
          ws.onclose = () => { out.textContent = 'soket kapandı'; };
          ws.onopen = () => { out.textContent = 'soket açıldı'; };
        };
      </script>`,
    ),
    '/popup': page(
      'Sekmeler',
      `<h1>Sekmeler</h1><a href="/list" target="_blank">Yeni sekme</a>
      <button id="many">Çok sekme</button>
      <script>document.getElementById('many').onclick = () => { for (let i = 0; i < 6; i++) window.open('/dialog'); };</script>`,
    ),
    '/slow': page(
      'Yavaş',
      `<h1>Yavaş</h1>
      <button id="go">Başlat</button>
      <button id="late" disabled>Geç etkin</button>
      <button id="never" disabled>Hiç etkin değil</button>
      <div id="cover-wrap" style="position:relative;width:200px;height:40px">
        <button id="covered" style="position:absolute;inset:0">Örtülü</button>
        <div style="position:absolute;inset:0;background:#fff">örtü</div>
      </div>
      <p id="state">bekliyor</p>
      <div role="alert" id="alert"></div>
      <script>
        document.getElementById('go').onclick = () => {
          setTimeout(() => { document.getElementById('state').textContent = 'hazır'; document.getElementById('late').disabled = false; }, 400);
          setTimeout(() => { document.getElementById('alert').textContent = 'İşlem tamamlandı'; }, 50);
        };
        document.getElementById('late').onclick = () => { document.getElementById('state').textContent = 'geç tıklandı'; };
      </script>`,
    ),
    '/long': page(
      'Uzun',
      `<h1>Uzun sayfa</h1>
      <p id="pos" style="position:fixed;top:0;right:0">y=0</p>
      <div id="box" style="height:100px;overflow:auto;border:1px solid" aria-label="Kutu" role="region" tabindex="0"><div style="height:1000px">içerik</div><p>Kutu dibi</p></div>
      <p id="boxpos">kutu=0</p>
      <div style="height:3000px"></div>
      <button id="deep">Dipteki düğme</button>
      <script>
        addEventListener('scroll', () => { document.getElementById('pos').textContent = 'y=' + (scrollY > 0 ? 'aşağı' : '0'); });
        const box = document.getElementById('box');
        box.addEventListener('scroll', () => { document.getElementById('boxpos').textContent = 'kutu=' + (box.scrollTop > 0 ? 'aşağı' : '0'); });
      </script>`,
    ),
    '/device': page(
      'Cihaz',
      `<h1>Cihaz</h1><p id="ua"></p><p id="w"></p><p id="touch"></p><p id="dpr"></p>
      <script>
        document.getElementById('ua').textContent = navigator.userAgent;
        document.getElementById('w').textContent = 'genişlik=' + innerWidth;
        document.getElementById('touch').textContent = 'dokunmatik=' + (navigator.maxTouchPoints > 0);
        document.getElementById('dpr').textContent = 'oran=' + (devicePixelRatio > 1 ? 'yüksek' : 'bir');
      </script>`,
    ),
    '/store': page(
      'Depo',
      `<h1>Depo</h1><p id="who"></p>
      <script>
        const v = new URLSearchParams(location.search).get('set');
        if (v) { document.cookie = 'sid=' + v + '; path=/'; localStorage.setItem('who', v); }
        document.getElementById('who').textContent = 'çerez=' + (document.cookie || 'yok') + ' depo=' + (localStorage.getItem('who') || 'yok');
      </script>`,
    ),
    '/echo': page(
      'Yankı',
      `<h1>Yankı</h1><p id="q"></p><label for="t">Not</label><input id="t" name="note">
      <p id="typed"></p>
      <script>
        document.getElementById('q').textContent = 'sorgu: ' + location.search;
        document.getElementById('t').addEventListener('input', (e) => {
          document.getElementById('typed').textContent = 'yazılan: ' + e.target.value;
          console.warn('yazıldı ' + e.target.value);
        });
      </script>`,
    ),
    '/ticker': page(
      'Sayaç',
      `<h1 id="n" style="font-size:80px">0</h1>
      <script>let i = 0; setInterval(() => { i += 1; document.getElementById('n').textContent = String(i); document.body.style.background = i % 2 ? '#fdd' : '#ddf'; }, 100);</script>`,
    ),
  };
}

export interface TestSites {
  app: TestSite;
  other: TestSite;
  close(): Promise<void>;
}

export async function startSites(): Promise<TestSites> {
  const other = await startSite((req, res, url) => {
    if (url.pathname === '/pixel.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
          'base64',
        ),
      );
      return true;
    }
    if (url.pathname === '/api/data') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      res.end('{"ok":true}');
      return true;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Dış site', '<h1>Dış site</h1>'));
      return true;
    }
    return false;
  });

  let html: Record<string, string> = {};
  const app = await startSite((req, res, url) => {
    const body = html[url.pathname];
    if (req.method === 'GET' && body !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
      return true;
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
      req.on('end', () => {
        const ok = (JSON.parse(raw) as { password?: string }).password === 'dogru-parola';
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
      return true;
    }
    if (url.pathname === '/api/items' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"id":1}');
      return true;
    }
    if (url.pathname === '/api/form' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Gönderildi', '<h1>Form alındı</h1>'));
      return true;
    }
    if (url.pathname === '/report.csv') {
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="rapor.csv"',
      });
      res.end('ad,adet\nkalem,3\n');
      return true;
    }
    if (url.pathname === '/frame-data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return true;
    }
    if (url.pathname === '/redirect-api') {
      res.writeHead(302, { location: `${other.origin}/api/data` });
      res.end();
      return true;
    }
    if (url.pathname === '/big.bin') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="buyuk.bin"',
      });
      res.end(Buffer.alloc(600_000, 7));
      return true;
    }
    if (url.pathname === '/redirect-out') {
      res.writeHead(302, { location: `${other.origin}/` });
      res.end();
      return true;
    }
    // Hiç yanıt vermeyen adres: iptal ve kapanış testleri için.
    if (url.pathname === '/hang') return true;
    if (url.pathname === '/drop') {
      req.socket.destroy();
      return true;
    }
    return false;
  });
  html = pages(other.origin, app.origin);

  return {
    app,
    other,
    close: async () => {
      await app.close();
      await other.close();
    },
  };
}

export function policyFor(sites: TestSites, allowWrites = true): OriginPolicy {
  const allows = (url: string): boolean => {
    try {
      return new URL(url).origin === sites.app.origin;
    } catch {
      return false;
    }
  };
  return {
    allows,
    // The production rule (G-04): sub-resources from foreign origins, never internal addresses.
    allowsStatic: (url) => allows(url) || !isInternalAddress(url),
    allowWrites,
    baseUrl: sites.app.origin,
  };
}

/** Test kasası: `{{secret:AD}}` başvurularını çözer; bilinmeyen ad hata verir. */
export function callOptions(
  secrets: Record<string, string> = {},
  extra: Partial<CallOptions> = {},
): CallOptions {
  return {
    signal: new AbortController().signal,
    resolve: (text) =>
      text.replace(/\{\{secret:([^{}]+)\}\}/g, (_all, name: string) => {
        const value = secrets[name];
        if (value === undefined) throw new Error(`Bilinmeyen sır: ${name}`);
        return value;
      }),
    ...extra,
  };
}

export interface Harness {
  sites: TestSites;
  engine: BrowserEngine;
  workDir: string;
  /** Yeni oturum; `stop()` hepsini kapatır. */
  session(options?: {
    config?: Partial<BrowserConfig>;
    allowWrites?: boolean;
    /** Verilirse `policyFor` yerine kullanılır. */
    policy?: OriginPolicy;
    storageState?: unknown;
  }): Promise<BrowserSession>;
  stop(): Promise<void>;
}

export async function startHarness(
  engineOptions: Parameters<typeof createBrowserEngine>[0] = {},
): Promise<Harness> {
  const sites = await startSites();
  const engine = createBrowserEngine(engineOptions);
  const workDir = mkdtempSync(path.join(tmpdir(), 'studio-browser-'));
  let counter = 0;
  return {
    sites,
    engine,
    workDir,
    session: (options = {}) => {
      counter += 1;
      return engine.createSession({
        runId: `run-${counter}`,
        config: { ...DEFAULT_BROWSER_CONFIG, trace: false, ...options.config },
        policy: options.policy ?? policyFor(sites, options.allowWrites ?? true),
        workDir: path.join(workDir, `run-${counter}`),
        ...(options.storageState !== undefined ? { storageState: options.storageState } : {}),
      });
    },
    stop: async () => {
      await engine.shutdown();
      await sites.close();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

export const role = (name: string, accessibleName?: string, exact?: boolean) => ({
  locator: {
    role: name,
    ...(accessibleName !== undefined ? { name: accessibleName } : {}),
    ...(exact !== undefined ? { exact } : {}),
  },
});
export const css = (selector: string) => ({ locator: { css: selector } });

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}
