/**
 * FAZ 7.3 extension (K-215, K-216): Jira ↔ code change documents from a SYNTHETIC repository's
 * history (no model), the hardened `git log` allow-list, and the Markdown `stripCodeBlocks`
 * option (adapter, preview count, PATCH). Every key, path and message here is invented.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KnowledgeSource,
  KnowledgeSourceOptions,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import type { AdapterSource, SourceEntry } from '../src/knowledge/adapter.ts';
import { keyPattern, keysOf } from '../src/knowledge/changes.ts';
import { CodegenCache } from '../src/knowledge/codegen.ts';
import type { CodeModel } from '../src/knowledge/codegen.ts';
import { GitAdapter } from '../src/knowledge/git.ts';
import { assertReadOnly, parseChangeLog } from '../src/knowledge/gitread.ts';
import { MarkdownAdapter, stripCodeBlocks } from '../src/knowledge/markdown.ts';
import { post } from './chat-helpers.ts';
import { commitAll, FIXTURE_SECRET, git, makeRepo, trapScript, writeFiles } from './git-fixture.ts';
import { startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

const signal = new AbortController().signal;

class NoModel implements CodeModel {
  readonly model = 'none';
  readonly label = 'none';
  calls = 0;
  async generate(): Promise<string> {
    this.calls += 1;
    throw new Error('no model in this test');
  }
}

/** Synthetic two-service repository with keyed commits (SYN-*, OTR-*), a merge and noise. */
function repoWithHistory() {
  const root = tempDir('chg-root-');
  const repo = path.join(root, 'demo-repo');
  makeRepo(repo, {
    'README.md': '# demo\n',
    'orders/package.json': '{"name":"orders-service"}',
    'orders/src/order.ts': 'export const LIMIT = 3;\n',
    'billing/package.json': '{"name":"billing-service"}',
    'billing/src/bill.ts': 'export const TAX = 18;\n',
  });
  writeFiles(repo, {
    'orders/src/order.ts': 'export const LIMIT = 5; // SECRET_BODY_LINE\nexport const X = 1;\n',
  });
  const c1 = commitAll(repo, `SYN-1 sipariş sınırı password=${FIXTURE_SECRET}`);
  writeFiles(repo, {
    'billing/src/bill.ts': 'export const TAX = 20;\n',
    '.env': `TOKEN=${FIXTURE_SECRET}\n`,
  });
  const c2 = commitAll(repo, 'OTR-7: fatura vergisi\n\nGövde: ayrıca SYN-1 ile ilgili');
  writeFiles(repo, { 'docs/notes.txt': 'UTF-8 notu\n' });
  commitAll(repo, 'UTF-8 kodlama notu');
  // A key that only a merge carries: its files come from the merge's first-parent diff.
  git(repo, 'checkout', '-q', '-b', 'feature');
  writeFiles(repo, { 'orders/src/new.ts': 'export const N = 1;\n' });
  commitAll(repo, 'ara iş');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', 'feature', '-m', 'Merge feature/SYN-9 into main');
  return { root, repo, c1, c2 };
}

function adapterFor(root: string) {
  const model = new NoModel();
  const adapter = new GitAdapter({
    roots: [root],
    model,
    cache: new CodegenCache(null),
    allowGenerate: async () => true,
    now: () => new Date('2026-12-20T10:00:00.000Z'),
  });
  return { adapter, model };
}

function gitSource(dir: string, options: Record<string, unknown> = {}): AdapterSource {
  return {
    id: 'src-chg',
    kind: 'git',
    name: 'demo',
    location: { type: 'directory', path: dir },
    collection: 'demo-repo',
    scope: 'code-demo',
    area: 'domain_knowledge',
    contentPolicy: 'local_only',
    options: KnowledgeSourceOptions.parse({ codeDocs: 'off', ...options }),
  };
}

const changeEntries = (entries: SourceEntry[]): SourceEntry[] =>
  entries.filter((e) => e.documentId.includes('/changes/'));

