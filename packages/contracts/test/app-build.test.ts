import { describe, expect, it } from 'vitest';
import {
  APP_ACQUIRE_QUESTION_TEXT,
  APP_ACQUIRE_TEXT,
  APP_PHONE_REASON_TEXT,
  AppAcquireCode,
  AppAcquireQuestionReason,
  AppAcquireResult,
  AppAcquireToolRequest,
  AppBuildDefinitionFile,
  AppBuildsOverview,
  AppBuildWarningCode,
  AppPhoneReason,
  AppResolveCode,
  AppResolveRequest,
  appBuildWarningText,
  ExecutionEvent,
  JiraIssueKey,
  RunAppBuild,
  RunReport,
  SaveBitriseTokenRequest,
  StudioTool,
  TestRun,
  ToolCallOutcome,
} from '../src/index.ts';

const NOW = '2026-12-29T09:00:00.000Z';

const ANDROID = {
  slug: 'a1b2c3d4e5f60718',
  title: 'shop-android',
  platform: 'android',
  packages: ['com.example.shop.test'],
  workflows: ['deploy-to-bitrise'],
  branchTemplates: ['feature/{KEY}'],
};

const BUILD = {
  appSlug: 'a1b2c3d4e5f60718',
  appTitle: 'shop-android',
  platform: 'android',
  packageName: 'com.example.shop.test',
  versionName: '6.1.8',
  versionCode: '579',
  buildNumber: 1937,
  branch: 'feature/XYZ-6940',
  commit: 'abcdef012345',
  sha256: null,
  sizeBytes: 111_000_000,
};

