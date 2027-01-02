import { describe, expect, it } from 'vitest';
import {
  agentResultBeside,
  AppVersion,
  countReportStatuses,
  groupByPlatform,
  inFailureSummary,
  isPartialPass,
  REPORT_CASE_STATUSES,
  RUN_DEVICE_NAME_MAX,
  RUN_DEVICE_OS_MAX,
  RunDevice,
  runPartialPass,
  reportCaseBoxes,
  reportCaseLine,
  reportCaseStatus,
  reportDeviceText,
  reportPartialPass,
  reportPlatformFacts,
  reportScreenshots,
  reportTestTypes,
  screenshotCaption,
  TEST_STEPS_MAX,
  TEST_SUMMARY_MAX,
  TestCase,
  TestPlatform,
  TestResult,
  TestRun,
  TestType,
  textPoints,
} from '../src/index.ts';
import type { ReportEvidence } from '../src/index.ts';

type Case = Parameters<typeof reportCaseBoxes>[0];
const item = (over: Partial<Case> = {}): Case => ({
  result: 'passed',
  expected: 'Uyarı görünür.',
  resultReason: null,
  ...over,
});

describe('K-385: testin rapor alanları', () => {
  const base = {
    id: 'c1',
    runId: 'r1',
    index: 0,
    title: 'Test',
    kind: 'ui',
    technique: 'positive',
    requirement: null,
    scenarioId: null,
    requirementIds: [],
    expected: 'x',
    state: 'finished',
    result: 'passed',
    resultReason: null,
    agentId: null,
    hasSideEffects: false,
    verification: null,
    defect: null,
    counts: { steps: 0, assertions: 0, passed: 0, failed: 0 },
    startedAt: null,
    finishedAt: null,
  };

  it('hepsi isteğe bağlıdır: eski kayıt geçerli kalır ve alan kazanmaz', () => {
    const parsed = TestCase.parse(base);
    for (const key of [
      'platform',
      'testType',
      'summary',
      'actual',
      'steps',
      'productQuestion',
    ] as const)
      expect(key in parsed, key).toBe(false);
  });

  it('sınırları aşan değeri kabul etmez', () => {
    const steps = Array.from({ length: TEST_STEPS_MAX }, (_, index) => `Adım ${index + 1}`);
    expect(TestCase.safeParse({ ...base, steps }).success).toBe(true);
    expect(TestCase.safeParse({ ...base, steps: [...steps, 'fazla'] }).success).toBe(false);
    expect(TestCase.safeParse({ ...base, summary: 'a'.repeat(TEST_SUMMARY_MAX + 1) }).success).toBe(
      false,
    );
    expect(TestCase.safeParse({ ...base, platform: 'masaustu' }).success).toBe(false);
    // Tür listesi kapalı değildir, biçimi vardır.
    expect(TestType.safeParse('erisilebilirlik').success).toBe(true);
    expect(TestType.safeParse('Tasarım testi').success).toBe(false);
    expect(
      AppVersion.safeParse({ platform: 'ios', version: '4.2.0 (318)', source: 'device' }).success,
    ).toBe(true);
    expect(
      AppVersion.safeParse({ platform: 'ios', version: 'a'.repeat(61), source: 'agent' }).success,
    ).toBe(false);
  });
});