describe('git change documents (K-215)', () => {
  it('finds keys, renders commits, files by service and diffstat; no code, no body, secret masked', async () => {
    const { root, repo, c1, c2 } = repoWithHistory();
    const { adapter, model } = adapterFor(root);
    const source = gitSource(repo, { jiraKeys: ['SYN', 'OTR'] });
    const list = await adapter.enumerate(source, signal);
    expect(list.complete).toBe(true);
    const changes = changeEntries(list.entries);
    expect(changes.map((e) => e.documentId).sort()).toEqual([
      'git/demo-repo/changes/OTR-7.md',
      'git/demo-repo/changes/SYN-1.md',
      'git/demo-repo/changes/SYN-9.md',
    ]);
    const syn1 = changes.find((e) => e.documentId.endsWith('SYN-1.md'))!;
    const fetched = await adapter.fetch(source, syn1, signal);
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    const md = fetched.markdown;
    // Both commits that name SYN-1 (one in its body), newest first, short ids.
    expect(md).toContain(`\`${c2.slice(0, 10)}\``);
    expect(md).toContain(`\`${c1.slice(0, 10)}\``);
    const section = md.slice(md.indexOf('## Commitler'));
    expect(section.indexOf(c2.slice(0, 10))).toBeLessThan(section.indexOf(c1.slice(0, 10)));
    // Grouped by service (manifest directory), with line counts and a diffstat.
    expect(md).toContain('### orders');
    expect(md).toContain('### billing');
    expect(md).toContain('- orders/src/order.ts (+2 −1)');
    expect(md).toContain('- billing/src/bill.ts (+1 −1)');
    expect(md).toMatch(/- Dosya: 2; satır \+3 −2/);
    expect(md).toContain('- Servis / modül: billing, orders');
    expect(md).toContain('- Verification status: source');
    // Never code, never a commit body, never the excluded file's name, never the secret.
    expect(md).not.toContain('SECRET_BODY_LINE');
    expect(md).not.toContain('LIMIT');
    expect(md).not.toContain('Gövde');
    expect(md).not.toContain('.env');
    expect(md).toContain('Kuralla dışarıda bırakılan dosya (adı yazılmadı): 1');
    expect(md).not.toContain(FIXTURE_SECRET);
    expect(md).not.toContain('synthetic@example.test');
    expect(fetched.meta.commit).toBe(`${c1.slice(0, 12)}..${c2.slice(0, 12)}`);
    expect(fetched.meta.extra).toMatchObject({
      jira_key: 'SYN-1',
      repository: 'demo-repo',
      verification_status: 'source',
      commit_count: '2',
    });
    expect(fetched.meta.extra?.source_files).toBe('billing/src/bill.ts, orders/src/order.ts');
    // A merge-only key: the merge's first-parent change.
    const syn9 = await adapter.fetch(
      source,
      changes.find((e) => e.documentId.endsWith('SYN-9.md'))!,
      signal,
    );
    expect(syn9.ok && syn9.markdown).toContain('- orders/src/new.ts (+1 −0)');
    expect(syn9.ok && syn9.markdown).toContain('birleştirme');
    expect(model.calls).toBe(0);
  });

  it('jiraKeys restricts the projects; without it any key pattern; [] turns change documents off', async () => {
    const { root, repo } = repoWithHistory();
    const { adapter } = adapterFor(root);
    const only = changeEntries(
      (await adapter.enumerate(gitSource(repo, { jiraKeys: ['OTR'] }), signal)).entries,
    );
    expect(only.map((e) => e.documentId)).toEqual(['git/demo-repo/changes/OTR-7.md']);
    const any = changeEntries((await adapter.enumerate(gitSource(repo), signal)).entries);
    // The open pattern also takes look-alikes (UTF-8): why real sources set jiraKeys.
    expect(any.map((e) => e.documentId.split('/').pop()).sort()).toEqual([
      'OTR-7.md',
      'SYN-1.md',
      'SYN-9.md',
      'UTF-8.md',
    ]);
    // Retain order: change documents, then code-derived, then direct documents (K-215).
    const ordered = (
      await adapter.enumerate(gitSource(repo, { jiraKeys: ['SYN'], codeDocs: 'always' }), signal)
    ).entries.map((e) => (e.documentId.includes('/changes/') ? 'c' : e.derived ? 'g' : 'd'));
    expect(ordered.join('')).toMatch(/^c+g+d+$/);
    const off = changeEntries(
      (await adapter.enumerate(gitSource(repo, { jiraKeys: [] }), signal)).entries,
    );
    expect(off).toEqual([]);
  });

  it('incremental: only a key whose commit set changed gets a new hash', async () => {
    const { root, repo } = repoWithHistory();
    const { adapter } = adapterFor(root);
    const source = gitSource(repo, { jiraKeys: ['SYN', 'OTR'] });
    const hashes = async () =>
      Object.fromEntries(
        changeEntries((await adapter.enumerate(source, signal)).entries).map((e) => [
          e.documentId.split('/').pop(),
          e.sourceHash,
        ]),
      );
    const before = await hashes();
    writeFiles(repo, { 'billing/src/bill.ts': 'export const TAX = 21;\n' });
    commitAll(repo, 'OTR-7 düzeltme');
    writeFiles(repo, { 'README.md': '# demo 2\n' });
    commitAll(repo, 'anahtarsız değişiklik');
    const after = await hashes();
    expect(after['OTR-7.md']).not.toBe(before['OTR-7.md']);
    expect(after['SYN-1.md']).toBe(before['SYN-1.md']);
    expect(after['SYN-9.md']).toBe(before['SYN-9.md']);
  });

  it('git log: the history scan never runs textconv, an external diff or hooks; the repository is untouched', async () => {
    const { root, repo } = repoWithHistory();
    // Committed first: the test's own git would run the traps.
    writeFiles(repo, { '.gitattributes': '* diff=evil\n' });
    writeFiles(repo, { 'orders/src/order.ts': 'export const LIMIT = 6;\n' });
    commitAll(repo, 'SYN-2 attributes');
    const marker = path.join(root, 'trap-ran');
    const trap = trapScript(root, 'trap.sh', marker);
    git(repo, 'config', 'diff.external', trap);
    git(repo, 'config', 'diff.evil.textconv', trap);
    git(repo, 'config', 'core.fsmonitor', trap);
    git(repo, 'config', 'log.showSignature', 'true');
    git(repo, 'config', 'gpg.program', trap);
    git(repo, 'config', 'color.ui', 'always');
    const { adapter } = adapterFor(root);
    const source = gitSource(repo, { jiraKeys: ['SYN'] });
    const entries = changeEntries((await adapter.enumerate(source, signal)).entries);
    for (const entry of entries) {
      const fetched = await adapter.fetch(source, entry, signal);
      expect(fetched.ok && fetched.markdown).not.toContain(String.fromCharCode(27));
    }
    expect(entries.length).toBe(3);
    expect(existsSync(marker)).toBe(false);
  });

  it('only log reads with an explicit format and safe options pass the allow-list', () => {
    const id = 'a'.repeat(40);
    expect(assertReadOnly(['log', '-1', '--no-show-signature', '--format=%H', id, '--', 'x'])).toBe(
      'log',
    );
    const ok = [
      'log',
      '-z',
      '--numstat',
      '--no-ext-diff',
      '--no-textconv',
      '--format=%H',
      '-E',
      '--grep=(A|B)-[1-9]',
      id,
      '--',
    ];
    expect(assertReadOnly(ok)).toBe('log');
    for (const bad of [
      ['log', id],
      ['log', '--format=%H', '--output=/tmp/x', id],
      ['log', '--format=%H', '-p', id],
      ['log', '--format=%H', '--ext-diff', id],
      ['log', '--format=%H', '--textconv', id],
      ['log', '--format=%H', '--numstat', id],
      ['log', '--format=%H', 'HEAD'],
      ['log', '--format=%H', '--exec=sh', id],
    ])
      expect(() => assertReadOnly(bad)).toThrow(/not allowed|needs/);
  });

  it('parses the -z numstat log (binary files, merges, odd names)', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const out =
      `\x1e${a}\x1f${b} ${'c'.repeat(40)}\x1f2026-12-01T10:00:00+03:00\x1fMerge SYN-3\n\x1f\0\n1\t2\tx y.ts\0-\t-\tlogo.png\0` +
      `\x1e${b}\x1f\x1f2026-11-01T10:00:00Z\x1fSYN-4 ilk\n\x1f\0`;
    const commits = parseChangeLog(out);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatchObject({ commit: a, merge: true, message: 'Merge SYN-3' });
    expect(commits[0]!.files).toEqual([
      { path: 'x y.ts', added: 1, deleted: 2 },
      { path: 'logo.png', added: null, deleted: null },
    ]);
    expect(commits[0]!.at).toBe('2026-12-01T07:00:00.000Z');
    expect(commits[1]).toMatchObject({ merge: false, files: [] });
    const p = keyPattern(['SYN']);
    expect(keysOf('SYN-1, XSYN-2, SYN-03, syn-4, SYN-5x, (SYN-6)', p.match)).toEqual([
      'SYN-1',
      'SYN-6',
    ]);
  });
});

