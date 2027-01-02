import { describe, expect, it } from 'vitest';
import { makeLinks, makeSigner } from '../src/links.js';
import { deriveFindings, overallVerdict } from '../src/findings.js';
import { buildNextActions, type FollowupInput } from '../src/followup.js';
import { makeMasker } from '../src/mask.js';
import { videoChapters } from '../src/report.js';

const NOW = 1_800_000_000;

describe('kapsamlı bağlantı imzası', () => {
  const signer = makeSigner('ana-belirtec-0123456789');
  const exp = String(NOW + 60);
  const sig = signer.sign('r', 'run-1', NOW + 60);

  it('aynı kapsam, kimlik ve süreyle doğrulanır', () => {
    expect(signer.verify('r', 'run-1', exp, sig, NOW)).toBe(true);
  });

  it('başka koşu, başka kapsam, süresi dolmuş ya da bozuk imza reddedilir', () => {
    expect(signer.verify('r', 'run-2', exp, sig, NOW)).toBe(false);
    expect(signer.verify('c', 'run-1', exp, sig, NOW)).toBe(false);
    expect(signer.verify('m', 'run-1', exp, sig, NOW)).toBe(false);
    expect(signer.verify('r', 'run-1', exp, sig, NOW + 61)).toBe(false);
    expect(signer.verify('r', 'run-1', String(NOW + 600), sig, NOW)).toBe(false);
    expect(signer.verify('r', 'run-1', exp, `${sig.slice(0, -1)}A`, NOW)).toBe(false);
    expect(signer.verify('r', 'run-1', undefined, sig, NOW)).toBe(false);
    expect(signer.verify('r', 'run-1', exp, ['x'], NOW)).toBe(false);
  });

  it('başka belirteçle üretilen imza geçmez', () => {
    expect(makeSigner('baska-belirtec-9876543210').verify('r', 'run-1', exp, sig, NOW)).toBe(false);
  });

  it('adres ana belirteci taşımaz; Jira anahtarı büyük harfe çevrilir; medya adresi saat içinde aynıdır', () => {
    let now = NOW + 100; // saat sınırından uzak
    const links = makeLinks(
      signer,
      'https://ornek.test',
      { pageSec: 60, mediaSec: 3600 },
      () => now,
    );
    const url = links.jira('xyz-12');
    expect(url).toContain('/j/XYZ-12?e=');
    expect(url).not.toContain('ana-belirtec');
    const a = links.media('ev-1');
    now += 5;
    expect(links.media('ev-1')).toBe(a);
  });
});

const CASES = [
  { id: 'c1', index: 0, title: 'geçen', kind: 'ui', result: 'passed' },
  {
    id: 'c2',
    index: 1,
    title: 'yetkisiz erişim',
    kind: 'security',
    result: 'failed',
    classification: 'product_defect',
    expected: '403',
    resultReason: '200 döndü',
  },
  {
    id: 'c3',
    index: 2,
    title: 'negatif sıra kabul ediliyor',
    kind: 'api',
    result: 'failed',
    hasDefect: true,
  },
  { id: 'c4', index: 3, title: 'kararsız', kind: 'ui', result: 'failed', classification: 'flaky' },
  {
    id: 'c5',
    index: 4,
    title: 'veri yok',
    kind: 'ui',
    result: 'inconclusive',
    reason: 'veri bulunamadı',
  },
  { id: 'c6', index: 5, title: 'giriş yapılamadı', kind: 'ui', result: 'blocked' },
  {
    id: 'c7',
    index: 6,
    title: 'kurulum hatası',
    kind: 'api',
    result: 'failed',
    classification: 'test_error',
  },
  { id: 'c8', index: 7, title: 'henüz koşmadı', kind: 'ui', result: null },
];

