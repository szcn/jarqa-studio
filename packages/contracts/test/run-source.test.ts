import { describe, expect, it } from 'vitest';
import {
  mergeRunSourceNotes,
  mergeRunSources,
  RunSourceNote,
  runSourceNoteLines,
  runSourceNoteText,
  RUN_SOURCES_MAX,
  RunSource,
  RunSourceKind,
  RunSourceOrigin,
  RunSourceReadPayload,
  RunSourceReason,
  RunSources,
  runSourceKindText,
  runSourceLines,
  runSourceOriginText,
  runSourceReasonText,
  runSourceSummary,
  SaveDesignTokenRequest,
  SourcesOverview,
  TestRun,
} from '../src/index.ts';

/* K-445: bir koşunun baktığı kaynaklar. İçerik ve adres taşımaz; her değer uydurmadır. */

const source = (more: Partial<RunSource> = {}): RunSource => ({
  id: 'a-1',
  issueKey: 'SRC-1',
  kind: 'sheet',
  origin: 'attachment',
  name: 'fiyat-tablosu.xlsx',
  state: 'read',
  reason: null,
  sizeBytes: 1200,
  ...more,
});

describe('RunSource', () => {
  it('okunan ve okunamayan kaynak', () => {
    expect(RunSource.parse(source())).toEqual(source());
    const unread = source({
      kind: 'other',
      state: 'unreadable',
      reason: 'unsupported_type',
      format: 'xls',
    });
    expect(RunSource.parse(unread)).toEqual(unread);
  });

  it('içerik, adres ya da yol taşıyan alan kabul edilmez', () => {
    for (const extra of ['url', 'path', 'content', 'href', 'token'])
      expect(RunSource.safeParse({ ...source(), [extra]: 'x' }).success, extra).toBe(false);
    for (const id of ['', 'A-1', 'a/1', '../a', 'a'.repeat(41)])
      expect(RunSource.safeParse(source({ id })).success, id).toBe(false);
    expect(RunSource.safeParse(source({ issueKey: 'src-1' })).success).toBe(false);
    expect(RunSource.safeParse(source({ name: 'iki\nsatır' })).success).toBe(false);
    expect(RunSource.safeParse(source({ sizeBytes: -1 })).success).toBe(false);
  });

  it('durum ile neden birbirini tutar', () => {
    expect(RunSource.safeParse(source({ state: 'read', reason: 'damaged' })).success).toBe(false);
    expect(RunSource.safeParse(source({ state: 'unreadable', reason: null })).success).toBe(false);
  });

  it('liste sınırlıdır; koşuda ve raporda isteğe bağlıdır', () => {
    const many = Array.from({ length: RUN_SOURCES_MAX + 1 }, (_, i) => source({ id: `a-${i}` }));
    expect(RunSources.safeParse(many).success).toBe(false);
    expect(RunSources.safeParse(many.slice(1)).success).toBe(true);
    expect(TestRun.shape.sources.safeParse(undefined).success).toBe(true);
    expect(TestRun.shape.sources.safeParse([source()]).success).toBe(true);
  });
});

describe('mergeRunSources', () => {
  it('aynı işin aynı kaynağı yeniden okununca yenisi kalır; başka işin kaynağı ayrıdır', () => {
    const old = source({ state: 'unreadable', reason: 'unavailable', kind: 'other' });
    const merged = mergeRunSources(
      [old, source({ id: 'a-2' }), source({ issueKey: 'SRC-2' })],
      [source()],
    );
    expect(merged.map(({ issueKey, id, state }) => `${issueKey}/${id}/${state}`)).toEqual([
      'SRC-1/a-2/read',
      'SRC-2/a-1/read',
      'SRC-1/a-1/read',
    ]);
  });

  it('sınırı aşmaz: en yeniler kalır', () => {
    const known = Array.from({ length: RUN_SOURCES_MAX }, (_, i) => source({ id: `a-${i}` }));
    const merged = mergeRunSources(known, [source({ id: 'f-1', kind: 'figma' })]);
    expect(merged).toHaveLength(RUN_SOURCES_MAX);
    expect(merged.at(-1)?.id).toBe('f-1');
    expect(RunSources.safeParse(merged).success).toBe(true);
  });
});