/* ---------------------------------------------------------- stripCodeBlocks */

const CARD = `# Kart

Kural: en fazla 3 sipariş.

\`\`\`kotlin
fun limit() = 3
val secret = "x"
\`\`\`

- Madde

    devamı (liste paragrafı, kod değil)

~~~
plain
~~~

Girintili kod:

    const a = 1;
    const b = 2;

Satır içi \`LIMIT\` kalır.

\`\`\`sql
SELECT 1;
`;

describe('Markdown stripCodeBlocks (K-216)', () => {
  it('replaces fenced and indented blocks with one placeholder line (language, line count)', () => {
    const { text, count } = stripCodeBlocks(CARD);
    expect(count).toBe(4);
    expect(text).toContain('*[kod bloğu çıkarıldı · dil: kotlin · 2 satır]*');
    expect(text).toContain('*[kod bloğu çıkarıldı · dil: belirtilmemiş · 1 satır]*');
    expect(text).toContain('*[kod bloğu çıkarıldı · dil: belirtilmemiş · 2 satır]*');
    // An unclosed fence runs to the end.
    expect(text).toContain('*[kod bloğu çıkarıldı · dil: sql · 1 satır]*');
    for (const code of ['fun limit', 'secret', 'plain', 'const a', 'SELECT'])
      expect(text).not.toContain(code);
    expect(text).toContain('devamı (liste paragrafı, kod değil)');
    expect(text).toContain('Satır içi `LIMIT` kalır.');
    expect(text).toContain('Kural: en fazla 3 sipariş.');
    expect(stripCodeBlocks('düz metin').count).toBe(0);
  });

  it('the adapter strips when the option is on; turning it on re-reads the document', async () => {
    const root = tempDir('md-strip-');
    const dir = path.join(root, 'kb');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'card.md'), CARD);
    const adapter = new MarkdownAdapter({ roots: [root] });
    const src = (strip: boolean): AdapterSource => ({
      id: 's',
      kind: 'markdown',
      name: 'kb',
      location: { type: 'directory', path: dir },
      collection: 'kb',
      scope: 'kb-demo',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
      options: KnowledgeSourceOptions.parse({ stripCodeBlocks: strip }),
    });
    const off = (await adapter.enumerate(src(false), signal)).entries[0]!;
    const on = (await adapter.enumerate(src(true), signal)).entries[0]!;
    expect(on.sourceHash).not.toBe(off.sourceHash);
    const plain = await adapter.fetch(src(false), off);
    expect(plain.ok && plain.markdown).toContain('fun limit');
    expect(plain.ok && plain.codeBlocksStripped).toBeFalsy();
    const stripped = await adapter.fetch(src(true), on);
    expect(stripped.ok && stripped.markdown).not.toContain('fun limit');
    expect(stripped.ok && stripped.codeBlocksStripped).toBe(4);
  });
});

