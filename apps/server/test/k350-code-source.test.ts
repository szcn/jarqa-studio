/**
 * K-350: the second source of code knowledge (knowledge cards) and the switch between the two
 * (`STUDIO_KNOWLEDGE_CODE_SOURCE=studio|kb|both`). Through the real app against the in-process
 * fake Hindsight. Synthetic "Favoriler" cards only: no company content.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KnowledgeBankListResponse,
  KnowledgeGatewayStatus,
  KnowledgeSource,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_KNOWLEDGE_GATEWAY, loadConfig } from '../src/config.ts';
import {
  bankMatches,
  CODE_SOURCE_TEXT,
  codeSourceOfBank,
  codeSourceOfDocument,
  codeSourceOn,
} from '../src/knowledge/code-source.ts';
import type { KnowledgeGateway } from '../src/knowledge/gateway.ts';
import { cardMetadata } from '../src/knowledge/markdown.ts';
import { post } from './chat-helpers.ts';
import { startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

const JIRA = 'ext-jira-company';
const CODE = 'ext-fav-code-local';
const OLD_CARDS = 'ext-cards-fav';
const J1 = 'jira/s0a1b2c3d/10001';
const README = 'git/favorites-service/README.md';
const OLD_CARD = 'markdown/old/rules/limit.md';
const CARD_BANK = 'tst-fav-cards';

const card = (front: string, body: string): string => `---\n${front}\n---\n${body}\n`;
const RULE = card(
  [
    'id: rule.fav-api.favorite-limit',
    'type: rule',
    'title: Favori sınırı',
    'domain: fav-api',
    'kind: validation',
    'trust: verified',
    'verification:',
    '  by: artifact',
    "  at: '2026-12-24'",
    '  unverified_claims: []',
    '  gaps: []',
    'sources:',
    '- repo: artifact',
    "  commit: 'abc1234'",
    '  refs:',
    '  - https://example.invalid/repo/src/abc1234/',
    'generator: artifact_cards',
    'relations:',
    '  part_of:',
    '  - process.fav-api.add-favorite',
  ].join('\n'),
  '# Favori sınırı\n\nFavoriler kuralı: bir üye en çok 500 ilanı favoriye ekler (`FavoriteService.cs:40-62`).',
);
const STEP = card(
  [
    'id: step.fav-api.10-add-favorite',
    'type: step',
    'title: Favoriye ekleme adımı',
    'domain: fav-api',
    'process: add-favorite',
    'trust: unverified',
    'verification:',
    '  by: artifact',
    "  at: '2026-12-24'",
    '  unverified_claims:',
    "  - 'Favoriler bildirimi gönderildiği koddan doğrulanmadı.'",
    '  gaps:',
    "  - 'Favoriler kuyruğunun tüketicisi bu depoda değil.'",
    "  - 'Hata kodları kartlanmadı.'",
  ].join('\n'),
  '# Favoriye ekleme adımı\n\nFavoriler düğmesine basınca ilan listeye eklenir.',
);
const NOT_A_CARD = '# Favoriler deposu\n\nFavoriler kart deposunun kullanım notu.\n';

interface Ctx {
  app: FastifyInstance;
  hs: FakeHindsight;
  gateway: KnowledgeGateway;
  store: string;
}

type CodeSource = NonNullable<typeof DEFAULT_KNOWLEDGE_GATEWAY.codeSource>;

async function setup(codeSource?: Partial<CodeSource>): Promise<Ctx> {
  const root = tempDir('k350-root-');
  const store = path.join(root, 'fav-kb');
  const files: Record<string, string> = {
    'domains/fav-api/processes/add-favorite/rules/favorite-limit.md': RULE,
    'domains/fav-api/processes/add-favorite/steps/10-add-favorite.md': STEP,
    'README.md': NOT_A_CARD,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(store, rel)), { recursive: true });
    writeFileSync(path.join(store, rel), text);
  }
  const hs = new FakeHindsight();
  const doc = (id: string, text: string, metadata: Record<string, string>) =>
    [id, { id, text, context: null, metadata, tags: [] as string[], timestamp: null }] as [
      string,
      FakeDoc,
    ];
  hs.banks.set(JIRA, {
    settings: {},
    docs: new Map([
      doc(J1, 'Favoriler kuralı: sınır 500 ilan.', { source_type: 'jira', area: 'business_rules' }),
    ]),
  });
  hs.banks.set(CODE, {
    settings: {},
    docs: new Map([doc(README, 'Favoriler servisi açıklaması.', { source_type: 'git' })]),
  });
  // A card bank another instance ingested before cards carried `code_source`.
  hs.banks.set(OLD_CARDS, {
    settings: {},
    docs: new Map([
      doc(OLD_CARD, 'Favoriler eski kartı: sınır kuralı.', { source_type: 'markdown' }),
    ]),
  });
  const { app } = await startApp({
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [root],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off',
        gateway: {
          ...DEFAULT_KNOWLEDGE_GATEWAY,
          attachedBanks: ['ext-*'],
          ...(codeSource
            ? { codeSource: { mode: 'studio', kbBanks: [], codeBanks: [], ...codeSource } }
            : {}),
        },
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  return { app, hs, gateway: app.studio.knowledge!.gateway, store };
}

async function cardSource(ctx: Ctx, cards = true): Promise<KnowledgeSource> {
  const res = await post(ctx.app, '/api/knowledge/sources', {
    kind: 'markdown',
    name: 'Favoriler kartları',
    location: { type: 'directory', path: ctx.store },
    collection: 'fav-kb',
    scope: 'fav-cards',
    area: 'domain_knowledge',
    contentPolicy: 'external_model_allowed',
    options: { cards },
  });
  expect(res.statusCode, res.body).toBe(201);
  const source = KnowledgeSource.parse(res.json());
  const sync = await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {});
  expect(sync.statusCode, sync.body).toBe(202);
  await ctx.app.studio.knowledge!.engine.settled();
  return source;
}

const recall = (ctx: Ctx) =>
  ctx.gateway.recall({
    query: 'favoriler',
    privacyMode: 'company_and_code_derived',
    audience: 'agent',
    agentId: 'ui-test-expert',
    maxResults: 30,
  });

const RULE_ID = 'markdown/fav-kb/domains/fav-api/processes/add-favorite/rules/favorite-limit.md';
const STEP_ID = 'markdown/fav-kb/domains/fav-api/processes/add-favorite/steps/10-add-favorite.md';
const ids = (r: { documents: { documentId: string }[] }) =>
  r.documents.map((d) => d.documentId).sort();

describe('K-350: the switch (pure)', () => {
  it('bank patterns, and which source is on under each mode', () => {
    expect(bankMatches('jqs-acme-kb', ['jqs-acme-kb'])).toBe(true);
    expect(bankMatches('jqs-acme-kb-portal', ['jqs-acme-kb*'])).toBe(true);
    expect(bankMatches('jqs-acme', ['jqs-acme-kb*'])).toBe(false);
    expect(bankMatches('jqs-acme-kb', [])).toBe(false);
    expect([codeSourceOn('studio', 'studio'), codeSourceOn('studio', 'kb')]).toEqual([true, false]);
    expect([codeSourceOn('kb', 'studio'), codeSourceOn('kb', 'kb')]).toEqual([false, true]);
    expect([codeSourceOn('both', 'studio'), codeSourceOn('both', 'kb')]).toEqual([true, true]);
  });

  it('a whole bank: by name first, else by what writes to it; a mixed bank is neither', () => {
    const none = { kbBanks: [], codeBanks: [] };
    const cards = { kind: 'markdown' as const, options: { cards: true } };
    const plain = { kind: 'markdown' as const, options: { cards: false } };
    const git = { kind: 'git' as const, options: {} };
    expect(codeSourceOfBank('b', [cards, cards], none)).toBe('kb');
    expect(codeSourceOfBank('b', [git], none)).toBe('studio');
    expect(codeSourceOfBank('b', [cards, plain], none)).toBeNull();
    expect(codeSourceOfBank('b', [git, cards], none)).toBeNull();
    expect(codeSourceOfBank('b', [plain], none)).toBeNull();
    expect(codeSourceOfBank('b', [], none)).toBeNull(); // attached, not named
    expect(codeSourceOfBank('x-kb', [], { kbBanks: ['x-kb'], codeBanks: [] })).toBe('kb');
    expect(codeSourceOfBank('x-code', [], { kbBanks: [], codeBanks: ['x-*'] })).toBe('studio');
    expect(codeSourceOfBank('x-kb', [git], { kbBanks: ['x-kb'], codeBanks: ['x-*'] })).toBe('kb');
  });

  it('a document: its own metadata first, then its bank; other knowledge is not code', () => {
    const of = (
      sourceType: 'git' | 'markdown' | 'jira' | null,
      documentId: string,
      metadata: Record<string, string>,
      bank: 'studio' | 'kb' | null = null,
    ) => codeSourceOfDocument({ sourceType, documentId, metadata, bank });
    expect(of('markdown', 'markdown/c/a.md', { code_source: 'kb' })).toBe('kb');
    expect(of('git', README, {})).toBe('studio');
    expect(of(null, README, {})).toBe('studio');
    expect(of('markdown', 'markdown/c/a.md', {})).toBeNull();
    expect(of('jira', J1, {})).toBeNull();
    expect(of('markdown', 'markdown/c/a.md', {}, 'kb')).toBe('kb');
    expect(of('markdown', 'markdown/c/a.md', { code_source: 'kb' }, 'studio')).toBe('kb');
    expect(CODE_SOURCE_TEXT.kb).not.toBe(CODE_SOURCE_TEXT.studio);
  });

  it('the environment: studio by default; the three values and the bank lists', () => {
    const base = { STUDIO_KNOWLEDGE_ENABLED: '1', STUDIO_KNOWLEDGE_URL: 'http://127.0.0.1:8928' };
    expect(loadConfig(base).knowledge?.gateway?.codeSource).toEqual({
      mode: 'studio',
      kbBanks: [],
      codeBanks: [],
    });
    expect(
      loadConfig({
        ...base,
        STUDIO_KNOWLEDGE_CODE_SOURCE: 'both',
        STUDIO_KNOWLEDGE_KB_BANKS: 'jqs-acme-kb*, jqs-cards',
        STUDIO_KNOWLEDGE_CODE_BANKS: 'jqs-portal-code-local',
      }).knowledge?.gateway?.codeSource,
    ).toEqual({
      mode: 'both',
      kbBanks: ['jqs-acme-kb*', 'jqs-cards'],
      codeBanks: ['jqs-portal-code-local'],
    });
    expect(() => loadConfig({ ...base, STUDIO_KNOWLEDGE_CODE_SOURCE: 'hepsi' })).toThrow();
    expect(() => loadConfig({ ...base, STUDIO_KNOWLEDGE_KB_BANKS: 'Büyük Harf' })).toThrow(
      /STUDIO_KNOWLEDGE_KB_BANKS/,
    );
  });
});

describe('K-350: a card', () => {
  it('its id, type, trust and gaps become metadata; no URL does', () => {
    const yaml = (front: Record<string, unknown> | null) => cardMetadata(front);
    const verified = yaml({
      id: 'rule.fav-api.favorite-limit',
      type: 'Rule',
      kind: 'validation',
      trust: 'verified',
      verification: { by: 'artifact', gaps: [], unverified_claims: [] },
      sources: [{ refs: ['https://example.invalid/x'] }],
      generator: 'artifact_cards',
      relations: { part_of: ['process.fav-api.add-favorite'] },
    })!;
    expect(verified).toMatchObject({
      code_source: 'kb',
      card_id: 'rule.fav-api.favorite-limit',
      card_type: 'rule',
      card_kind: 'validation',
      trust: 'verified',
      verified_by: 'artifact',
      card_generator: 'artifact_cards',
      part_of: 'process.fav-api.add-favorite',
    });
    expect(verified.verification_status).toBeUndefined();
    expect(verified.gaps).toBeUndefined();
    expect(JSON.stringify(verified)).not.toContain('example.invalid');
    const unverified = yaml({
      id: 'step.fav-api.10-add',
      type: 'step',
      trust: 'unverified',
      verification: { gaps: ['A yok.', 'B yok.'], unverified_claims: ['C doğrulanmadı.'] },
    })!;
    expect(unverified).toMatchObject({
      trust: 'unverified',
      verification_status: 'unverified',
      gaps: 'A yok. | B yok.',
      unverified_claims: 'C doğrulanmadı.',
    });
    // No trust written is not "verified"; the refresh form keeps its gaps under `changed`.
    expect(yaml({ id: 'term.fav.x', type: 'term' })).toMatchObject({
      verification_status: 'unverified',
    });
    expect(yaml({ id: 'term.fav.x', type: 'term', changed: { gaps: ['D yok.'] } })!.gaps).toBe(
      'D yok.',
    );
    // Not a card.
    expect(yaml(null)).toBeNull();
    expect(yaml({ title: 'Not' })).toBeNull();
    expect(yaml({ id: 'tek-parca', type: 'rule' })).toBeNull();
    expect(yaml({ id: 'rule.fav.x' })).toBeNull();
  });

  it('a card source takes cards only and writes their metadata to its own bank', async () => {
    const ctx = await setup();
    const source = await cardSource(ctx);
    expect(source.options.cards).toBe(true);
    expect(ctx.hs.docIds(CARD_BANK).sort()).toEqual([RULE_ID, STEP_ID]);
    const docs = ctx.hs.banks.get(CARD_BANK)!.docs;
    expect(docs.get(RULE_ID)!.metadata).toMatchObject({
      source_type: 'markdown',
      code_source: 'kb',
      card_id: 'rule.fav-api.favorite-limit',
      card_type: 'rule',
      trust: 'verified',
      domain: 'fav-api',
      commit: 'abc1234',
      title: 'Favori sınırı',
    });
    expect(docs.get(RULE_ID)!.metadata.verification_status).toBeUndefined();
    expect(docs.get(STEP_ID)!.metadata).toMatchObject({
      trust: 'unverified',
      verification_status: 'unverified',
      process: 'add-favorite',
      gaps: 'Favoriler kuyruğunun tüketicisi bu depoda değil. | Hata kodları kartlanmadı.',
      unverified_claims: 'Favoriler bildirimi gönderildiği koddan doğrulanmadı.',
    });
    expect(JSON.stringify([...docs.values()].map((d) => d.metadata))).not.toContain(
      'example.invalid',
    );
  });

  it('a changed card is retained again; an unchanged one is not', async () => {
    const ctx = await setup();
    const source = await cardSource(ctx);
    const before = ctx.hs.retainedIds().length;
    writeFileSync(
      path.join(ctx.store, 'domains/fav-api/processes/add-favorite/rules/favorite-limit.md'),
      RULE.replace('500 ilanı', '750 ilanı'),
    );
    const sync = await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {});
    expect(sync.statusCode, sync.body).toBe(202);
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.retainedIds().slice(before)).toEqual([RULE_ID]);
    expect(ctx.hs.banks.get(CARD_BANK)!.docs.get(RULE_ID)!.text).toContain('750 ilanı');
  });

  it('without card mode the same directory is plain Markdown (as before)', async () => {
    const ctx = await setup({ mode: 'kb' });
    await cardSource(ctx, false);
    const docs = ctx.hs.banks.get(CARD_BANK)!.docs;
    expect(docs.size).toBe(3);
    expect(docs.get(RULE_ID)!.metadata.code_source).toBeUndefined();
    // Not code knowledge: the switch does not touch it.
    const r = await recall(ctx);
    expect(r.documents.find((d) => d.documentId === RULE_ID)).toMatchObject({ codeDerived: false });
  });
});

describe('K-350: what is read under each value', () => {
  it('studio (default): Studio code documents; the card bank is not asked', async () => {
    const ctx = await setup();
    await cardSource(ctx);
    const r = await recall(ctx);
    expect(ids(r)).toEqual([README, J1, OLD_CARD].sort());
    expect(ctx.hs.recalls(CARD_BANK)).toHaveLength(0);
    expect(r.filtered.code_source_off).toBe(1);
    expect(r.documents.find((d) => d.documentId === README)).toMatchObject({
      codeDerived: true,
      codeSource: 'studio',
    });
    expect(r.documents.find((d) => d.documentId === J1)!.codeSource ?? null).toBeNull();
    const status = KnowledgeGatewayStatus.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' })).json(),
    );
    expect(status.codeSource).toBe('studio');
    const banks = KnowledgeBankListResponse.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/gateway/banks' })).json(),
    );
    expect(banks.items.find((b) => b.bank === CARD_BANK)).toMatchObject({
      codeSource: 'kb',
      codeSourceActive: false,
    });
    expect(banks.items.find((b) => b.bank === JIRA)!.codeSource ?? null).toBeNull();
  });

  it('kb: cards with their source and trust; Studio code documents are dropped; other knowledge stays', async () => {
    const ctx = await setup({ mode: 'kb' });
    await cardSource(ctx);
    const r = await recall(ctx);
    expect(ids(r)).toEqual([J1, RULE_ID, STEP_ID, OLD_CARD].sort());
    // The attached code bank is not named, so it was asked and its document dropped one by one.
    expect(ctx.hs.recalls(CODE)).toHaveLength(1);
    expect(r.filtered.code_source_off).toBe(1);
    const byId = new Map(r.documents.map((d) => [d.documentId, d]));
    expect(byId.get(RULE_ID)).toMatchObject({
      codeDerived: true,
      codeSource: 'kb',
      verification: 'source',
      role: 'technical_doc',
      domain: 'fav-api',
    });
    // An unverified card is never read as a fact of the product.
    expect(byId.get(STEP_ID)).toMatchObject({
      codeSource: 'kb',
      verification: 'unverified',
      role: 'ai_suggestion',
    });
  });

  it('kb with the banks named: the Studio code bank is not asked; an older card bank is a card bank', async () => {
    const ctx = await setup({ mode: 'kb', codeBanks: [CODE], kbBanks: ['ext-cards-*'] });
    await cardSource(ctx);
    const r = await recall(ctx);
    expect(ctx.hs.recalls(CODE)).toHaveLength(0);
    expect(ids(r)).toEqual([J1, RULE_ID, STEP_ID, OLD_CARD].sort());
    expect(r.documents.find((d) => d.documentId === OLD_CARD)).toMatchObject({
      codeDerived: true,
      codeSource: 'kb',
    });
    // The same named card bank is off under `studio`.
    const studio = await setup({ mode: 'studio', kbBanks: ['ext-cards-*'] });
    const s = await recall(studio);
    expect(studio.hs.recalls(OLD_CARDS)).toHaveLength(0);
    expect(ids(s)).toEqual([README, J1].sort());
  });

  it('both: the two sources together, each named', async () => {
    const ctx = await setup({ mode: 'both' });
    await cardSource(ctx);
    const r = await recall(ctx);
    expect(ids(r)).toEqual([README, J1, RULE_ID, STEP_ID, OLD_CARD].sort());
    expect(r.filtered.code_source_off ?? 0).toBe(0);
    const sources = new Map(r.documents.map((d) => [d.documentId, d.codeSource ?? null]));
    expect(sources.get(README)).toBe('studio');
    expect(sources.get(RULE_ID)).toBe('kb');
    expect(sources.get(J1)).toBeNull();
  });

  it('an agent does not open a document of the source that is off; a person still does', async () => {
    const ctx = await setup();
    await cardSource(ctx);
    const read = (audience: 'agent' | 'user') =>
      ctx.gateway.document({
        bank: CARD_BANK,
        documentId: RULE_ID,
        privacyMode: 'company_and_code_derived',
        audience,
      });
    expect(await read('agent')).toEqual({ ok: false, reason: 'code_source_off' });
    const user = await read('user');
    expect(user.ok).toBe(true);
    if (user.ok) expect(user.value.document).toMatchObject({ codeSource: 'kb', codeDerived: true });
  });
});
