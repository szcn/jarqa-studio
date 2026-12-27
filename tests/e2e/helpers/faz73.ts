import type { Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KnowledgeSource, KnowledgeSyncRun } from '../../../packages/contracts/src/index.ts';
import { expect } from './fixtures.ts';
import type { Backend } from './server.ts';

/**
 * FAZ 7.3 E2E: a temporary, synthetic Markdown root (never a real
 * knowledge base) and the environment that turns the knowledge module on in the test server.
 * The server gets an in-process fake Hindsight (see test-server.ts): no port, no keychain, no
 * Docker. `STUDIO_KNOWLEDGE_URL` must be a loopback origin to pass the config check; it is never
 * dialled (the port is one of this session's own, in case anything ever did).
 */
export const KB_ROOT = path.join(
  realpathSync(os.tmpdir()),
  `jarqa-studio-e2e-kb-${process.env.STUDIO_E2E_PORT_BASE ?? '8911'}`,
);
/**
 * The only dump root the test server allows (`STUDIO_KNOWLEDGE_DUMP_ROOTS`): a temporary
 * directory with a small synthetic `jira.jsonl`. Set explicitly, so the server's default
 * (real dumps) is never offered or read.
 */
export const DUMP_ROOT = path.join(
  realpathSync(os.tmpdir()),
  `jarqa-studio-e2e-dump-${process.env.STUDIO_E2E_PORT_BASE ?? '8911'}`,
);
const NEVER_DIALLED = `http://127.0.0.1:${Number(process.env.STUDIO_E2E_PORT_BASE ?? 8911) + 1}`;

export function knowledgeEnv(
  over: { profile?: 'local' | 'subscription' | 'unknown'; retainMs?: number; reject?: string } = {},
): Record<string, string> {
  return {
    STUDIO_KNOWLEDGE_ENABLED: '1',
    STUDIO_KNOWLEDGE_URL: NEVER_DIALLED,
    STUDIO_KNOWLEDGE_ROOTS: KB_ROOT,
    STUDIO_KNOWLEDGE_DUMP_ROOTS: DUMP_ROOT,
    // No git root (the server's default, K-200), whatever the shell has set.
    STUDIO_KNOWLEDGE_GIT_ROOTS: '',
    STUDIO_KNOWLEDGE_PROFILE_PROBE: 'off',
    STUDIO_E2E_KNOWLEDGE_PROFILE: over.profile ?? 'subscription',
    ...(over.retainMs ? { STUDIO_E2E_KNOWLEDGE_RETAIN_MS: String(over.retainMs) } : {}),
    ...(over.reject ? { STUDIO_E2E_KNOWLEDGE_REJECT: over.reject } : {}),
  };
}

/** A made-up value shaped like a credential, to tell a masked copy from an unmasked one. */
export const FAKE_SECRET = 'Hunter2-ornek-9911';
export const FAKE_EMAIL = 'ornek.kisi@example.test';

const doc = (title: string, body: string, more = '') =>
  `---\ntitle: ${title}\nversion: "3"\n${more}---\n# ${title}\n\n${body}\n`;

/**
 * KB_ROOT: favoriler/ — 4 documents that go in, 1 with a broken front matter, 1 restricted, a
 * `.env` and a `secrets.md` that are never read. yerel/ — one document for a `local_only`
 * source. DUMP_ROOT: the synthetic Jira dump.
 */