describe('bulgular', () => {
  const findings = deriveFindings('run-1', CASES);

  it('önem kuralı: başarısız güvenlik KRİTİK, ürün kusuru YÜKSEK, yalnız ajan beyanı ORTA, sonuçsuz / engelli DOĞRULANAMADI', () => {
    expect(findings.map((f) => [f.caseId, f.severity])).toEqual([
      ['c2', 'crit'],
      ['c3', 'high'],
      ['c4', 'med'],
      ['c7', 'med'],
      ['c5', 'unverified'],
      ['c6', 'unverified'],
    ]);
  });

  it('geçen ve sonucu olmayan senaryo bulgu değildir; beklenen ve ölçülen kayıttan gelir', () => {
    expect(findings.some((f) => f.caseId === 'c1' || f.caseId === 'c8')).toBe(false);
    expect(findings[0]).toMatchObject({ expected: '403', measured: '200 döndü', security: true });
    expect(findings.find((f) => f.caseId === 'c5')?.measured).toBe('veri bulunamadı');
  });

  it('sunucunun saydığı doğrulama başarısızsa YÜKSEK; neden kayıtta yoksa doğrulamadan derlenir', () => {
    const cases = [
      { id: 'k1', index: 0, title: 'takvimde Cumartesi yok', kind: 'ui', result: 'failed' },
      { id: 'k2', index: 1, title: 'ajan öyle dedi', kind: 'ui', result: 'failed' },
    ];
    const assertions = [
      {
        caseId: 'k1',
        status: 'failed',
        source: 'server',
        description: 'gün listesi',
        expected: ['Cmt'],
        actual: [],
        failureReason: 'Cumartesi listede değil',
      },
      { caseId: 'k2', status: 'failed', source: 'agent', description: 'ajan gözlemi' },
      { caseId: 'k1', status: 'passed', source: 'server', description: 'sayfa açıldı' },
    ];
    const f = deriveFindings('r', cases, { assertions });
    expect(f.map((x) => [x.caseId, x.severity])).toEqual([
      ['k1', 'high'],
      ['k2', 'med'],
    ]);
    expect(f[0].measured).toBe(
      'gün listesi · beklenen ["Cmt"] · gerçekleşen [] · Cumartesi listede değil',
    );
    expect(f[1].measured).toBe('ajan gözlemi');
  });

  it('güvenlik senaryosu: tür, koşu başlığı ya da metindeki ifadeden tanınır; rol testi güvenlik sayılmaz', () => {
    const one = (c: object, ctx = {}) =>
      deriveFindings('r', [{ id: 'x', index: 0, result: 'failed', ...c }], ctx)[0];
    expect(one({ title: 'S1a Oturumsuz: teklif takvimi erişilemez', kind: 'api' })).toMatchObject({
      security: true,
      severity: 'crit',
    });
    expect(
      one({
        title: 'kayıt okunuyor',
        kind: 'api',
        resultReason: 'İKİ NESNE DÜZEYİ YETKİ (BOLA) AÇIĞI',
      }).security,
    ).toBe(true);
    expect(one({ title: 'herhangi', kind: 'api' }, { securityRun: true }).severity).toBe('crit');
    expect(
      one({ title: 'Satış yöneticisi sonuç kodu ekleyebilir (rol yetkisi)', kind: 'ui' }),
    ).toMatchObject({ security: false, severity: 'med' });
  });

  it('genel karar en kötü sonuçtur; bitmemiş koşu varsa sürüyor', () => {
    expect(
      overallVerdict([
        { result: 'passed', final: true },
        { result: 'failed', final: true },
      ]),
    ).toBe('failed');
    expect(
      overallVerdict([
        { result: 'passed', final: true },
        { result: 'blocked', final: true },
      ]),
    ).toBe('unverified');
    expect(
      overallVerdict([
        { result: 'passed', final: true },
        { result: null, final: false },
      ]),
    ).toBe('running');
    expect(overallVerdict([{ result: 'passed', final: true }])).toBe('passed');
    expect(overallVerdict([])).toBe('empty');
    // Biten koşunun kararı okunamadıysa sürüyor da geçti de denmez; kalan koşu yine de kalmıştır.
    const unread = { result: null, final: true };
    expect(overallVerdict([{ result: 'passed', final: true }, unread])).toBe('unread');
    expect(overallVerdict([unread, { result: null, final: false }])).toBe('running');
    expect(overallVerdict([unread, { result: 'failed', final: true }])).toBe('failed');
  });
});

