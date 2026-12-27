/**
 * FAZ 7.3 Git knowledge (K-200 – K-204): file selection and exclusions, the OpenAPI → Markdown
 * render, provenance metadata, the code-derived document cache, the read-only git invocation and
 * the K-183 guard on generation. SYNTHETIC repositories only (`git-fixture.ts`); the local model is
 * a test stub.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KnowledgeSourceOptions } from '@studio/contracts';
import { SourceError } from '../src/knowledge/adapter.ts';
import { ClaudeCodeModel } from '../src/knowledge/codegen-claude.ts';
import { cacheModelId } from '../src/knowledge/codegen.ts';
import { ProfileWatch } from '../src/knowledge/profile.ts';
import { ScriptedProvider } from './fake-provider.ts';
import type { AdapterSource, SourceEntry } from '../src/knowledge/adapter.ts';
import {
  CODE_DOC_KINDS,
  CodegenCache,
  codegenKey,
  detectServices,
  maskCodeSecrets,
  OllamaCodeModel,
  postProcess,
  selectExcerpts,
} from '../src/knowledge/codegen.ts';
import type { CodeModel } from '../src/knowledge/codegen.ts';
import { classifyPath, GitAdapter } from '../src/knowledge/git.ts';
import {
  assertReadOnly,
  GIT_SAFE_OPTIONS,
  GitReader,
  parseLsTree,
  systemGitRunner,
} from '../src/knowledge/gitread.ts';
import { hindsightMetadata } from '../src/knowledge/metadata.ts';
import { renderOpenApi } from '../src/knowledge/openapi.ts';
import { commitAll, FIXTURE_SECRET, git, makeRepo, trapScript, writeFiles } from './git-fixture.ts';
import { tempDir } from './helpers.ts';

const OPTIONS = { include: [], exclude: [] };

class StubModel implements CodeModel {
  readonly model = 'stub-model';
  readonly label = 'stub-model (test)';
  readonly prompts: string[] = [];
  fail = false;

  async generate(input: { system: string; prompt: string }): Promise<string> {
    this.prompts.push(input.prompt);
    if (this.fail) throw new Error('down');
    // Cites the first excerpt line it was given, and one line that does not exist.
    const ref = /^--- ([^:]+):(\d+)-(\d+) ---$/m.exec(input.prompt);
    return `\`\`\`markdown\n# Başlık\n\n## Kurallar\n\n1. Kullanıcı en fazla 500 favori ekleyebilir (${ref ? `${ref[1]}:${ref[2]}` : 'yok'}).\n2. Uydurma (src/nowhere.ts:999).\n\`\`\``;
  }
}

function source(dir: string, extra: Partial<AdapterSource> = {}): AdapterSource {
  return {
    id: 'src-1',
    kind: 'git',
    name: 'Favoriler kodu',
    location: { type: 'directory', path: dir },
    collection: 'favorites-service',
    scope: 'git-fav',
    area: 'domain_knowledge',
    contentPolicy: 'local_only',
    options: KnowledgeSourceOptions.parse({ codeDocs: 'always' }),
    ...extra,
  };
}

function setup(options: { allow?: boolean } = {}) {
  const root = tempDir('git-root-');
  const repo = path.join(root, 'favorites-service');
  const head = makeRepo(repo);
  const model = new StubModel();
  const gate = { allow: options.allow ?? true, asked: 0 };
  const adapter = new GitAdapter({
    roots: [root],
    model,
    cache: new CodegenCache(null),
    allowGenerate: async () => {
      gate.asked += 1;
      return gate.allow;
    },
    now: () => new Date('2026-12-20T10:00:00.000Z'),
  });
  return { root, repo, head, model, gate, adapter };
}

const signal = new AbortController().signal;

describe('git: file selection and exclusions', () => {
  it('classifies documents and refuses secrets, env, keys, build output, dot dirs, links, submodules', () => {
    expect(classifyPath('README.md', '100644', OPTIONS)).toEqual({ kind: 'markdown' });
    expect(classifyPath('docs/a.markdown', '100644', OPTIONS)).toEqual({ kind: 'markdown' });
    expect(classifyPath('api/openapi.yaml', '100644', OPTIONS)).toEqual({ kind: 'openapi' });
    expect(classifyPath('swagger-v2.json', '100644', OPTIONS)).toEqual({ kind: 'openapi' });
    expect(classifyPath('tests/fav.feature', '100644', OPTIONS)).toEqual({ kind: 'spec' });
    expect(classifyPath('src/a.ts', '100644', OPTIONS)).toEqual({ kind: 'other' });
    expect(classifyPath('.env', '100644', OPTIONS)).toEqual({ excluded: 'env', at: '.env' });
    expect(classifyPath('deploy/.env.production', '100644', OPTIONS)).toMatchObject({
      excluded: 'env',
    });
    expect(classifyPath('keys/jwt.pem', '100644', OPTIONS)).toMatchObject({ excluded: 'secret' });
    expect(classifyPath('config/secrets.yaml', '100644', OPTIONS)).toMatchObject({
      excluded: 'secret',
    });
    expect(classifyPath('id_rsa', '100644', OPTIONS)).toMatchObject({ excluded: 'secret' });
    expect(classifyPath('node_modules/x/README.md', '100644', OPTIONS)).toEqual({
      excluded: 'other',
      at: 'node_modules',
    });
    expect(classifyPath('web/dist/README.md', '100644', OPTIONS)).toEqual({
      excluded: 'other',
      at: 'web/dist',
    });
    expect(classifyPath('target/site/index.md', '100644', OPTIONS)).toMatchObject({
      excluded: 'other',
    });
    expect(classifyPath('.github/README.md', '100644', OPTIONS)).toMatchObject({
      excluded: 'other',
    });
    expect(classifyPath('.git/HEAD', '100644', OPTIONS)).toEqual({ excluded: 'git', at: '.git' });
    expect(classifyPath('docs/link.md', '120000', OPTIONS)).toMatchObject({
      excluded: 'outside_allowed',
    });
    expect(classifyPath('vendor-sub', '160000', OPTIONS)).toMatchObject({ excluded: 'other' });
    // The source's own patterns.
    expect(
      classifyPath('docs/old/a.md', '100644', { include: [], exclude: ['docs/old'] }),
    ).toMatchObject({ excluded: 'other' });
    expect(classifyPath('docs/a.md', '100644', { include: ['src/**'], exclude: [] })).toEqual({
      kind: 'other',
    });
  });

  it('parses ls-tree output (sizes, submodules, odd names)', () => {
    const out =
      '100644 blob ' +
      'a'.repeat(40) +
      '     12\tREADME.md\0' +
      '160000 commit ' +
      'b'.repeat(40) +
      '       -\tsub\0' +
      '100644 blob ' +
      'c'.repeat(40) +
      '      3\tdocs/a b\tc.md\0';
    expect(parseLsTree(out)).toEqual([
      { mode: '100644', type: 'blob', object: 'a'.repeat(40), size: 12, path: 'README.md' },
      { mode: '160000', type: 'commit', object: 'b'.repeat(40), size: null, path: 'sub' },
      { mode: '100644', type: 'blob', object: 'c'.repeat(40), size: 3, path: 'docs/a b\tc.md' },
    ]);
  });

  it('enumerates direct documents and code-derived ones; never raw code, never excluded files', async () => {
    const { repo, adapter } = setup();
    const en = await adapter.enumerate(source(repo), signal);
    expect(en.complete).toBe(true);
    const ids = en.entries.map((e) => e.documentId);
    expect(ids.filter((id) => !id.includes('company-knowledge'))).toEqual([
      'git/favorites-service/README.md',
      'git/favorites-service/docs/architecture.md',
      'git/favorites-service/docs/internal.md',
      'git/favorites-service/openapi.yaml',
      'git/favorites-service/tests/favorites.feature',
    ]);
    expect(ids.filter((id) => id.includes('company-knowledge'))).toEqual(
      CODE_DOC_KINDS.map(
        (k) => `git/favorites-service/company-knowledge/services/favorites-service/${k}.md`,
      ),
    );
    expect(en.entries.filter((e) => e.derived)).toHaveLength(7);
    expect(ids.some((id) => /\.ts$|\.env|\.pem|secrets|node_modules|dist|\.github/.test(id))).toBe(
      false,
    );
    expect(en.excluded).toEqual(
      expect.arrayContaining([
        { path: '.env', reason: 'env' },
        { path: '.env.production', reason: 'env' },
        { path: 'keys/jwt-signing.pem', reason: 'secret' },
        { path: 'config/secrets.yaml', reason: 'secret' },
        { path: 'node_modules', reason: 'other' },
        { path: 'dist', reason: 'other' },
        { path: '.github', reason: 'other' },
      ]),
    );
    // The blob id is the cheap change detector of a direct document.
    const readme = en.entries.find((e) => e.documentId.endsWith('/README.md'))!;
    expect(readme.sourceHash).toBe(git(repo, 'rev-parse', 'HEAD:README.md'));
    expect(readme.locator).toBe('README.md');
  });

  it('codeDocs: auto generates only for a service without documentation; off never', async () => {
    const { root, repo, adapter } = setup();
    const derived = async (dir: string, codeDocs: 'auto' | 'off') =>
      (
        await adapter.enumerate(
          source(dir, { options: KnowledgeSourceOptions.parse({ codeDocs }) }),
          signal,
        )
      ).entries.filter((e) => e.derived).length;
    expect(await derived(repo, 'auto')).toBe(0);
    expect(await derived(repo, 'off')).toBe(0);
    const bare = path.join(root, 'bare-service');
    makeRepo(bare, {
      'README.md': '# bare\n',
      'package.json': '{"name":"bare"}',
      'src/index.ts': 'export const a = 1;\n',
    });
    expect(await derived(bare, 'auto')).toBe(7);
  });

  it('a file over the size limit is listed as too_large without being read', async () => {
    const { repo, adapter } = setup();
    writeFiles(repo, { 'docs/big.md': `# Büyük\n\n${'x'.repeat(5000)}\n` });
    commitAll(repo, 'büyük');
    const en = await adapter.enumerate(
      source(repo, { options: KnowledgeSourceOptions.parse({ maxFileBytes: 2048 }) }),
      signal,
    );
    expect(en.entries.find((e) => e.documentId.endsWith('docs/big.md'))?.skip).toBe('too_large');
  });

  it('refuses a source outside the git roots, with no roots, a sub-directory, a non-repository and a non-local policy', async () => {
    const { root, repo, model } = setup();
    const make = (roots: string[]) =>
      new GitAdapter({
        roots,
        model,
        cache: new CodegenCache(null),
        allowGenerate: async () => true,
      });
    const code = async (p: Promise<unknown>) =>
      await p.then(
        () => null,
        (e: SourceError) => e.code,
      );
    expect(await code(make([]).validate(source(repo)))).toBe('source_forbidden');
    expect(await code(make([tempDir('other-')]).validate(source(repo)))).toBe('source_forbidden');
    expect(await code(make([root]).validate(source(path.join(repo, 'src'))))).toBe(
      'source_invalid',
    );
    const plain = path.join(root, 'plain');
    writeFiles(plain, { 'a.md': '# a\n' });
    expect(await code(make([root]).validate(source(plain)))).toBe('source_invalid');
    expect(
      await code(make([root]).validate(source(repo, { contentPolicy: 'external_model_allowed' }))),
    ).toBe('source_forbidden');
    expect(await code(make([root]).validate(source(path.join(root, 'missing'))))).toBe(
      'source_unreachable',
    );
    await expect(make([root]).validate(source(repo))).resolves.toBeUndefined();
  });
});

describe('git: OpenAPI → Markdown', () => {
  it('renders endpoints, parameters with constraints, bodies, responses, errors and schemas; no host', () => {
    const yaml = `openapi: 3.0.3
info: { title: Favorites API, version: 2.4.0, description: Favori listesi }
servers: [{ url: 'https://favorites.internal.example.test' }]
paths:
  /favorites:
    get:
      summary: Listeler
      parameters:
        - $ref: '#/components/parameters/UserId'
        - { name: pageSize, in: query, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
      responses:
        '200': { description: Sayfa, content: { application/json: { schema: { $ref: '#/components/schemas/Page' } } } }
        '400': { $ref: '#/components/responses/Invalid' }
  /favorites/{advertId}:
    post:
      requestBody: { required: true, content: { application/json: { schema: { $ref: '#/components/schemas/Add' } } } }
      responses:
        '409': { description: İlan zaten favorilerde }
components:
  parameters:
    UserId: { name: X-User-Id, in: header, required: true, schema: { type: integer, minimum: 1 } }
  responses:
    Invalid: { description: Geçersiz istek }
  schemas:
    Add: { type: object, properties: { note: { type: string, maxLength: 200, description: Not } } }
    Page: { type: object, required: [items], properties: { items: { type: array, items: { $ref: '#/components/schemas/Fav' } } } }
    Fav: { type: object, properties: { status: { type: string, enum: [active, unpublished] } } }
`;
    const out = renderOpenApi(yaml, 'openapi.yaml')!;
    expect(out.title).toBe('Favorites API — API özeti');
    expect(out.version).toBe('2.4.0');
    expect(out.endpoints).toBe(2);
    const md = out.markdown;
    expect(md).toContain('### GET /favorites');
    expect(md).toContain('| `X-User-Id` | header | evet | integer (1–…) |');
    expect(md).toContain('| `pageSize` | query | hayır | integer (1–50; varsayılan 20) |');
    expect(md).toContain('| 200 | Sayfa | Page |');
    expect(md).toContain('| 400 | Geçersiz istek (Invalid) |');
    expect(md).toContain('İstek gövdesi: zorunlu; `application/json`: Add');
    expect(md).toContain('## Hata yanıtları');
    expect(md).toContain('- **409**');
    expect(md).toContain('| `note` | string (en çok 200 karakter) | hayır | Not |');
    expect(md).toContain('| `status` | string (değerler: active, unpublished) |');
    expect(md).toContain('| `items` | array<Fav> | evet |');
    expect(md).not.toContain('internal.example.test');
    // Deterministic.
    expect(renderOpenApi(yaml, 'openapi.yaml')!.markdown).toBe(md);
  });

  it('Swagger 2 body parameters and definitions; not an API file / broken / aliases → null', () => {
    const swagger = `swagger: '2.0'
info: { title: Old, version: '1' }
paths:
  /x:
    post:
      parameters: [{ name: body, in: body, required: true, schema: { $ref: '#/definitions/X' } }]
      responses: { '201': { description: ok, schema: { $ref: '#/definitions/X' } } }
definitions:
  X: { type: object, properties: { a: { type: integer } } }
`;
    const md = renderOpenApi(swagger, 'swagger.yaml')!.markdown;
    expect(md).toContain('İstek gövdesi: zorunlu; X');
    expect(md).toContain('| 201 | ok | X |');
    expect(md).toContain('### X');
    expect(renderOpenApi('name: not-an-api\n', 'openapi.yaml')).toBeNull();
    expect(renderOpenApi('openapi: [', 'openapi.yaml')).toBeNull();
    expect(
      renderOpenApi('a: &a [1]\nb: *a\nopenapi: 3.0.0\npaths: {}\n', 'openapi.yaml'),
    ).toBeNull();
  });
});

describe('git: services, excerpts and the generated text', () => {
  const file = (p: string) => ({
    path: p,
    object: createHash('sha1').update(p).digest('hex'),
    size: 10,
  });

  it('detects services by manifest; files go to the deepest one; docs counted', () => {
    const services = detectServices(
      [
        file('package.json'),
        file('src/a.ts'),
        file('services/pay/pom.xml'),
        file('services/pay/src/P.kt'),
        file('services/pay/src/PTest.kt'),
        file('README.md'),
      ],
      ['README.md', 'docs/x.md', 'services/pay/README.md'],
      'shop',
    );
    expect(
      services.map((s) => [
        s.name,
        s.dir,
        s.code.map((f) => f.path),
        s.tests.map((f) => f.path),
        s.docCount,
      ]),
    ).toEqual([
      ['shop', '', ['src/a.ts'], [], 1],
      ['pay', 'services/pay', ['services/pay/src/P.kt'], ['services/pay/src/PTest.kt'], 0],
    ]);
    expect(services[0]!.readme?.path).toBe('README.md');
  });

  it('selects bounded, line-numbered excerpts around what the document is about', () => {
    const code = {
      path: 'src/s.ts',
      text: [
        'a',
        'b',
        'const max = 500;',
        'if (count >= max) throw new Limit();',
        'c',
        'd',
        'e',
        'f',
        'g',
      ].join('\n'),
    };
    const ex = selectExcerpts('business-rules', {
      manifests: [],
      code: [code],
      tests: [],
      readme: null,
      paths: [],
    });
    expect(ex.refs).toEqual([{ path: 'src/s.ts', start: 1, end: 7 }]);
    expect(ex.text).toContain('--- src/s.ts:1-7 ---\n1| a');
    expect(ex.text).toContain('4| if (count >= max) throw new Limit();');
    const big = {
      path: 'src/big.ts',
      text: Array.from({ length: 4000 }, (_, i) => `if (x${i} > 1) throw e;`).join('\n'),
    };
    const bounded = selectExcerpts(
      'error-handling',
      { manifests: [], code: [big], tests: [], readme: null, paths: [] },
      5000,
    );
    expect(bounded.text.length).toBeLessThanOrEqual(5000);
    expect(
      selectExcerpts('test-scenarios', {
        manifests: [],
        code: [code],
        tests: [],
        readme: null,
        paths: [],
      }).refs,
    ).toEqual([]);
  });

  it('checks the model citations against the excerpts, strips fences and demotes a title', () => {
    const out = postProcess(
      '```markdown\n# T\n\n## K\n\nKural (src/s.ts:4) ve (src/s.ts:3-5), uydurma (src/s.ts:90) (x.ts:1).\n```',
      [{ path: 'src/s.ts', start: 1, end: 7 }],
    );
    expect(out.body).toBe(
      '## T\n\n## K\n\nKural (src/s.ts:4) ve (src/s.ts:3-5), uydurma (src/s.ts:90 (doğrulanamadı)) (x.ts:1 (doğrulanamadı)).',
    );
    expect(out).toMatchObject({ checked: 4, invalid: 2 });
    // K-317: a shortened path counts when it ends exactly one excerpt path (on a `/`).
    const short = postProcess('(s.ts:4) (a/x.ts:2) (x.ts:2) (rc/s.ts:4) (s.ts:9)', [
      { path: 'src/s.ts', start: 1, end: 7 },
      { path: 'a/x.ts', start: 1, end: 3 },
      { path: 'b/x.ts', start: 1, end: 3 },
    ]);
    expect(short.body).toBe(
      '(s.ts:4) (a/x.ts:2) (x.ts:2 (doğrulanamadı)) (rc/s.ts:4 (doğrulanamadı)) (s.ts:9 (doğrulanamadı))',
    );
  });

  it('masks secrets in code before the model sees it; line numbers stay', () => {
    const text = `const a = 1;\nconst p = 'password: ${FIXTURE_SECRET}';\nconst b = 2;`;
    const masked = maskCodeSecrets(text);
    expect(masked).not.toContain(FIXTURE_SECRET);
    expect(masked.split('\n')).toHaveLength(3);
    expect(masked.split('\n')[2]).toBe('const b = 2;');
  });

  it('provenance goes to Hindsight metadata; extra keys cannot leak a URL or override the base map', () => {
    const meta = hindsightMetadata({
      documentId: 'git/r/a.md',
      sourceId: 's',
      kind: 'git',
      area: 'architecture',
      scope: 'git-r',
      policy: 'local_only',
      meta: {
        title: 'A',
        sourceUrl: null,
        project: 'r',
        domain: 'fav',
        version: null,
        commit: 'c'.repeat(40),
        updatedAt: null,
        area: null,
        extra: {
          repository: 'r',
          source_refs: 'a.md:1-3',
          verification_status: 'unverified',
          source_url: 'https://example.test/leak',
          content_hash: 'forged',
        },
      },
    });
    expect(meta).toMatchObject({
      repository: 'r',
      source_refs: 'a.md:1-3',
      verification_status: 'unverified',
      commit: 'c'.repeat(40),
    });
    // A URL never reaches Hindsight and an extra key cannot override the base map (K-181).
    expect(meta).not.toHaveProperty('source_url');
    expect(meta.content_hash).not.toBe('forged');
  });
});

describe('git: fetch, provenance, generation cache and the K-183 guard', () => {
  async function entries(adapter: GitAdapter, repo: string) {
    return (await adapter.enumerate(source(repo), signal)).entries;
  }
  const byId = (list: SourceEntry[], suffix: string) =>
    list.find((e) => e.documentId.endsWith(suffix))!;

  it('direct documents: provenance block, metadata, front matter, restricted, OpenAPI and feature', async () => {
    const { repo, head, adapter, model } = setup();
    const list = await entries(adapter, repo);
    const arch = await adapter.fetch(source(repo), byId(list, 'docs/architecture.md'), signal);
    expect(arch.ok).toBe(true);
    if (!arch.ok) return;
    expect(arch.markdown).toMatch(
      /^## Kaynak bilgisi\n\n- Repository: favorites-service\n- Commit: [0-9a-f]{40}\n- Source file: docs\/architecture.md\n- Source references: docs\/architecture.md:1-8\n- Domain: favoriler\n- Generated: 2026-12-01T10:00:00.000Z\n- Verification status: source\n\n# Mimari/,
    );
    expect(arch.meta).toMatchObject({
      title: 'Mimari',
      commit: head,
      domain: 'favoriler',
      area: 'architecture',
      project: 'favorites-service',
    });
    expect(arch.meta.extra).toMatchObject({
      repository: 'favorites-service',
      source_files: 'docs/architecture.md',
      verification_status: 'source',
      generated_at: '2026-12-01T10:00:00.000Z',
    });
    expect(await adapter.fetch(source(repo), byId(list, 'docs/internal.md'), signal)).toMatchObject(
      { ok: false, skip: 'restricted' },
    );
    const api = await adapter.fetch(source(repo), byId(list, 'openapi.yaml'), signal);
    expect(api.ok && api.markdown).toContain('### POST /favorites/{advertId}');
    expect(api.ok && api.meta.title).toBe('Favorites API — API özeti');
    const feature = await adapter.fetch(source(repo), byId(list, 'favorites.feature'), signal);
    expect(feature.ok && feature.markdown).toContain('```gherkin\nFeature: Favoriler');
    expect(feature.ok && feature.meta.area).toBe('qa_standards');
    // Direct documents never call the model.
    expect(model.prompts).toHaveLength(0);
  });

  it('generated: local model once per document, cached by file hashes, provenance unverified', async () => {
    const { repo, head, adapter, model, gate } = setup();
    let list = await entries(adapter, repo);
    const rules = byId(list, 'business-rules.md');
    const first = await adapter.fetch(source(repo), rules, signal);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(model.prompts).toHaveLength(1);
    expect(gate.asked).toBe(1);
    expect(model.prompts[0]).toContain('src/domain/favorites-service.ts:');
    expect(model.prompts[0]).toContain('if (count >= 500) throw new FavoriteLimitExceeded(500);');
    expect(model.prompts[0]).not.toContain(FIXTURE_SECRET);
    expect(first.markdown).toContain('# favorites-service · İş kuralları');
    expect(first.markdown).toContain('- Verification status: unverified');
    expect(first.markdown).toContain('- Generator: stub-model (test)');
    expect(first.markdown).toMatch(/- Source references: src\/domain\/[a-z-]+\.ts:\d+-\d+/);
    expect(first.markdown).toContain('(src/nowhere.ts:999 (doğrulanamadı))');
    expect(first.markdown).not.toContain('```');
    expect(first.meta).toMatchObject({ area: 'business_rules', commit: head, domain: 'favorites' });
    expect(first.meta.extra).toMatchObject({
      verification_status: 'unverified',
      generator: 'stub-model (test)',
      generated_at: '2026-12-20T10:00:00.000Z',
    });
    // Same files: from the cache, no model call, the same text.
    const again = await adapter.fetch(source(repo), rules, signal);
    expect(model.prompts).toHaveLength(1);
    expect(again.ok && again.markdown).toBe(first.markdown);
    // A commit that does not touch the service's code: same key, still cached.
    writeFiles(repo, { 'docs/more.md': '# Ek\n\nmetin\n' });
    commitAll(repo, 'belge');
    list = await entries(adapter, repo);
    expect(byId(list, 'business-rules.md').sourceHash).toBe(rules.sourceHash);
    // Code changed: new key, generated again.
    writeFiles(repo, { 'src/domain/favorites-service.ts': 'export const LIMIT = 600;\n' });
    commitAll(repo, 'kod');
    list = await entries(adapter, repo);
    expect(byId(list, 'business-rules.md').sourceHash).not.toBe(rules.sourceHash);
    await adapter.fetch(source(repo), byId(list, 'business-rules.md'), signal);
    expect(model.prompts).toHaveLength(2);
  });

  it('K-183: generation is refused (no model call) unless the profile is verified local', async () => {
    const { repo, adapter, model, gate } = setup({ allow: false });
    const list = await entries(adapter, repo);
    const err = await adapter
      .fetch(source(repo), byId(list, 'overview.md'), signal)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as SourceError).code).toBe('profile_not_local');
    expect(model.prompts).toHaveLength(0);
    expect(gate.asked).toBe(1);
    gate.allow = true;
    expect((await adapter.fetch(source(repo), byId(list, 'overview.md'), signal)).ok).toBe(true);
  });

  it('a model failure is one unreadable document; a kind without excerpts needs no model', async () => {
    const { root, adapter, model } = setup();
    const repo = path.join(root, 'no-tests');
    makeRepo(repo, { 'package.json': '{"name":"x"}', 'src/a.ts': 'export const a = 1;\n' });
    const list = (await adapter.enumerate(source(repo, { collection: 'no-tests' }), signal))
      .entries;
    const tests = await adapter.fetch(
      source(repo, { collection: 'no-tests' }),
      byId(list, 'test-scenarios.md'),
      signal,
    );
    expect(tests.ok && tests.markdown).toContain('Kodda görülmedi: bu serviste test dosyası yok.');
    expect(model.prompts).toHaveLength(0);
    model.fail = true;
    const err = await adapter
      .fetch(source(repo, { collection: 'no-tests' }), byId(list, 'overview.md'), signal)
      .catch((e: SourceError) => e.code);
    expect(err).toBe('item_unreadable');
  });

  it('the cache is a 0600 file per key under Studio storage; a bad key is never read', () => {
    const dir = path.join(tempDir('codegen-'), 'knowledge', 'codegen');
    const cache = new CodegenCache(dir);
    const key = 'f'.repeat(64);
    cache.put({
      v: 1,
      key,
      kind: 'overview',
      service: 's',
      model: 'm',
      commit: 'c',
      generatedAt: 't',
      durationMs: 1,
      sourceFiles: [],
      sourceRefs: [],
      body: 'b',
      refsChecked: 0,
      refsInvalid: 0,
    });
    expect(statSync(path.join(dir, `${key}.json`)).mode & 0o777).toBe(0o600);
    expect(new CodegenCache(dir).get(key)?.body).toBe('b');
    expect(new CodegenCache(dir).get('../x')).toBeNull();
    const service = {
      name: 's',
      dir: '',
      manifests: [],
      code: [{ path: 'a.ts', object: 'a'.repeat(40), size: 1 }],
      tests: [],
      readme: null,
    };
    const k1 = codegenKey({ model: 'm', kind: 'overview', service });
    expect(codegenKey({ model: 'm', kind: 'overview', service })).toBe(k1);
    expect(codegenKey({ model: 'm2', kind: 'overview', service })).not.toBe(k1);
    expect(codegenKey({ model: 'm', kind: 'validations', service })).not.toBe(k1);
    expect(
      codegenKey({
        model: 'm',
        kind: 'overview',
        service: { ...service, code: [{ path: 'a.ts', object: 'b'.repeat(40), size: 1 }] },
      }),
    ).not.toBe(k1);
  });
});

describe('git: read-only invocation (K-201)', () => {
  it('only rev-parse, ls-tree, cat-file and log may run', () => {
    for (const sub of ['rev-parse', 'ls-tree', 'cat-file']) expect(assertReadOnly([sub])).toBe(sub);
    // `log` only with an explicit format (K-215).
    expect(assertReadOnly(['log', '--format=%H'])).toBe('log');
    for (const sub of [
      'status',
      'checkout',
      'config',
      'fetch',
      'gc',
      'update-index',
      'commit',
      'reset',
      'ls-files',
      '-c',
    ])
      expect(() => assertReadOnly([sub])).toThrow(/not allowed/);
  });

  it('every call carries the hardening options and a minimal environment (fake git records them)', async () => {
    const dir = tempDir('fake-git-');
    const fake = path.join(dir, 'git');
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nenv > "${dir}/env"\n`, {
      mode: 0o755,
    });
    process.env.STUDIO_LEAK_PROBE = 'should-not-reach-git';
    try {
      await systemGitRunner(fake)(dir, ['rev-parse', 'HEAD']);
    } finally {
      delete process.env.STUDIO_LEAK_PROBE;
    }
    const args = readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n');
    expect(args).toEqual([...GIT_SAFE_OPTIONS, 'rev-parse', 'HEAD']);
    expect(args).toContain('core.fsmonitor=false');
    expect(args).toContain('core.hooksPath=/dev/null');
    const env = readFileSync(path.join(dir, 'env'), 'utf8');
    expect(env).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(env).toContain('GIT_CONFIG_GLOBAL=/dev/null');
    expect(env).toContain('GIT_OPTIONAL_LOCKS=0');
    expect(env).toContain('GIT_TERMINAL_PROMPT=0');
    expect(env).not.toContain('STUDIO_LEAK_PROBE');
    await expect(systemGitRunner(fake)(dir, ['status'])).rejects.toThrow(/not allowed/);
  });

  it('reading never changes the repository and never runs its fsmonitor, signature program or hooks', async () => {
    const { root, repo, adapter } = setup();
    const marker = path.join(root, 'trap-ran');
    const trap = trapScript(root, 'trap.sh', marker);
    git(repo, 'config', 'core.fsmonitor', trap);
    git(repo, 'config', 'log.showSignature', 'true');
    git(repo, 'config', 'gpg.program', trap);
    git(repo, 'config', 'core.hooksPath', root);
    for (const hook of ['post-checkout', 'post-index-change', 'reference-transaction'])
      trapScript(root, hook, marker);
    writeFiles(repo, {
      'README.md': '# değişti ama commit edilmedi\n',
      'untracked.md': '# izlenmeyen\n',
    });
    const snapshot = (dir: string): string => {
      const out: string[] = [];
      const walk = (d: string): void => {
        for (const name of readdirSync(d).sort()) {
          const p = path.join(d, name);
          const st = statSync(p);
          if (st.isDirectory()) walk(p);
          else
            out.push(
              `${path.relative(dir, p)} ${st.size} ${st.mtimeMs} ${createHash('sha1').update(readFileSync(p)).digest('hex')}`,
            );
        }
      };
      walk(dir);
      return out.join('\n');
    };
    const before = snapshot(repo);
    const list = (await adapter.enumerate(source(repo), signal)).entries;
    for (const entry of list) await adapter.fetch(source(repo), entry, signal).catch(() => null);
    expect(snapshot(repo)).toBe(before);
    expect(existsSync(marker)).toBe(false);
    // The commit is what is read: neither the uncommitted README edit nor the untracked file.
    expect(list.some((e) => e.documentId.endsWith('untracked.md'))).toBe(false);
    const readme = await adapter.fetch(
      source(repo),
      list.find((e) => e.documentId.endsWith('/README.md'))!,
      signal,
    );
    expect(readme.ok && readme.markdown).toContain('SENTETİK favoriler servisi.');
  });

  it('a .git file pointing outside the git roots is refused', async () => {
    const { root, model } = setup();
    const outside = tempDir('outside-git-');
    const real = path.join(outside, 'real');
    makeRepo(real, { 'README.md': '# r\n' });
    const linked = path.join(root, 'linked');
    writeFiles(linked, { '.git': `gitdir: ${path.join(real, '.git')}\n`, 'README.md': '# r\n' });
    const adapter = new GitAdapter({
      roots: [root],
      model,
      cache: new CodegenCache(null),
      allowGenerate: async () => true,
    });
    const err = await adapter.validate(source(linked)).catch((e: SourceError) => e.code);
    expect(err).toBe('source_forbidden');
  });

  it('the reader maps git failures to source errors without content', async () => {
    const reader = new GitReader(async () => {
      throw new Error('fatal: something with a path');
    });
    const err = await reader.head('/x', async () => true).catch((e: SourceError) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as SourceError).code).toBe('source_invalid');
  });

  it('the Ollama model refuses a non-loopback URL and sends the bounded chat request', async () => {
    expect(
      () => new OllamaCodeModel({ url: 'http://10.0.0.5:11434', model: 'm', timeoutMs: 1000 }),
    ).toThrow(/loopback/);
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const model = new OllamaCodeModel({
      url: 'http://127.0.0.1:11434',
      model: 'gemma3:12b',
      timeoutMs: 60_000,
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        await new Promise((r) => setTimeout(r, 5));
        return new Response(JSON.stringify({ message: { content: `yanıt ${seen.length}` } }));
      },
    });
    const [a, b] = await Promise.all([
      model.generate({ system: 's', prompt: 'p1' }, signal),
      model.generate({ system: 's', prompt: 'p2' }, signal),
    ]);
    expect([a, b]).toEqual(['yanıt 1', 'yanıt 2']);
    expect(seen[0]!.url).toBe('http://127.0.0.1:11434/api/chat');
    expect(seen[0]!.body).toMatchObject({
      model: 'gemma3:12b',
      stream: false,
      options: { num_ctx: 16384, temperature: 0.2 },
    });
    const failing = new OllamaCodeModel({
      url: 'http://127.0.0.1:11434',
      model: 'm',
      timeoutMs: 60_000,
      fetch: async () => new Response('x', { status: 500 }),
    });
    await expect(failing.generate({ system: 's', prompt: 'p' }, signal)).rejects.toThrow(
      /model_status_500/,
    );
  });
});

describe('K-317: code may go through Claude', () => {
  it('the Claude code model uses only the subscription provider: one turn, no tools, no session, errors as codes', async () => {
    const provider = new ScriptedProvider('claude-local');
    provider.script = async function* (input) {
      yield { type: 'text' as const, text: `## ${input.prompt.length}` };
      yield { type: 'text' as const, text: ' tamam' };
      yield { type: 'done' as const, stopReason: 'end_turn', usage: null };
    };
    const model = new ClaudeCodeModel({
      provider: () => provider,
      model: 'sonnet',
      timeoutMs: 60_000,
    });
    expect(model).toMatchObject({ backend: 'claude', model: 'sonnet' });
    expect(model.label).toBe('Claude sonnet (abonelik, Claude Code)');
    expect(await model.generate({ system: 'S', prompt: 'abc' }, signal)).toBe('## 3 tamam');
    expect(provider.calls[0]).toMatchObject({
      model: 'sonnet',
      ephemeral: true,
      history: [],
      session: { id: null, resumeAt: null },
      profile: { systemPrompt: 'S', tools: [], maxTurns: 1 },
    });
    // The API-key provider (or none) is never used: no Anthropic API key, ever.
    const api = new ScriptedProvider('anthropic-api');
    const viaApi = new ClaudeCodeModel({ provider: () => api, model: 'sonnet', timeoutMs: 60_000 });
    await expect(viaApi.generate({ system: 'S', prompt: 'p' }, signal)).rejects.toThrow(
      /model_unreachable/,
    );
    expect(api.calls).toHaveLength(0);
    const none = new ClaudeCodeModel({
      provider: () => undefined,
      model: 'sonnet',
      timeoutMs: 1000,
    });
    await expect(none.generate({ system: 'S', prompt: 'p' }, signal)).rejects.toThrow(
      /model_unreachable/,
    );
    provider.script = async function* () {
      yield {
        type: 'error' as const,
        error: { code: 'rate_limited' as const, message: 'x', retryable: true },
      };
    };
    await expect(model.generate({ system: 'S', prompt: 'p' }, signal)).rejects.toThrow(
      /model_rate_limited/,
    );
  });

  it('cache ids: Ollama keeps the bare model name (pre-K-317 keys), Claude is prefixed', () => {
    expect(cacheModelId({ model: 'gemma3:12b' })).toBe('gemma3:12b');
    expect(cacheModelId({ model: 'gemma3:12b', backend: 'ollama' })).toBe('gemma3:12b');
    expect(cacheModelId({ model: 'sonnet', backend: 'claude' })).toBe('claude:sonnet');
  });

  it('the profile gate: allow lets local_only through on any profile; deny is K-183', async () => {
    let observed: 'local' | 'subscription' | 'unknown' = 'subscription';
    const probe = { observe: async () => observed };
    const allow = new ProfileWatch({ probe, declared: () => 'subscription', codeExternal: true });
    const deny = new ProfileWatch({ probe, declared: () => 'subscription' });
    expect(await allow.allows('local_only')).toBe(true);
    expect(await deny.allows('local_only')).toBe(false);
    observed = 'unknown';
    expect(await allow.allows('local_only')).toBe(true);
    expect(allow.permits('local_only', await allow.fresh())).toBe(true);
    expect(deny.permits('local_only', await deny.fresh())).toBe(false);
    expect(deny.permits('external_model_allowed', await deny.fresh())).toBe(true);
  });
});