describe('mobil build sözleşmesi', () => {
  it('Jira anahtarı tek tanımdır: common ve jira aynı şemayı verir', () => {
    expect(JiraIssueKey.parse('XYZ-6940')).toBe('XYZ-6940');
    expect(JiraIssueKey.safeParse('XYZ-0').success).toBe(false);
  });

  it('araç girdisi: anahtar zorunlu, bilinmeyen alan ve cihaz adında seçenek yok', () => {
    expect(AppAcquireToolRequest.parse({ issueKey: 'XYZ-6940' })).toEqual({ issueKey: 'XYZ-6940' });
    expect(
      AppAcquireToolRequest.parse({
        issueKey: 'XYZ-6940',
        device: 'emulator-5554',
        platform: 'android',
        buildNumber: 1850,
        clearData: true,
      }).buildNumber,
    ).toBe(1850);
    for (const bad of [
      {},
      { issueKey: 'xyz-1' },
      { issueKey: 'XYZ-1', url: 'https://app.bitrise.io/app/x' },
      { issueKey: 'XYZ-1', packageName: 'com.example.store' },
      { issueKey: 'XYZ-1', device: '-s' },
      { issueKey: 'XYZ-1', device: 'a\nb' },
      { issueKey: 'XYZ-1', device: ' ' },
      { issueKey: 'XYZ-1', buildNumber: 0 },
      { issueKey: 'XYZ-1', buildNumber: 1.5 },
      { issueKey: 'XYZ-1', platform: 'web' },
    ])
      expect(AppAcquireToolRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    // Yalnız seçim isteği cihaz ve veri temizleme almaz.
    expect(AppResolveRequest.safeParse({ issueKey: 'XYZ-1', device: 'x' }).success).toBe(false);
  });

  it('her kodun, soru nedeninin ve uyarının Türkçe metni var', () => {
    for (const code of AppAcquireCode.options) expect(APP_ACQUIRE_TEXT[code], code).toBeTruthy();
    for (const reason of AppAcquireQuestionReason.options)
      expect(APP_ACQUIRE_QUESTION_TEXT[reason], reason).toBeTruthy();
    for (const reason of AppPhoneReason.options)
      expect(APP_PHONE_REASON_TEXT[reason], reason).toBeTruthy();
    for (const code of AppBuildWarningCode.options)
      expect(appBuildWarningText({ code, buildNumbers: [] }), code).toBeTruthy();
    expect(APP_ACQUIRE_TEXT.platform_desteklenmiyor).toMatch(/iOS.*simülatör/s);
    expect(appBuildWarningText({ code: 'yorumdakinden_yeni', buildNumbers: [1409] })).toContain(
      'yorumdaki #1409',
    );
    expect(appBuildWarningText({ code: 'guncel_olmayabilir', buildNumbers: [1934, 1910] })).toMatch(
      /güncel kodu içermeyebilir.*#1934, #1910/,
    );
    // B5: build'ler işin öbür dalından da olabilir; metin tek bir dal söylemez.
    expect(appBuildWarningText({ code: 'guncel_olmayabilir', buildNumbers: [] })).not.toMatch(
      /dal/,
    );
    // Linksiz işte de çıkar (işin iki kendi dalında build varsa); metin linkten söz etmez.
    expect(appBuildWarningText({ code: 'farkli_dal', buildNumbers: [] })).not.toMatch(/link/i);
    // Seçim ucunun ret kodları aracınkilerle aynıdır; yalnız başarı kodu farklıdır.
    for (const code of AppResolveCode.options)
      if (code !== 'secildi') expect(AppAcquireCode.options).toContain(code);
  });

  it('tanım dosyası: izin listesi boş olamaz, dal kalıbında tek {KEY}, uygulama ve paket tekil', () => {
    // Bütün denemeler geçerli tek bir dosyadan türer: her biri yalnız kendi hatasıyla reddedilir.
    const valid = { apps: [ANDROID], automaticCommentAuthors: ['557058:uydurma-hesap_1'] };
    const accepts = (patch: object) =>
      AppBuildDefinitionFile.safeParse({ ...valid, ...patch }).success;
    expect(AppBuildDefinitionFile.parse(valid).downloadHosts).toEqual(['storage.googleapis.com']);
    const bad = (patch: object) => accepts({ apps: [{ ...ANDROID, ...patch }] });
    expect(bad({})).toBe(true);
    expect(bad({ packages: [] })).toBe(false);
    expect(bad({ packages: ['com.example.shop.test; rm'] })).toBe(false);
    expect(bad({ workflows: [] })).toBe(false);
    expect(bad({ branchTemplates: ['feature/'] })).toBe(false);
    expect(bad({ branchTemplates: ['{KEY}/{KEY}'] })).toBe(false);
    const templates = (n: number) => Array.from({ length: n }, (_, i) => `d${i}/{KEY}`);
    expect(bad({ branchTemplates: templates(5) })).toBe(true);
    expect(bad({ branchTemplates: templates(6) })).toBe(false);
    expect(bad({ branchTemplates: [] })).toBe(false);
    expect(bad({ branchTemplates: ['fix/{KEY}', 'fix/{KEY}'] })).toBe(false);
    expect(bad({ slug: '../etc' })).toBe(false);
    expect(bad({ productionPackages: ['com.example.store'] })).toBe(false);
    // iOS yalnız tanınır: iş akışı istemez.
    const ios = {
      ...ANDROID,
      slug: 'b2c3d4e5f6071829',
      platform: 'ios',
      packages: ['com.ornek.ios-dev'],
      workflows: [],
    };
    expect(accepts({ apps: [ANDROID, ios] })).toBe(true);
    const twice = (second: object) => accepts({ apps: [ANDROID, { ...ios, ...second }] });
    expect(twice({ slug: ANDROID.slug })).toBe(false);
    expect(twice({ packages: ANDROID.packages })).toBe(false);
    // Build numaraları uygulamalar arasında karşılaştırılamaz: platform başına tek uygulama.
    expect(twice({ platform: 'android', workflows: ['x'] })).toBe(false);
    for (const host of ['https://ornek.com', 'ornek.com/x', '*.googleapis.com', '127.0.0.1'])
      expect(accepts({ downloadHosts: [host] }), host).toBe(false);
    // Otomatik yorumun hesapları: zorunlu, en çok beş, tekil ve yalnız Jira hesap kimliği.
    const authors = (n: number) => Array.from({ length: n }, (_, i) => `hesap-${i}`);
    expect(accepts({ automaticCommentAuthors: authors(5) })).toBe(true);
    expect(accepts({ automaticCommentAuthors: ['a'.repeat(128)] })).toBe(true);
    for (const automaticCommentAuthors of [
      undefined,
      [],
      authors(6),
      ['hesap-1', 'hesap-1'],
      ['a'.repeat(129)],
      ['Ad Soyad'],
      ['kisi@ornek.com'],
      [''],
    ])
      expect(accepts({ automaticCommentAuthors }), String(automaticCommentAuthors)).toBe(false);
  });

  it('sonuçta kapalı alan yok: commit mesajı, adres ve kişi alanı şemadan düşer', () => {
    const result = AppAcquireResult.parse({
      code: 'kuruldu',
      appBuildId: 'ab-1',
      build: { ...BUILD, commitMessage: 'gizli', downloadUrl: 'https://ornek.test/x' },
      source: 'issue',
      warnings: [],
      candidates: [],
      questionReason: null,
    });
    expect(result.build).toEqual(BUILD);
  });

  it('eklemeler geriye uyumlu: eski koşu, rapor ve araç kaydı okunur; yenisi de', () => {
    expect(StudioTool.options).toContain('app.acquire');
    expect(TestRun.shape.appBuilds.safeParse(undefined).success).toBe(true);
    expect(RunReport.shape.run.shape.appBuilds.safeParse(undefined).success).toBe(true);
    const installed = RunAppBuild.parse({
      appBuildId: 'ab-1',
      issueKey: 'XYZ-6940',
      build: BUILD,
      source: 'issue',
      warnings: [{ code: 'veri_korundu', buildNumbers: [] }],
      device: 'Pixel_3a_API_31',
      installedAt: NOW,
    });
    expect(TestRun.shape.appBuilds.parse([installed])).toEqual([installed]);
    expect(RunReport.shape.run.shape.appBuilds.parse([installed])).toEqual([installed]);
    expect(
      ToolCallOutcome.parse({
        kind: 'app_build',
        code: 'secim_gerekli',
        appBuildId: null,
        build: null,
        source: null,
        warnings: [],
        candidates: [],
        questionReason: 'insan_yorumu',
      }).kind,
    ).toBe('app_build');
  });

  it('olay yalnız kimlik, durum ve kod taşır', () => {
    const event = ExecutionEvent.parse({
      v: 1,
      id: 'e1',
      sequence: 1,
      timestamp: NOW,
      sessionId: null,
      runId: null,
      agentId: null,
      stepId: null,
      type: 'app.build.changed',
      payload: {
        appBuildId: 'ab-1',
        agentRunId: 'r1',
        conversationId: null,
        state: 'finished',
        code: 'kuruldu',
        device: 'Pixel',
        issueKey: 'XYZ-1',
      },
    });
    expect(event.payload).toEqual({
      appBuildId: 'ab-1',
      agentRunId: 'r1',
      conversationId: null,
      state: 'finished',
      code: 'kuruldu',
    });
  });

  it('Bitrise belirteci yalnız istekte vardır; genel bakış yalnız var/yok söyler', () => {
    expect(SaveBitriseTokenRequest.parse({ token: '  uydurma-deger-1  ' }).token).toBe(
      'uydurma-deger-1',
    );
    for (const token of ['', '   ', 'a b', 'a\nb'])
      expect(SaveBitriseTokenRequest.safeParse({ token }).success).toBe(false);
    const overview = AppBuildsOverview.parse({
      enabled: true,
      tokenStored: true,
      token: 'sizmamali',
      secureStoreAvailable: true,
      apps: [{ slug: ANDROID.slug, title: ANDROID.title, platform: 'android', packages: [] }],
      items: [],
    });
    expect(JSON.stringify(overview)).not.toContain('sizmamali');
  });
});