describe('iş sonu soruları', () => {
  const base: FollowupInput = {
    jiraKey: 'XYZ-12',
    final: true,
    runTitle: 'Randevu takvimi',
    verdictLabel: 'BAŞARISIZ',
    counts: { total: 8, passed: 1, failed: 4, other: 3 },
    findings: deriveFindings('run-1', CASES),
    reportUrl: 'https://ornek.test/j/XYZ-12?e=1&k=x',
    sendable: null,
    mask: makeMasker(['ana-belirtec-0123456789']),
  };

  it('Jira işine bağlı değilse ya da koşu bitmediyse soru üretilmez', () => {
    expect(buildNextActions({ ...base, jiraKey: null })).toEqual([]);
    expect(buildNextActions({ ...base, final: false })).toEqual([]);
  });

  it('her soru açık onay ister ve yazmayı istemciye bırakır', () => {
    const actions = buildNextActions(base);
    expect(actions.map((a) => a.id)).toEqual(['jira_comment', 'jira_bugs', 'security_handoff']);
    for (const a of actions) {
      expect(a.requiresExplicitApproval).toBe(true);
      expect(a.writer).toBe('client');
    }
  });

  it('güvenlik bulgusu hata kaydı taslağına girmez, güvenlik ekibi önerisine gider; test hatası ve doğrulanamayan da hata kaydı olmaz', () => {
    const actions = buildNextActions(base);
    const bugs = actions.find((a) => a.id === 'jira_bugs')!.draft as {
      issues: Array<{ caseId: string }>;
      suggestedProjectKey: string;
      linkTo: string;
    };
    expect(bugs.issues.map((i) => i.caseId)).toEqual(['c3', 'c4']);
    expect(bugs.suggestedProjectKey).toBe('XYZ');
    expect(bugs.linkTo).toBe('XYZ-12');
    const sec = actions.find((a) => a.id === 'security_handoff')!;
    expect(String(sec.draft.body)).toContain('yetkisiz erişim');
    expect(sec.note).toContain('hata kaydı AÇMA');
  });

  it('yorum taslağı sonucu, bulguları ve rapor adresini taşır; sırrı maskeler', () => {
    const leaky = deriveFindings('run-1', [
      {
        id: 'x',
        index: 0,
        title: 'başlık Authorization: Bearer abcdefghijklmnop',
        kind: 'api',
        result: 'failed',
        resultReason: 'parola=gizli123 ile 500',
      },
    ]);
    const body = String(buildNextActions({ ...base, findings: leaky })[0].draft.body);
    expect(body).toContain('1/8 kriter geçti');
    expect(body).toContain('https://ornek.test/j/XYZ-12');
    expect(body).not.toContain('abcdefghijklmnop');
    expect(body).not.toContain('gizli123');
  });

  it('yalnız geçen kriter varsa tek soru yorumdur', () => {
    expect(buildNextActions({ ...base, findings: [] }).map((a) => a.id)).toEqual(['jira_comment']);
  });
});

describe('video bölümleri', () => {
  const steps = [
    { index: 0, title: 'aç', startedAt: '2026-12-24T10:00:05.000Z', status: 'succeeded' },
    { index: 1, title: 'tıkla', startedAt: '2026-12-24T10:00:20.500Z', status: 'failed' },
    { index: 2, title: 'video öncesi', startedAt: '2026-12-24T09:59:00.000Z', status: 'succeeded' },
  ];

  it('videonun başlangıcı kayıttaysa bölüm zamanı kesindir; video öncesindeki adım listelenmez', () => {
    const ch = videoChapters({ metadata: { startedAt: '2026-12-24T10:00:00.000Z' } }, {}, steps);
    expect(ch.approx).toBe(false);
    expect(ch.items.map((c) => [c.sec, c.bad])).toEqual([
      [5, false],
      [20.5, true],
    ]);
  });

  it('başlangıç kayıtta yoksa koşu başlangıcı alınır ve yaklaşık diye işaretlenir', () => {
    const ch = videoChapters({}, { startedAt: '2026-12-24T10:00:00.000Z' }, steps);
    expect(ch.approx).toBe(true);
    expect(ch.items).toHaveLength(2);
  });

  it('hiç zaman bilgisi yoksa bölüm üretilmez', () => {
    expect(videoChapters({}, {}, steps).items).toEqual([]);
  });
});
