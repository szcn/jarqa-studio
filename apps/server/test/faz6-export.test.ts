import { describe, expect, it } from 'vitest';
import { esc, urlHtml } from '../src/reports/html.ts';
import { contractDifference } from '../src/reports/report.ts';
import {
  sanitizeBody,
  sanitizeDeep,
  sanitizeHeaders,
  sanitizeText,
  sanitizeUrl,
} from '../src/reports/sanitize.ts';
import { foldText } from '../src/reports/store.ts';

describe('HTML escaping', () => {
  it('escapes markup, quotes and backticks in every context', () => {
    expect(esc('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(esc(`" onmouseover="x" a='b' \`c\``)).toBe(
      '&quot; onmouseover=&quot;x&quot; a=&#39;b&#39; &#96;c&#96;',
    );
    expect(esc('a & b &amp; c')).toBe('a &amp; b &amp;amp; c');
    expect(esc('</style><img src=x onerror=alert(1)>')).not.toContain('<');
    expect(esc(null)).toBe('');
    expect(esc(12)).toBe('12');
    // Control characters cannot hide a tag from a reader or a parser.
    expect(esc('a\u0000b\u001bc\td\ne')).toBe('abc\td\ne');
  });

  it('writes addresses as text, never as a link', () => {
    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'https://example.test/a?b="><script>x</script>',
      'http://example.test/',
    ]) {
      const html = urlHtml(url);
      expect(html).not.toMatch(/href|src=|<a\b|<script/i);
      expect(html.startsWith('<span class="url">')).toBe(true);
    }
  });
});

describe('export sanitisation', () => {
  it('masks credentials in free text', () => {
    const cases: [string, string][] = [
      ['Authorization: Bearer abc.def-123456', 'abc.def-123456'],
      ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4', 'eyJhbGci'],
      ['Cookie: sid=s3cr3tcookie; theme=dark', 's3cr3tcookie'],
      ['set-cookie: session=zzz111yyy; Path=/', 'zzz111yyy'],
      ['password=Hunter2!x', 'Hunter2!x'],
      ['parola: "GizliParola9"', 'GizliParola9'],
      ['x-api-key: KEY-12345-ABCDE', 'KEY-12345-ABCDE'],
      ['GET /api/items?api_key=QUERYKEY42&page=2', 'QUERYKEY42'],
      ['açıldı: https://shop.test/cb?access_token=TOK123456&x=1', 'TOK123456'],
      ['sk-ant-api03-abcdefghijklmnop', 'abcdefghijklmnop'],
    ];
    for (const [text, secret] of cases) {
      const out = sanitizeText(text);
      expect(out, text).not.toContain(secret);
      expect(out, text).toContain('••••••');
    }
    // What is not a credential stays readable.
    expect(sanitizeText('GET /api/items?page=2&sort=price')).toBe(
      'GET /api/items?page=2&sort=price',
    );
    expect(sanitizeText('Sepette 3 ürün var; toplam 120 TL')).toBe(
      'Sepette 3 ürün var; toplam 120 TL',
    );
    // References carry no value and stay.
    expect(sanitizeText('password={{secret:PAROLA}}')).toBe('password={{secret:PAROLA}}');
  });

  it('masks by name in structures, headers, bodies and addresses', () => {
    const out = sanitizeDeep({
      title: 'Giriş',
      action: { type: 'fill', value: 'ok', password: 'Hunter2!x' },
      headers: { Authorization: 'Bearer zzzzzzzzzz', accept: 'application/json' },
      list: [{ token: 'tttttttt', note: 'cookie: a=bbbbbbbb' }],
      count: 3,
      nothing: null,
    });
    const text = JSON.stringify(out);
    for (const secret of ['Hunter2!x', 'zzzzzzzzzz', 'tttttttt', 'bbbbbbbb'])
      expect(text).not.toContain(secret);
    expect(out).toMatchObject({ title: 'Giriş', count: 3, nothing: null });
    expect(out.headers.accept).toBe('application/json');

    expect(sanitizeHeaders({ Cookie: 'a=1', 'X-Api-Key': 'k', Accept: '*/*' })).toEqual({
      Cookie: '••••••',
      'X-Api-Key': '••••••',
      Accept: '*/*',
    });
    expect(
      sanitizeBody('{"email":"a@b.test","password":"Hunter2!x"}', 'application/json'),
    ).not.toContain('Hunter2!x');
    expect(
      sanitizeBody('user=a&password=Hunter2!x', 'application/x-www-form-urlencoded'),
    ).not.toContain('Hunter2!x');
    expect(sanitizeUrl('https://shop.test/x?token=abcdef12&q=1')).not.toContain('abcdef12');
    expect(sanitizeUrl('https://shop.test/x?token=abcdef12&q=1')).toContain('q=1');
  });

  it('is idempotent: masking a masked report changes nothing', () => {
    const once = sanitizeDeep({
      a: 'Bearer abcdefgh1234',
      b: { password: 'x' },
      c: 'cookie: a=b1234567',
    });
    expect(sanitizeDeep(once)).toEqual(once);
  });
});