describe('K-386: raporun ortak görünüm kuralları', () => {
  it('her sonucun ve "kapanmadı"nın bir yeri vardır; "ürüne sorulacak" yeni sonuç değildir', () => {
    expect([...REPORT_CASE_STATUSES].sort()).toEqual(
      [...TestResult.options, 'question', 'open'].sort(),
    );
    expect(TestResult.options).not.toContain('question');
    expect(reportCaseStatus({ result: 'inconclusive', productQuestion: 'Silinsin mi?' })).toBe(
      'question',
    );
    expect(reportCaseStatus({ result: 'inconclusive' })).toBe('inconclusive');
    expect(reportCaseStatus({ result: 'inconclusive', productQuestion: '  ' })).toBe(
      'inconclusive',
    );
    // Soru yazılmış olsa da başka sonuç kendi adıyla kalır.
    expect(reportCaseStatus({ result: 'failed', productQuestion: 'Silinsin mi?' })).toBe('failed');
    expect(reportCaseStatus({ result: null })).toBe('open');
  });

  it('yalnız testi olan durumları, sabit sırayla sayar', () => {
    expect(
      countReportStatuses([
        { result: 'skipped' },
        { result: 'failed' },
        { result: 'passed' },
        { result: 'failed' },
      ]),
    ).toEqual([
      { status: 'passed', count: 1 },
      { status: 'failed', count: 2 },
      { status: 'skipped', count: 1 },
    ]);
  });

  it('ajanın sonucu yalnız sunucunun kararından farklıysa yazılır', () => {
    const beside = (source: 'agent' | 'engine', result: TestResult | null) =>
      agentResultBeside({ source, result, overall: 'inconclusive' });
    expect(beside('agent', 'passed')).toBe('passed');
    expect(beside('agent', 'inconclusive')).toBeNull();
    expect(beside('agent', null)).toBeNull();
    expect(beside('engine', 'passed')).toBeNull();
  });

  it('hata özetine yalnız başarısız ve ürüne sorulacak test girer', () => {
    expect(TestResult.options.filter((result) => inFailureSummary({ result }))).toEqual(['failed']);
    expect(inFailureSummary({ result: 'inconclusive', productQuestion: 'Hangisi?' })).toBe(true);
  });

  it('platform sırası sabittir; platformu bilinmeyenler sondadır, koşu sırası korunur', () => {
    const cases = [
      { id: 1, result: 'passed' as const },
      { id: 2, result: 'passed' as const, platform: 'android' as const },
      { id: 3, result: 'failed' as const, platform: 'web' as const },
      { id: 4, result: 'passed' as const, platform: 'web' as const },
    ];
    expect(
      groupByPlatform(cases).map((group) => [group.platform, group.cases.map((c) => c.id)]),
    ).toEqual([
      ['web', [3, 4]],
      ['android', [2]],
      [null, [1]],
    ]);
    expect(groupByPlatform([])).toEqual([]);
    expect(TestPlatform.options).toEqual(['web', 'mobile_web', 'ios', 'android', 'api']);
  });

  it('bilinen türler önce, sonra ötekiler ilk görüldükleri sırayla', () => {
    expect(
      reportTestTypes([
        { testType: 'hiz' },
        { testType: 'design' },
        {},
        { testType: 'functional' },
        { testType: 'design' },
      ]),
    ).toEqual([
      { type: 'functional', count: 1 },
      { type: 'design', count: 2 },
      { type: 'hiz', count: 1 },
    ]);
  });

  it('metni cümlelere böler; sayı, kısaltma ve tırnak içi bölünmez', () => {
    expect(textPoints('Form kapandı. Uyarı yok.\nListe açıldı')).toEqual([
      'Form kapandı.',
      'Uyarı yok.',
      'Liste açıldı',
    ]);
    expect(textPoints('Fiyat 249.90 TL. Toplam 3. Adım')).toEqual([
      'Fiyat 249.90 TL.',
      'Toplam 3. Adım',
    ]);
    expect(textPoints('Metin "Silinsin mi? Emin misin?" olur. Kapanır.')).toEqual([
      'Metin "Silinsin mi? Emin misin?" olur.',
      'Kapanır.',
    ]);
    expect(textPoints('  \n ')).toEqual([]);
  });

  it('geçmeyen testte önce ne çıktığı, geçen testte önce ne beklendiği okunur', () => {
    const kinds = (over: Partial<Case>) => reportCaseBoxes(item(over)).map((box) => box.kind);
    expect(kinds({ result: 'failed', actual: 'Uyarı yok.' })).toEqual(['actual', 'expected']);
    expect(kinds({ actual: 'Uyarı göründü.' })).toEqual(['expected', 'actual']);
    expect(kinds({ result: 'skipped', resultReason: 'Cihaz yok.' })).toEqual([
      'reason',
      'expected',
    ]);
    expect(
      kinds({ result: 'inconclusive', productQuestion: 'Hangisi?', summary: 'Kural yok.' }),
    ).toEqual(['question', 'actual', 'expected']);
    // Yazılmamış alan kutu üretmez.
    expect(kinds({})).toEqual(['expected']);
  });

  it('aynı cümle iki kez gösterilmez', () => {
    // Özet, gerçekleşenin ilk cümlesiyse bir kez; gerekçe gerçekleşenin içindeyse hiç.
    expect(
      reportCaseBoxes(
        item({
          result: 'failed',
          summary: 'Form kapandı.',
          actual: 'Form kapandı. Uyarı yok.',
          resultReason: 'Uyarı yok.',
        }),
      )[0],
    ).toEqual({ kind: 'actual', lead: 'Form kapandı.', points: ['Uyarı yok.'] });
    // Kısaltılmış cümle yerine tamamı.
    const long = `${'Uzun bir açıklama '.repeat(20).trim()}.`;
    expect(
      reportCaseBoxes(
        item({ result: 'blocked', summary: `${long.slice(0, 199)}…`, resultReason: long }),
      )[0],
    ).toEqual({ kind: 'reason', lead: null, points: [long] });
  });

  it('kapalı satırda tek cümle: özet; geçende yoksa beklenen, soruda sorunun kendisi', () => {
    expect(reportCaseLine(item({ summary: 'Üç ürün\n geldi.' }))).toBe('Üç ürün geldi.');
    expect(reportCaseLine(item())).toBe('Uyarı görünür.');
    expect(reportCaseLine(item({ result: 'failed' }))).toBe('');
    expect(reportCaseLine(item({ result: 'inconclusive', productQuestion: 'Hangisi?' }))).toBe(
      'Hangisi?',
    );
    const cut = reportCaseLine(item({ summary: 'kelime '.repeat(60) }));
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(cut.endsWith('kelime…')).toBe(true);
  });

  it('görüntüyü testine bağlar; araç adından ibaret başlığın yerine sıra numarası istenir', () => {
    const shot = (id: string, caseId: string | null, type = 'screenshot') =>
      ({ id, caseId, type }) as ReportEvidence;
    const all = [shot('a', 'c1'), shot('b', null), shot('c', 'c1', 'log'), shot('d', 'c1')];
    expect(reportScreenshots(all, 'c1').map((e) => e.id)).toEqual(['a', 'd']);
    expect(reportScreenshots(all, null).map((e) => e.id)).toEqual(['b']);
    // Ajanın `out/` altına kaydettiği kopya: bir testin görüntüsüyle ya da öncekiyle aynı dosya
    // (aynı sha256) "öteki görüntüler"de yinelenmez; özeti olmayan her zaman yazılır.
    const sum = (id: string, caseId: string | null, sha256: string | null) =>
      ({ id, caseId, type: 'screenshot', sha256 }) as ReportEvidence;
    const copies = [
      sum('t1', 'c1', 'aa'),
      sum('k1', null, 'aa'),
      sum('k2', null, 'bb'),
      sum('k3', null, 'bb'),
      sum('k4', null, null),
      sum('k5', null, null),
      sum('t2', 'c2', 'cc'),
      sum('k6', null, 'cc'),
    ];
    expect(reportScreenshots(copies, null).map((e) => e.id)).toEqual(['k2', 'k4', 'k5']);
    expect(reportScreenshots(copies, 'c1').map((e) => e.id)).toEqual(['t1']);
    expect(screenshotCaption('playwright:browser_take_screenshot ekran görüntüsü')).toBeNull();
    expect(screenshotCaption('mobile:mobile_take_screenshot ekran görüntüsü 2')).toBeNull();
    expect(screenshotCaption('Ajan ekran görüntüsü: out/sepet-bos.png')).toBe('sepet-bos.png');
    expect(screenshotCaption('Doğrulama: başlık')).toBe('Doğrulama: başlık');
  });

  it('K-390: üst kutuda platform başına sürüm ve cihaz tek giriştedir; cihaz yoksa satır değişmez', () => {
    const label = (platform: TestPlatform) =>
      ({ ios: 'iOS', android: 'Android' })[platform as 'ios'];
    const pixel: RunDevice = {
      platform: 'android',
      name: 'Pixel 8',
      osVersion: '15',
      kind: 'phone',
    };
    const iphone: RunDevice = {
      platform: 'ios',
      name: 'iPhone 16 Pro',
      osVersion: null,
      kind: 'simulator',
    };
    expect(reportDeviceText(pixel, 'Android')).toBe('Pixel 8, Android 15');
    expect(reportDeviceText({ ...iphone, osVersion: '18.2' }, 'iOS')).toBe(
      'iPhone 16 Pro (simülatör), iOS 18.2',
    );
    expect(reportDeviceText(iphone, 'iOS')).toBe('iPhone 16 Pro (simülatör)');

    const versions = [
      { platform: 'ios' as const, version: '4.2.0 (318)', source: 'device' as const },
      { platform: 'android' as const, version: '4.2.1 (902)', source: 'agent' as const },
    ];
    // Cihaz yok: K-385'teki satırın aynısı.
    expect(reportPlatformFacts({ appVersions: versions }, label)).toEqual([
      { platform: 'ios', label: 'iOS', text: '4.2.0 (318)' },
      { platform: 'android', label: 'Android', text: '4.2.1 (902)' },
    ]);
    expect(reportPlatformFacts({}, label)).toEqual([]);
    expect(reportPlatformFacts({ devices: [pixel] }, label)).toEqual([
      { platform: 'android', label: 'Android', text: 'Pixel 8, Android 15' },
    ]);
    expect(
      reportPlatformFacts({ appVersions: versions.slice(1), devices: [pixel, iphone] }, label),
    ).toEqual([
      { platform: 'ios', label: 'iOS', text: 'iPhone 16 Pro (simülatör)' },
      { platform: 'android', label: 'Android', text: '4.2.1 (902) · Pixel 8, Android 15' },
    ]);
  });

  it('K-433: simülatör ve emülatör adın yanında söylenir; gerçek cihaz ve adı zaten söyleyen değişmez', () => {
    const device = (
      kind: RunDevice['kind'],
      name: string,
      osVersion: string | null,
    ): RunDevice => ({
      platform: kind === 'simulator' ? 'ios' : 'android',
      name,
      osVersion,
      kind,
    });
    // Üç tür, sürümle.
    expect(reportDeviceText(device('simulator', 'iPhone 17', '26.1'), 'iOS')).toBe(
      'iPhone 17 (simülatör), iOS 26.1',
    );
    expect(reportDeviceText(device('emulator', 'Pixel 8', '15'), 'Android')).toBe(
      'Pixel 8 (emülatör), Android 15',
    );
    expect(reportDeviceText(device('phone', 'Galaxy S24', '15'), 'Android')).toBe(
      'Galaxy S24, Android 15',
    );
    // Sürüm bilinmiyor: tür yine söylenir, sürüm yazılmaz.
    expect(reportDeviceText(device('simulator', 'iPhone 17', null), 'iOS')).toBe(
      'iPhone 17 (simülatör)',
    );
    expect(reportDeviceText(device('emulator', 'Pixel 8', null), 'Android')).toBe(
      'Pixel 8 (emülatör)',
    );
    expect(reportDeviceText(device('phone', 'Galaxy S24', null), 'Android')).toBe('Galaxy S24');
    // Ad zaten söylüyor (Türkçe ya da İngilizce, büyük-küçük harf ayırmadan): yinelenmez.
    for (const name of [
      'iPhone 17 Simülatör',
      'iPhone 17 SİMÜLATÖR',
      'iPhone 17 Simulator',
      'IPHONE 17 SIMULATOR',
      'Pixel 8 emülatörü',
      'Android Emulator',
      'emulator-5554',
    ]) {
      expect(reportDeviceText(device('simulator', name, '26.1'), 'iOS'), name).toBe(
        `${name}, iOS 26.1`,
      );
      expect(reportDeviceText(device('emulator', name, null), 'Android'), name).toBe(name);
    }
    // Gerçek cihazın adına dokunulmaz, adı ne derse desin.
    expect(reportDeviceText(device('phone', 'Simulator Test Phone', '15'), 'Android')).toBe(
      'Simulator Test Phone, Android 15',
    );
    // Üst kutunun satırı aynı işlevden geçer.
    expect(
      reportPlatformFacts(
        {
          appVersions: [{ platform: 'ios', version: '4.2.0 (318)', source: 'device' }],
          devices: [device('emulator', 'Pixel 8', '15'), device('simulator', 'iPhone 17', '26.1')],
        },
        (platform) => ({ ios: 'iOS', android: 'Android' })[platform as 'ios'],
      ),
    ).toEqual([
      { platform: 'ios', label: 'iOS', text: '4.2.0 (318) · iPhone 17 (simülatör), iOS 26.1' },
      { platform: 'android', label: 'Android', text: 'Pixel 8 (emülatör), Android 15' },
    ]);
  });

  it('K-390: cihaz kaydının sınırları', () => {
    const device = { platform: 'ios', name: 'iPhone 16 Pro', osVersion: null, kind: 'simulator' };
    expect(RunDevice.safeParse(device).success).toBe(true);
    expect(RunDevice.safeParse({ ...device, platform: 'web' }).success).toBe(false);
    expect(RunDevice.safeParse({ ...device, kind: 'tablet' }).success).toBe(false);
    expect(RunDevice.safeParse({ ...device, name: '' }).success).toBe(false);
    expect(
      RunDevice.safeParse({ ...device, name: 'a'.repeat(RUN_DEVICE_NAME_MAX + 1) }).success,
    ).toBe(false);
    expect(
      RunDevice.safeParse({ ...device, osVersion: '1'.repeat(RUN_DEVICE_OS_MAX + 1) }).success,
    ).toBe(false);
    expect(TestRun.shape.devices.safeParse(undefined).success).toBe(true);
    expect(TestRun.shape.devices.safeParse(Array(5).fill(device)).success).toBe(false);
  });
});