describe('metinler', () => {
  it('her tür, köken ve nedenin kısa bir Türkçe karşılığı var; uzun tire yok', () => {
    const texts = [
      ...RunSourceKind.options.map(runSourceKindText),
      ...RunSourceOrigin.options.map(runSourceOriginText),
      ...RunSourceReason.options.flatMap((reason) =>
        RunSourceKind.options.map((kind) => runSourceReasonText({ kind, reason })),
      ),
    ];
    for (const text of texts) {
      expect(text.length, text).toBeGreaterThan(1);
      expect(text.length, text).toBeLessThan(90);
      expect(text, text).not.toMatch(/[—–]|undefined/);
    }
    expect(runSourceReasonText({ kind: 'pdf', reason: null })).toBe('');
  });

  it('neden, kaynağın hizmetini adıyla söyler', () => {
    expect(runSourceReasonText({ kind: 'figma', reason: 'not_connected' })).toBe(
      'Figma bağlı değil',
    );
    expect(runSourceReasonText({ kind: 'zeplin', reason: 'not_found' })).toBe(
      'Zeplin’de bulunamadı: silinmiş olabilir ya da belirtecin sahibi görmüyor',
    );
    expect(runSourceReasonText({ kind: 'pdf', reason: 'not_found' })).toBe('Kaynak bulunamadı');
    expect(runSourceReasonText({ kind: 'zeplin', reason: 'archived' })).toBe(
      'Zeplin projesi arşivlenmiş',
    );
    expect(runSourceReasonText({ kind: 'zeplin', reason: 'not_connected' })).toBe(
      'Zeplin bağlı değil',
    );
    expect(runSourceReasonText({ kind: 'google', reason: 'login_required' })).toBe(
      'Google girişi gerekiyor',
    );
    expect(runSourceReasonText({ kind: 'other', reason: 'unsupported_type', format: 'xls' })).toBe(
      'Bu tür okunmuyor (xls)',
    );
  });
});

describe('rapor satırları', () => {
  it('ad, tür ve köken, okundu ya da neden okunamadı', () => {
    const sources = [
      source(),
      source({ id: 'a-2', name: 'uzun.csv', truncated: true }),
      source({
        id: 'f-1',
        kind: 'figma',
        origin: 'description',
        name: 'Ödeme',
        state: 'unreadable',
        reason: 'not_connected',
        sizeBytes: null,
      }),
    ];
    expect(runSourceLines(sources)).toEqual([
      {
        id: 'SRC-1-a-1',
        name: 'fiyat-tablosu.xlsx',
        detail: 'Tablo · Ek',
        read: true,
        leftOut: false,
        status: 'Okundu',
      },
      {
        id: 'SRC-1-a-2',
        name: 'uzun.csv',
        detail: 'Tablo · Ek',
        read: true,
        leftOut: false,
        status: 'Okundu (kısaltılarak)',
      },
      {
        id: 'SRC-1-f-1',
        name: 'Ödeme',
        detail: 'Figma · Açıklamadaki bağlantı',
        read: false,
        leftOut: false,
        status: 'Okunamadı: Figma bağlı değil',
      },
    ]);
    expect(runSourceSummary(sources)).toBe('3 kaynak: 2 okundu, 1 okunamadı');
  });

  it('bilerek okunmayan (önceki test raporu) okunamayandan ayrı sayılır ve ayrı söylenir', () => {
    const sources = [
      source(),
      source({
        id: 'a-9',
        kind: 'other',
        name: 'Test Raporu.html',
        state: 'unreadable',
        reason: 'test_report',
      }),
    ];
    expect(runSourceLines(sources)[1]).toMatchObject({
      read: false,
      leftOut: true,
      status: 'Bilerek okunmadı: önceki bir test raporu; karar ondan etkilenmesin',
    });
    expect(runSourceSummary(sources)).toBe('2 kaynak: 1 okundu, 0 okunamadı, 1 bilerek okunmadı');
  });

  it('koşu birden çok işe baktıysa satır işini de söyler', () => {
    const lines = runSourceLines([source(), source({ issueKey: 'SRC-2' })]);
    expect(lines.map((line) => line.detail)).toEqual(['SRC-1 · Tablo · Ek', 'SRC-2 · Tablo · Ek']);
    expect(new Set(lines.map((line) => line.id)).size).toBe(2);
  });
});