describe('search folding', () => {
  it('folds Turkish letters both ways', () => {
    for (const variant of ['İLAN', 'ilan', 'ılan', 'ILAN', 'Ilan', 'İlan'])
      expect(foldText(variant), variant).toBe('ilan');
    expect(foldText('ÇĞÖŞÜ çğöşü')).toBe('cgosu cgosu');
    expect(foldText('Sipariş   Özeti\nGÜNCELLEME')).toBe('siparis ozeti guncelleme');
  });
});

describe('contract differences', () => {
  const assertion = (actual: unknown, status: 'failed' | 'error' = 'failed') =>
    ({
      id: '00000000-0000-4000-8000-0000000000a1',
      runId: '00000000-0000-4000-8000-0000000000f1',
      caseId: '00000000-0000-4000-8000-0000000000c1',
      stepId: '00000000-0000-4000-8000-0000000000b1',
      type: 'api.openapi',
      description: 'Yanıt sözleşmeye uymalı',
      expected: { operation: 'GET /api/listings', status: '200', mediaType: 'application/json' },
      actual,
      status,
      source: 'deterministic',
      failureReason: 'yanıt sözleşmedeki şemaya uymuyor (2 hata)',
      evidenceIds: ['00000000-0000-4000-8000-0000000000e1'],
      createdAt: '2026-12-19T00:00:00.000Z',
    }) as unknown as Parameters<typeof contractDifference>[0];
  const exchange = {
    evidenceId: '00000000-0000-4000-8000-0000000000e1',
    caseId: '00000000-0000-4000-8000-0000000000c1',
    stepId: '00000000-0000-4000-8000-0000000000b1',
    title: 'İlanlar',
    unavailable: null,
    method: 'GET',
    url: 'http://127.0.0.1:8890/api/listings?page=2',
    status: 200,
    durationMs: 3,
    requestHeaders: {},
    requestBody: null,
    responseHeaders: {},
    responseBody: '{}',
    bodyTruncated: false,
    failure: null,
  } as unknown as Parameters<typeof contractDifference>[1][number];

  it('a schema failure says where in the body, on which request', () => {
    const diff = contractDifference(
      assertion(['/items/0/price: must be number', '/: must have required property total']),
      [exchange],
    );
    expect(diff).toMatchObject({
      method: 'GET',
      path: '/api/listings',
      url: 'http://127.0.0.1:8890/api/listings?page=2',
      responseStatus: 200,
      operation: 'GET /api/listings',
      stepId: '00000000-0000-4000-8000-0000000000b1',
      evidenceIds: ['00000000-0000-4000-8000-0000000000e1'],
      errors: [
        { location: '/items/0/price', message: 'must be number' },
        { location: '/', message: 'must have required property total' },
      ],
    });
  });

  it('without its exchange the status still comes from the assertion', () => {
    const diff = contractDifference(assertion({ status: 500 }), []);
    expect(diff).toMatchObject({ method: null, path: null, responseStatus: 500, errors: [] });
  });
});
