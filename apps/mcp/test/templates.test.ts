/**
 * Şablon araçları, send_message ve sunucu açıklaması: sahte bir Studio'ya karşı. Sınanan şey,
 * test metninin istemciden değil dosyadan gelmesi ve Studio'ya olduğu gibi gitmesidir.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_INSTRUCTIONS, createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { listTemplates, renderTemplate, TemplateError } from '../src/templates.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const BODY =
  'MODUL {{modul}} için ekranlar: {{rotalar}}.\nGiriş: {{secret:panel_kullanici}}. Dışa etkili işlemler SERBEST: ilkini gerçekten yap.\n{{modul}} bitince raporla.';

let dir = '';
let studio: Server;
let mcp: Server;
let base = '';
const posted: Array<{ path: string; body: Json }> = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'mcp-sablon-'));
  writeFileSync(path.join(dir, 'panel-modul.md'), `# Panel modül testi\n\n${BODY}\n`);
  writeFileSync(path.join(dir, 'duz.md'), 'Boşluksuz metin.');
  writeFileSync(path.join(dir, 'Gecersiz_Ad.md'), 'listede olmaz');
  writeFileSync(path.join(dir, 'not.txt'), 'listede olmaz');
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        posted.push({ path: url.pathname, body: JSON.parse(raw) });
        if (url.pathname === '/api/conversations')
          return json({ conversation: { id: 'conv-9' } }, 202);
        return json({ userMessage: { id: 'msg-7' } }, 202);
      });
      return;
    }
    if (url.pathname === '/api/test-runs')
      return json({ items: [{ id: 'run-9', conversationId: 'conv-9', createdAt: 'x' }] });
    json({ error: { message: 'yok' } }, 404);
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  mcp = createServer(
    createApp({
      studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
      token: TOKEN,
      timeoutMs: 5000,
      publicBase: 'https://rapor.ornek.invalid',
      linkTtlSec: 3600,
      mediaTtlSec: 3600,
      templatesDir: dir,
      instructions: 'Kurulum notu: yalnız deneme ortamı.',
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
  rmSync(dir, { recursive: true, force: true });
});

async function rpc(method: string, params: object): Promise<Json> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(line ? line[1]! : raw).result;
}
const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
const data = (result: Json): Json => JSON.parse(result.content[0].text);

describe('şablon dosyaları', () => {
  it('yalnız geçerli adlı .md dosyaları listelenir; başlık ve boşluklar çıkarılır', () => {
    const all = listTemplates(dir);
    expect(all.map((t) => t.name)).toEqual(['duz', 'panel-modul']);
    expect(all[1]).toMatchObject({ title: 'Panel modül testi', params: ['modul', 'rotalar'] });
    expect(all[1]!.body).toBe(BODY);
    expect(listTemplates(undefined)).toEqual([]);
    expect(listTemplates(path.join(dir, 'yok'))).toEqual([]);
  });

  it('eksik, fazla, boş ve {{ içeren değer reddedilir', () => {
    const t = listTemplates(dir)[1]!;
    expect(() => renderTemplate(t, { modul: 'a' })).toThrow(TemplateError);
    expect(() => renderTemplate(t, { modul: 'a', rotalar: '/a', baska: 'x' })).toThrow(/baska/);
    expect(() => renderTemplate(t, { modul: '', rotalar: '/a' })).toThrow(TemplateError);
    expect(() => renderTemplate(t, { modul: '{{secret:x}}', rotalar: '/a' })).toThrow(/içeremez/);
  });
});

describe('araçlar', () => {
  it('list_test_templates metni döndürmez', async () => {
    const d = data(await call('list_test_templates', {}));
    expect(d.items).toEqual([
      { name: 'duz', title: 'duz', params: [] },
      { name: 'panel-modul', title: 'Panel modül testi', params: ['modul', 'rotalar'] },
    ]);
  });

  it('run_test_template: Studio’ya giden metin dosyadaki metindir, yalnız boşluklar dolar', async () => {
    posted.length = 0;
    const d = data(
      await call('run_test_template', {
        template: 'panel-modul',
        environment: 'deneme ortamı',
        params: { modul: 'coupon', rotalar: '/coupon, /coupon/new' },
      }),
    );
    expect(d).toMatchObject({ conversationId: 'conv-9', runId: 'run-9', template: 'panel-modul' });
    expect(d.text).toBeUndefined();
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe('/api/conversations');
    expect(posted[0]!.body.text).toBe(
      `${BODY.replaceAll('{{modul}}', 'coupon').replace('{{rotalar}}', '/coupon, /coupon/new')} — deneme ortamı ortamında koş.`,
    );
    // Gizli girdi başvurusu boşluk sayılmaz, aynen gider.
    expect(posted[0]!.body.text).toContain('{{secret:panel_kullanici}}');
  });

  it('ortam verilmediyse sorulmaz ve metne eklenmez: Studio işe göre seçer', async () => {
    const sent = async (name: string, args: object) => {
      posted.length = 0;
      data(await call(name, args));
      return posted.find((request) => request.path === '/api/conversations')!.body.text;
    };
    expect(await sent('run_jira_test', { jira_key: 'abc-12' })).toBe(
      'ABC-12 işini oku ve test et.',
    );
    expect(
      await sent('run_jira_test', { jira_key: 'ABC-12', environment: ' ', role: 'admin' }),
    ).toBe('ABC-12 işini oku ve test et. admin hesabıyla.');
    expect(await sent('run_jira_test', { jira_key: 'ABC-12', environment: 'deneme' })).toBe(
      'ABC-12 işini oku ve deneme ortamında test et.',
    );
    expect(await sent('run_test', { criterion: 'Giriş açılır' })).toBe('Giriş açılır');
    expect(await sent('run_test', { criterion: 'Giriş açılır', role: 'bayi' })).toBe(
      'Giriş açılır — bayi hesabıyla koş.',
    );
    expect(
      await sent('run_test_template', {
        template: 'panel-modul',
        params: { modul: 'coupon', rotalar: '/coupon' },
      }),
    ).toBe(BODY.replaceAll('{{modul}}', 'coupon').replace('{{rotalar}}', '/coupon'));
  });

  it('run_test_template: olmayan şablon ve eksik değer araç hatasıdır, Studio’ya istek gitmez', async () => {
    posted.length = 0;
    const none = await call('run_test_template', { template: 'yok', environment: 'e' });
    expect(none.isError).toBe(true);
    expect(none.content[0].text).toContain('Şablon yok');
    const traversal = await call('run_test_template', { template: '../duz', environment: 'e' });
    expect(traversal.isError).toBe(true);
    const missing = await call('run_test_template', { template: 'panel-modul', environment: 'e' });
    expect(missing.content[0].text).toContain('Eksik değer: modul, rotalar');
    expect(posted).toEqual([]);
  });

  it('send_message: metin olduğu gibi, soru kimliğiyle birlikte gider', async () => {
    posted.length = 0;
    const text = '  Ödeme adımını da yap; sandbox kartını kullan.\nİkinci satır.';
    const d = data(
      await call('send_message', { conversationId: 'conv-9', text, questionId: 'q-1' }),
    );
    expect(d).toMatchObject({ conversationId: 'conv-9', accepted: true, messageId: 'msg-7' });
    expect(posted[0]!.path).toBe('/api/conversations/conv-9/messages');
    expect(posted[0]!.body).toMatchObject({ text, questionId: 'q-1' });
  });

  it('sunucu açıklaması: genel metin + kurulum notu', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    });
    expect(init.instructions).toBe(`${BASE_INSTRUCTIONS}\n\nKurulum notu: yalnız deneme ortamı.`);
    expect(init.instructions).toContain('OLDUĞU GİBİ');
  });
});