describe('belirteç ve olay', () => {
  it('belirteç: tek satır, boşluksuz, kırpılır; fazladan alan yok', () => {
    expect(SaveDesignTokenRequest.parse({ token: '  figd_abc-123 \n' })).toEqual({
      token: 'figd_abc-123',
    });
    for (const token of ['', ' ', 'a b', 'a\nb', 'ç', 'x'.repeat(4001)])
      expect(SaveDesignTokenRequest.safeParse({ token }).success, token).toBe(false);
    expect(SaveDesignTokenRequest.safeParse({ token: 'abc', provider: 'figma' }).success).toBe(
      false,
    );
  });

  it('özet iki sağlayıcıyı da taşır; belirtecin kendisi yok', () => {
    const overview = {
      secureStoreAvailable: true,
      providers: [
        { provider: 'figma', tokenStored: true },
        { provider: 'zeplin', tokenStored: false },
      ],
    };
    expect(SourcesOverview.parse(overview)).toEqual(overview);
    expect(SourcesOverview.safeParse({ ...overview, providers: [] }).success).toBe(false);
  });

  it('iş düzeyindeki not: okunamadı, okunmadı, eksik kaldı (K-441)', () => {
    const failed = { issueKey: 'SRC-1', state: 'failed', reason: 'rate_limited' } as const;
    const notRead = { issueKey: 'SRC-1', state: 'not_read', reason: null } as const;
    const incomplete = { issueKey: 'SRC-2', state: 'incomplete', reason: null } as const;
    for (const note of [failed, notRead, incomplete])
      expect(RunSourceNote.parse(note)).toEqual(note);
    // Neden yalnız "okunamadı" ile gelir.
    expect(RunSourceNote.safeParse({ ...failed, reason: null }).success).toBe(false);
    expect(RunSourceNote.safeParse({ ...notRead, reason: 'unavailable' }).success).toBe(false);
    expect(runSourceNoteText(failed)).toBe('Kaynaklar okunamadı: Jira hız sınırına ulaşıldı');
    expect(runSourceNoteText({ ...failed, reason: 'time_limit' })).toBe(
      'Kaynaklar okunamadı: Okuma süresi doldu',
    );
    expect(runSourceNoteText({ ...failed, reason: 'not_connected' })).toBe(
      'Kaynaklar okunamadı: Jira bağlı değil',
    );
    expect(runSourceNoteText(notRead)).toContain('Kaynaklar okunmadı: işin Jira’da eki var');
    expect(runSourceNoteText(incomplete, true)).toContain('Kaynakların tamamı okunamadı (SRC-2): ');
    // Birden çok iş varsa satır iş anahtarını taşır.
    expect(runSourceNoteLines([failed]).map(({ text }) => text)).toEqual([
      'Kaynaklar okunamadı: Jira hız sınırına ulaşıldı',
    ]);
    expect(runSourceNoteLines([failed, incomplete])[0]!.text).toContain('(SRC-1)');
    // İşin yeni okuması eski notunu siler; başka işin notu kalır.
    expect(mergeRunSourceNotes([failed, incomplete], 'SRC-1', null)).toEqual([incomplete]);
    expect(mergeRunSourceNotes([failed, incomplete], 'SRC-1', notRead)).toEqual([
      incomplete,
      notRead,
    ]);
    // Eklemeli: notsuz eski koşu kaydı ve eski kaynak kaydı olduğu gibi okunur.
    expect(TestRun.shape.sourceNotes.safeParse(undefined).success).toBe(true);
  });

  it('kısaltılarak okunan kaynak nedenini söyler (K-443)', () => {
    const source = RunSource.parse({
      id: 'l-1',
      issueKey: 'SRC-1',
      kind: 'figma',
      origin: 'description',
      name: 'Ödeme',
      state: 'read',
      reason: null,
      sizeBytes: 0,
      truncated: true,
      truncatedReason: 'render_failed',
    });
    expect(runSourceLines([source])[0]!.status).toBe(
      'Okundu (kısaltılarak): Tasarımın görseli çizilemedi',
    );
    expect(runSourceLines([{ ...source, truncatedReason: undefined }])[0]!.status).toBe(
      'Okundu (kısaltılarak)',
    );
    expect(RunSourceReason.options).toContain('time_limit');
  });

  it('run.source.read olayı kaynağın adını taşımaz', () => {
    const payload = {
      issueKey: 'SRC-1',
      agentRunId: 'run-1',
      conversationId: null,
      kind: 'sheet',
      state: 'read',
      reason: null,
      sizeBytes: 1200,
      durationMs: 35,
    };
    expect(RunSourceReadPayload.parse(payload)).toEqual(payload);
    expect(RunSourceReadPayload.safeParse({ ...payload, name: 'fiyat.xlsx' }).success).toBe(false);
  });
});