describe('K-390 (madde 12): "Kısmen geçti" kuralı', () => {
  const counts = { passed: 1, failed: 0, error: 0 };
  const partial = { source: 'agent', agentVerdict: 'partial', counts } as const;

  it('ajan kısmen dedi, başarısız yok, en az bir test geçti', () => {
    expect(isPartialPass(partial)).toBe(true);
    expect(isPartialPass({ ...partial, counts: { passed: 5, failed: 0, error: 0 } })).toBe(true);
  });

  it('korumalar açıkken (sonucu sunucu türetti) ya da kaynağı olmayan eski koşuda değil', () => {
    expect(isPartialPass({ ...partial, source: 'engine' })).toBe(false);
    expect(isPartialPass({ ...partial, source: null })).toBe(false);
    expect(isPartialPass({ ...partial, source: undefined })).toBe(false);
  });

  it('başarısız ya da teknik hatalı test varsa değil', () => {
    expect(isPartialPass({ ...partial, counts: { passed: 1, failed: 1, error: 0 } })).toBe(false);
    expect(isPartialPass({ ...partial, counts: { passed: 1, failed: 0, error: 1 } })).toBe(false);
  });

  it('geçen test yoksa değil', () => {
    expect(isPartialPass({ ...partial, counts: { passed: 0, failed: 0, error: 0 } })).toBe(false);
  });

  it('ajanın başka bir kararında değil', () => {
    for (const agentVerdict of ['passed', 'failed', 'inconclusive', 'blocked'] as const)
      expect(isPartialPass({ ...partial, agentVerdict }), agentVerdict).toBe(false);
    expect(isPartialPass({ ...partial, agentVerdict: null })).toBe(false);
    expect(isPartialPass({ ...partial, agentVerdict: undefined })).toBe(false);
  });

  it('koşu kaydından ve rapordan aynı kuralla okunur', () => {
    const agent = { verdict: 'partial', notes: null, evidenceRefs: [] } as const;
    expect(runPartialPass({ verdictSource: 'agent', agentVerdict: agent, counts })).toBe(true);
    expect(runPartialPass({ verdictSource: 'engine', agentVerdict: agent, counts })).toBe(false);
    expect(runPartialPass({ counts })).toBe(false);
    expect(reportPartialPass({ verdict: { source: 'agent', agent }, counts })).toBe(true);
    expect(reportPartialPass({ verdict: { source: 'agent', agent: null }, counts })).toBe(false);
    expect(
      reportPartialPass({
        verdict: { source: 'agent', agent },
        counts: { passed: 1, failed: 1, error: 0 },
      }),
    ).toBe(false);
  });

  it('koşu kaydı türetilmiş adı taşıyabilir; yokluğu da geçerlidir', () => {
    expect(TestRun.shape.partialPass.safeParse(true).success).toBe(true);
    expect(TestRun.shape.partialPass.safeParse(undefined).success).toBe(true);
  });
});