export function writeKnowledgeFixture(): void {
  rmSync(KB_ROOT, { recursive: true, force: true });
  const fav = path.join(KB_ROOT, 'favoriler');
  mkdirSync(path.join(fav, 'alt'), { recursive: true });
  mkdirSync(path.join(KB_ROOT, 'yerel'), { recursive: true });
  writeFileSync(
    path.join(fav, 'kurallar.md'),
    doc(
      'Favori kuralları',
      [
        'Bir kullanıcı en çok 200 ilan favorileyebilir. Sınır aşılınca en eski favori silinmez, işlem reddedilir.',
        `Sorular için: ${FAKE_EMAIL}`,
        `Test ortamı parolası: password=${FAKE_SECRET}`,
        'Bkz. [tıkla](https://evil.example/kurallar) <img src=x onerror="window.__pwned=1">',
      ].join('\n\n'),
    ),
  );
  writeFileSync(
    path.join(fav, 'limitler.md'),
    doc(
      'Favori limitleri',
      'Misafir kullanıcı favori ekleyemez; giriş istenir. Üye kullanıcı için sınır 200 ilandır ve ilan yayından kalkınca favori listesinde pasif görünür.',
    ),
  );
  writeFileSync(
    path.join(fav, 'reddedilen.md'),
    doc(
      'Reddedilen belge',
      'Bu belge yalnız sahte bilgi servisinin belge düzeyinde ret yanıtını sınamak içindir; içeriği sıradan bir favori notudur.',
    ),
  );
  writeFileSync(
    path.join(fav, 'alt', 'silme.md'),
    doc(
      'Favori silme',
      'Favoriden çıkarma anında olur ve geri alınamaz. İlan silinirse favori kaydı da otuz gün sonra temizlenir.',
    ),
  );
  writeFileSync(path.join(fav, 'bozuk.md'), '---\ntitle: [kapanmayan\n---\n\nGövde burada.\n');
  writeFileSync(
    path.join(fav, 'kisitli.md'),
    doc('Kısıtlı not', 'Bu not bankaya alınmaz.', 'access: restricted\n'),
  );
  writeFileSync(path.join(fav, '.env'), 'ORNEK=1\n');
  writeFileSync(path.join(fav, 'secrets.md'), '# okunmaz\n');
  writeFileSync(
    path.join(KB_ROOT, 'yerel', 'mimari.md'),
    doc(
      'Favoriler servisi mimarisi',
      'Favoriler servisi ilan kimliklerini kullanıcı başına bir kümede tutar; okuma yolu önbellekten, yazma yolu kuyruk üzerinden geçer.',
    ),
  );
  // The dump root must exist when a server starts: the source list names existing roots only.
  writeJiraDumpFixture();
}

/* ----------------------------------------------------- synthetic Jira dump */

/** A made-up Jira site; only its origin is used (`knowledgeSiteId`), it is never dialled. */
const JIRA_SITE = 'https://favoriler-ornek.example.test';
type Rec = Record<string, unknown>;
const text = (value: string) => ({ type: 'text', text: value });
const para = (...content: Rec[]) => ({ type: 'paragraph', content });
const adf = (...content: Rec[]) => ({ type: 'doc', version: 1, content });

function issue(n: number, over: Rec): Rec {
  const id = String(70000 + n);
  const record: Rec = {
    key: `FAV-${n}`,
    id,
    self: `${JIRA_SITE}/rest/api/3/issue/${id}`,
    browse_url: `${JIRA_SITE}/browse/FAV-${n}`,
    project: { key: 'FAV', name: 'Favoriler' },
    issuetype: 'Story',
    is_subtask: false,
    status: 'Done',
    status_category: 'done',
    resolution: 'Fixed',
    priority: 'Medium',
    summary: `Favori kaydı ${n}`,
    description: adf(para(text(`Favoriler açıklaması ${n}.`))),
    acceptance_criteria: {},
    parent_key: null,
    epic_key: null,
    components: ['Liste'],
    labels: [],
    fixVersions: [],
    created: '2026-11-01T10:00:00.000+0300',
    updated: '2026-11-20T10:00:00.000+0300',
    resolutiondate: null,
    subtasks: [],
    issuelinks: [],
    comments: [],
    comments_seen: 0,
    restricted_comments_skipped: 0,
    remote_links: [],
    attachments: [],
    exported_at: '2026-12-20T10:00:00Z',
    ...over,
  };
  record.content_hash = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  return record;
}

/** The Jira dump documents: a story with criteria, a defect, and a restricted (skipped) one. */
export const JIRA_DUMP_STORY = 'FAV-1';
export const JIRA_DUMP_RESTRICTED = 'FAV-3';

/**
 * `<DUMP_ROOT>/jira.jsonl` + `manifest.json` (complete, with the file's bytes, lines and sha256,
 * as `dokum.py` writes it). Three made-up issues; nothing here comes from a real dump.
 */