/* ------------------------------------------------------------------ routes */

describe('routes: change documents and stripCodeBlocks', () => {
  async function setup() {
    const { root, repo } = repoWithHistory();
    const mdRoot = tempDir('md-root-');
    mkdirSync(path.join(mdRoot, 'kb'));
    writeFileSync(path.join(mdRoot, 'kb', 'card.md'), CARD);
    const hs = new FakeHindsight();
    const probe = new FakeProbe();
    probe.observed = 'local';
    const { app } = await startApp({
      config: {
        knowledge: {
          enabled: true,
          url: 'http://127.0.0.1:8928',
          timeoutMs: 2000,
          roots: [mdRoot],
          gitRoots: [root],
          bankPrefix: 'tst',
          concurrency: 1,
          maxDocsPerRun: 50,
          retainTimeoutMs: 60_000,
          profileProbe: 'off' as const,
        },
      },
      knowledge: {
        apiKey: async () => FAKE_KEY,
        fetch: hs.fetch,
        profileProbe: probe,
        codeModel: new NoModel(),
        retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
        sleep: async () => {},
      },
    });
    const put = await app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'local' },
    });
    expect(put.statusCode).toBe(200);
    return { app, hs, repo, mdRoot };
  }

  it('a git source with jiraKeys ingests change documents into its -local bank', async () => {
    const { app, hs, repo } = await setup();
    const res = await post(app, '/api/knowledge/sources', {
      kind: 'git',
      name: 'demo',
      location: { type: 'directory', path: repo },
      collection: 'demo-repo',
      scope: 'code-demo',
      area: 'domain_knowledge',
      contentPolicy: 'local_only',
      options: { codeDocs: 'off', jiraKeys: ['SYN', 'OTR'] },
    });
    expect(res.statusCode, res.body).toBe(201);
    const source = KnowledgeSource.parse(res.json());
    expect(source.options.jiraKeys).toEqual(['SYN', 'OTR']);
    const plan = KnowledgeSyncPlan.parse(
      (await post(app, `/api/knowledge/sources/${source.id}/preview`, {})).json(),
    );
    expect(plan.counts.new).toBe(4); // README + 3 change documents
    const started = await post(app, `/api/knowledge/sources/${source.id}/sync`, {});
    expect(started.statusCode, started.body).toBe(202);
    await app.studio.knowledge!.engine.settled();
    const run = KnowledgeSyncRun.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/knowledge/runs/${KnowledgeSyncRun.parse(started.json()).id}`,
        })
      ).json(),
    );
    expect(run.status).toBe('completed');
    expect(hs.docIds('tst-code-demo-local')).toEqual([
      'git/demo-repo/README.md',
      'git/demo-repo/changes/OTR-7.md',
      'git/demo-repo/changes/SYN-1.md',
      'git/demo-repo/changes/SYN-9.md',
    ]);
    const doc = hs.banks.get('tst-code-demo-local')!.docs.get('git/demo-repo/changes/SYN-1.md')!;
    expect(doc.metadata.jira_key).toBe('SYN-1');
    expect(doc.metadata.content_policy).toBe('local_only');
    // PATCH: the key list is editable; a project removed drops its documents on the next sync.
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${source.id}`,
      payload: { options: { codeDocs: 'off', jiraKeys: ['SYN'] } },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    const again = KnowledgeSyncPlan.parse(
      (await post(app, `/api/knowledge/sources/${source.id}/preview`, {})).json(),
    );
    expect(again.counts.deleted).toBe(1);
    expect(again.counts.unchanged).toBe(3);
  });

  it('a Markdown source accepts stripCodeBlocks on create and PATCH; the preview counts the blocks', async () => {
    const { app, hs, mdRoot } = await setup();
    const res = await post(app, '/api/knowledge/sources', {
      kind: 'markdown',
      name: 'kb',
      location: { type: 'directory', path: path.join(mdRoot, 'kb') },
      collection: 'kb',
      scope: 'kb-demo',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
    });
    const source = KnowledgeSource.parse(res.json());
    expect(source.options.stripCodeBlocks).toBe(false);
    const before = KnowledgeSyncPlan.parse(
      (await post(app, `/api/knowledge/sources/${source.id}/preview`, {})).json(),
    );
    expect(before.codeBlocksStripped).toBe(0);
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${source.id}`,
      payload: { options: { stripCodeBlocks: true } },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(KnowledgeSource.parse(patched.json()).options.stripCodeBlocks).toBe(true);
    const plan = KnowledgeSyncPlan.parse(
      (await post(app, `/api/knowledge/sources/${source.id}/preview`, {})).json(),
    );
    expect(plan.codeBlocksStripped).toBe(4);
    const started = await post(app, `/api/knowledge/sources/${source.id}/sync`, {});
    expect(started.statusCode, started.body).toBe(202);
    await app.studio.knowledge!.engine.settled();
    const doc = hs.banks.get('tst-kb-demo')!.docs.get('markdown/kb/card.md')!;
    expect(doc.text).not.toContain('fun limit');
    expect(doc.text).toContain('kod bloğu çıkarıldı');
  });

  it('K-218: an existing bank keeps its configuration; a local_only bank is always forced off', async () => {
    const { app, hs, mdRoot, repo } = await setup();
    const sync = async (id: string) => {
      const started = await post(app, `/api/knowledge/sources/${id}/sync`, {});
      expect(started.statusCode, started.body).toBe(202);
      await app.studio.knowledge!.engine.settled();
    };
    const md = KnowledgeSource.parse(
      (
        await post(app, '/api/knowledge/sources', {
          kind: 'markdown',
          name: 'kb',
          location: { type: 'directory', path: path.join(mdRoot, 'kb') },
          collection: 'kb',
          scope: 'kb-demo',
          area: 'domain_knowledge',
          contentPolicy: 'external_model_allowed',
        })
      ).json(),
    );
    await sync(md.id);
    const kb = hs.banks.get('tst-kb-demo')!;
    expect(kb.settings.enable_observations).toBe(true);
    // An operator turns observations off on the bank; the next sync must not turn them on.
    kb.settings.enable_observations = false;
    writeFileSync(path.join(mdRoot, 'kb', 'card.md'), `${CARD}\nEk satır.\n`);
    await sync(md.id);
    expect(hs.retainedIds().filter((id) => id === 'markdown/kb/card.md')).toHaveLength(2);
    expect(hs.banks.get('tst-kb-demo')!.settings.enable_observations).toBe(false);
    // A local_only bank: forced off on every run, whatever was changed.
    const git = KnowledgeSource.parse(
      (
        await post(app, '/api/knowledge/sources', {
          kind: 'git',
          name: 'demo',
          location: { type: 'directory', path: repo },
          collection: 'demo-repo',
          scope: 'code-demo',
          area: 'domain_knowledge',
          contentPolicy: 'local_only',
          options: { codeDocs: 'off', jiraKeys: ['OTR'] },
        })
      ).json(),
    );
    await sync(git.id);
    const local = hs.banks.get('tst-code-demo-local')!;
    expect(local.settings.enable_observations).toBe(false);
    local.settings.enable_observations = true;
    writeFiles(repo, { 'README.md': '# demo 3\n' });
    commitAll(repo, 'OTR-8 readme');
    await sync(git.id);
    expect(hs.banks.get('tst-code-demo-local')!.settings.enable_observations).toBe(false);
  });
});