export function writeJiraDumpFixture(): void {
  rmSync(DUMP_ROOT, { recursive: true, force: true });
  mkdirSync(DUMP_ROOT, { recursive: true });
  const records = [
    issue(1, {
      summary: 'Favori sınırı 200 ilan',
      description: adf(
        para(text('Üye en çok 200 ilan favorileyebilir. ')),
        para(
          text('Ayrıntı: [tıkla](https://evil.example/fav) <img src=x onerror="window.__pwned=1">'),
        ),
      ),
      acceptance_criteria: {
        customfield_10100: {
          name: 'Kabul kriterleri',
          value: adf(para(text('201. ilanda işlem reddedilir ve uyarı gösterilir.'))),
        },
      },
    }),
    issue(2, {
      issuetype: 'Bug',
      summary: 'Favoriden çıkarma listeyi yenilemiyor',
      description: adf(para(text('Favoriden çıkarılan ilan liste yenilenene kadar görünür.'))),
    }),
    issue(3, { summary: 'Gizli kayıt', labels: ['confidential'] }),
  ];
  const body = records.map((record) => `${JSON.stringify(record)}\n`).join('');
  writeFileSync(path.join(DUMP_ROOT, 'jira.jsonl'), body);
  writeFileSync(
    path.join(DUMP_ROOT, 'manifest.json'),
    JSON.stringify({
      script: 'dokum.py',
      status: 'complete',
      counts: { truncated_by_max_issues: 0 },
      outputs: {
        'jira.jsonl': {
          bytes: Buffer.byteLength(body),
          lines: records.length,
          sha256: createHash('sha256').update(body).digest('hex'),
        },
      },
    }),
  );
}

export function removeKnowledgeFixture(): void {
  rmSync(KB_ROOT, { recursive: true, force: true });
  rmSync(DUMP_ROOT, { recursive: true, force: true });
}

async function send<T>(studio: Backend, method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(`${studio.url}/api/knowledge${url}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status} ${text}`);
  return JSON.parse(text) as T;
}

export function createSource(
  studio: Backend,
  over: {
    name?: string;
    dir?: string;
    collection?: string;
    scope?: string;
    contentPolicy?: 'external_model_allowed' | 'local_only';
  } = {},
): Promise<KnowledgeSource> {
  return send<KnowledgeSource>(studio, 'POST', '/sources', {
    kind: 'markdown',
    name: over.name ?? 'Favoriler bilgi notları',
    location: { type: 'directory', path: path.join(KB_ROOT, over.dir ?? 'favoriler') },
    collection: over.collection ?? 'favoriler',
    scope: over.scope ?? 'kb-favoriler',
    area: 'business_rules',
    contentPolicy: over.contentPolicy ?? 'external_model_allowed',
  });
}

export const declareProfile = (studio: Backend, declared: 'local' | 'subscription') =>
  send<unknown>(studio, 'PUT', '/profile', { declared });

export const listRuns = (studio: Backend) =>
  send<{ items: KnowledgeSyncRun[] }>(studio, 'GET', '/runs');

/** The /knowledge sections (FAZ 7.4 first step; `apps/web/src/knowledge/tabs.ts`). */
export type KnowledgeSection =
  'overview' | 'sources' | 'documents' | 'history' | 'explorer' | 'settings';

/**
 * Opens /knowledge (on `section`, through the address: `?tab=`; the overview has none) and
 * waits for the ready screen.
 */
export async function openKnowledge(
  page: Page,
  section: KnowledgeSection = 'overview',
): Promise<void> {
  await page.goto(section === 'overview' ? '/knowledge' : `/knowledge?tab=${section}`);
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await expect(page.getByTestId('knowledge-page')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId(`knowledge-tab-${section}`)).toHaveAttribute(
    'aria-selected',
    'true',
  );
}

/** Opens a /knowledge section by its tab, as the user does. */
export async function knowledgeTab(page: Page, section: KnowledgeSection): Promise<void> {
  const tab = page.getByTestId(`knowledge-tab-${section}`);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId(`knowledge-panel-${section}`)).toBeVisible();
}

/** Requests the page made for a document's stored text (`…/documents/content`). */
export function trackContentReads(page: Page): string[] {
  const reads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/knowledge/documents/content')
      reads.push(request.url());
  });
  return reads;
}
