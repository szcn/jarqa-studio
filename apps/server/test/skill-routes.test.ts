import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ApiError,
  DefinitionDiff,
  DefinitionRevisionContent,
  PreviewSkillEditResponse,
  SkillBundle,
  SkillDetail,
  SkillFileContent,
  SkillListResponse,
  ValidateSkillResponse,
} from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { startApp, tempDir } from './helpers.ts';
import { makeReadOnly, RICH_SKILL, skillMd, snapshotTree, writeTree } from './skill-fixtures.ts';

type Injected = Awaited<ReturnType<FastifyInstance['inject']>>;

interface Env {
  app: FastifyInstance;
  dataDir: string;
  libraryDir: string;
  skillsDir: string;
  events: ExecutionEvent[];
  skillEvents: () => Array<{ name: string; revision: number | null }>;
  get: (url: string) => Promise<Injected>;
  send: (method: 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) => Promise<Injected>;
  create: (markdown: string) => Promise<SkillDetail>;
}

async function start(
  options: { dataDir?: string; libraryDir?: string; builtins?: Record<string, string> } = {},
): Promise<Env> {
  const libraryDir = options.libraryDir ?? path.join(tempDir('studio-lib-'), 'library');
  if (options.builtins) {
    writeTree(path.join(libraryDir, 'skills'), options.builtins);
    makeReadOnly(libraryDir);
  }
  const { app, dataDir } = await startApp({
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    config: { libraryDir },
  });
  const events: ExecutionEvent[] = [];
  app.studio.bus.subscribe((event) => events.push(event));
  const get = (url: string) => app.inject({ method: 'GET', url });
  const send: Env['send'] = (method, url, body) =>
    app.inject({
      method,
      url,
      ...(body !== undefined
        ? { headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) }
        : {}),
    });
  return {
    app,
    dataDir,
    libraryDir,
    skillsDir: path.join(dataDir, 'skills'),
    events,
    skillEvents: () =>
      events.flatMap((event) => (event.type === 'skill.changed' ? [event.payload] : [])),
    get,
    send,
    create: async (markdown) => {
      const res = await send('POST', '/api/skills', { markdown });
      expect(res.statusCode, res.body).toBe(201);
      return SkillDetail.parse(res.json());
    },
  };
}

function expectError(res: Injected, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  const body = ApiError.parse(res.json());
  expect(body.error.code).toBe(code);
  return body.error;
}

function expectConflict(res: Injected, kind: string) {
  const error = expectError(res, 409, 'conflict');
  expect(error.details?.[0]).toEqual({ path: 'kind', message: kind });
  return error;
}

function detail(res: Injected, status = 200): SkillDetail {
  expect(res.statusCode, res.body).toBe(status);
  return SkillDetail.parse(res.json());
}

const utf8File = (filePath: string, content: string) => ({
  path: filePath,
  encoding: 'utf8' as const,
  content,
});

function bundleOf(
  name: string,
  markdown: string,
  files: Array<
    ReturnType<typeof utf8File> | { path: string; encoding: 'base64'; content: string }
  > = [],
) {
  return { format: 'jarqa-skill/1', name, files: [utf8File('SKILL.md', markdown), ...files] };
}

describe('skills: create, read, list', () => {
  it('starts empty and creates a skill from its markdown', async () => {
    const env = await start();
    expect(SkillListResponse.parse((await env.get('/api/skills')).json())).toEqual({ items: [] });

    const created = await env.create(skillMd('alpha', { title: 'Alpha Skill' }));
    expect(created.skill).toMatchObject({
      name: 'alpha',
      title: 'Alpha Skill',
      version: '1.0.0',
      source: 'user',
      valid: true,
      errorCount: 0,
      archived: false,
      revision: 1,
      workflowStepCount: 2,
      assignedAgents: [],
    });
    expect(created.markdown).toBe(skillMd('alpha', { title: 'Alpha Skill' }));
    expect(created.files).toEqual([
      { path: 'SKILL.md', size: Buffer.byteLength(created.markdown), kind: 'skill' },
    ]);
    expect(created.revisions).toHaveLength(1);
    expect(created.document.workflow.map((s) => s.title)).toEqual(['İlk adım', 'İkinci adım']);
    expect(readFileSync(path.join(env.skillsDir, 'alpha', 'SKILL.md'), 'utf8')).toBe(
      created.markdown,
    );
    expect(env.skillEvents()).toEqual([{ name: 'alpha', revision: 1 }]);

    expect(detail(await env.get('/api/skills/alpha'))).toEqual(created);
    const list = SkillListResponse.parse((await env.get('/api/skills')).json());
    expect(list.items).toEqual([created.skill]);
  });

  it('refuses invalid markdown with the issues and writes nothing', async () => {
    const env = await start();
    const res = await env.send('POST', '/api/skills', { markdown: '# no frontmatter\n\nbody' });
    const error = expectError(res, 400, 'validation_failed');
    expect(error.details).toEqual([expect.objectContaining({ path: 'frontmatter.missing' })]);
    const bad = await env.send('POST', '/api/skills', {
      markdown: '---\nname: Bad Name\nmetadata:\n  studio-version: x\nallowed-tools: Bash\n---\n',
    });
    expect(expectError(bad, 400, 'validation_failed').details?.map((d) => d.path)).toEqual([
      'name.invalid',
      'description.missing',
      'version.invalid',
      'tools.unknown',
      'body.empty',
    ]);
    expect(existsSync(env.skillsDir) ? readdirSync(env.skillsDir) : []).toEqual([]);
    expect(env.skillEvents()).toEqual([]);
  });

  it('refuses a taken name with 409 and bad requests with 400', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    expectConflict(
      await env.send('POST', '/api/skills', { markdown: skillMd('alpha', { version: '9.0.0' }) }),
      'name_conflict',
    );
    expectError(await env.send('POST', '/api/skills', {}), 400, 'validation_failed');
    expectError(await env.send('POST', '/api/skills', { markdown: '' }), 400, 'validation_failed');
    expectError(
      await env.send('POST', '/api/skills', { markdown: 'x'.repeat(200_001) }),
      400,
      'validation_failed',
    );
    expectError(await env.get('/api/skills?archived=maybe'), 400, 'validation_failed');
    expectError(await env.get('/api/skills/nope'), 404, 'not_found');
    expect(env.skillEvents()).toHaveLength(1);
  });

  it('rejects definition names that are not plain slugs', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    for (const name of [
      '..',
      '..%2F..%2Fetc',
      '%2Fetc%2Fpasswd',
      'UPPER',
      'a_b',
      '.studio',
      'a%00b',
      'x'.repeat(65),
    ]) {
      for (const suffix of ['', '/export', '/file?path=SKILL.md', '/revisions/1']) {
        const res = await env.get(`/api/skills/${name}${suffix}`);
        expect([400, 404], `${name}${suffix} → ${res.statusCode}`).toContain(res.statusCode);
        expect(res.body).not.toContain('root:');
      }
      const del = await env.send('DELETE', `/api/skills/${name}`);
      expect([400, 404]).toContain(del.statusCode);
    }
    expect(readdirSync(env.skillsDir)).toEqual(['alpha']);
  });

  it('a request body over the limit is refused', async () => {
    const env = await start();
    const res = await env.send('POST', '/api/skills', { markdown: 'x'.repeat(3 * 1024 * 1024) });
    expectError(res, 413, 'payload_too_large');
  });
});

describe('skills: validate and preview-edit', () => {
  it('validates without saving', async () => {
    const env = await start();
    const ok = ValidateSkillResponse.parse(
      (await env.send('POST', '/api/skills/validate', { markdown: skillMd('alpha') })).json(),
    );
    expect(ok).toMatchObject({ valid: true, issues: [] });
    expect(ok.document.metadata.name).toBe('alpha');

    const bad = ValidateSkillResponse.parse(
      (await env.send('POST', '/api/skills/validate', { markdown: 'just text' })).json(),
    );
    expect(bad.valid).toBe(false);
    expect(bad.issues.map((i) => i.code)).toContain('frontmatter.missing');
    expect(existsSync(env.skillsDir) ? readdirSync(env.skillsDir) : []).toEqual([]);
    expect(env.skillEvents()).toEqual([]);
  });

  it('resolves links against the saved skill of that name', async () => {
    const env = await start();
    const res = await env.send('POST', '/api/skills/import', {
      bundle: bundleOf('form-validation', RICH_SKILL, [
        utf8File('references/boundaries.md', '# Sınırlar\n'),
      ]),
    });
    expect(detail(res, 201).document.links).toEqual([
      { path: 'references/boundaries.md', exists: true },
    ]);
    const validated = ValidateSkillResponse.parse(
      (await env.send('POST', '/api/skills/validate', { markdown: RICH_SKILL })).json(),
    );
    expect(validated.document.links).toEqual([{ path: 'references/boundaries.md', exists: true }]);
    expect(validated.issues.map((i) => i.code)).toEqual(['frontmatter.unknown_key']);
  });

  it('applies editor operations to the text, byte-preserving, and saves nothing', async () => {
    const env = await start();
    const res = await env.send('POST', '/api/skills/preview-edit', {
      markdown: RICH_SKILL,
      ops: [
        { op: 'set_metadata', field: 'title', value: 'Önizleme' },
        { op: 'add_step', title: 'Yeni adım', detail: 'ayrıntı' },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    const preview = PreviewSkillEditResponse.parse(res.json());
    expect(preview.markdown).toBe(
      RICH_SKILL.replace('studio-title: Form Validation', 'studio-title: Önizleme').replace(
        '3. Son adım: raporu yaz.\n',
        '3. Son adım: raporu yaz.\n4. **Yeni adım** — ayrıntı\n',
      ),
    );
    expect(preview.document.metadata.title).toBe('Önizleme');
    expect(preview.document.workflow).toHaveLength(4);
    expect(preview.valid).toBe(true);
    expect(existsSync(env.skillsDir) ? readdirSync(env.skillsDir) : []).toEqual([]);
    expect(env.skillEvents()).toEqual([]);
  });

  it('names the operation that cannot be applied', async () => {
    const env = await start();
    const res = await env.send('POST', '/api/skills/preview-edit', {
      markdown: RICH_SKILL,
      ops: [
        { op: 'set_metadata', field: 'title', value: 'ok' },
        { op: 'remove_step', index: 12 },
      ],
    });
    expect(expectError(res, 400, 'validation_failed').details?.[0]?.path).toBe('body.ops.1');
    expectError(
      await env.send('POST', '/api/skills/preview-edit', { markdown: RICH_SKILL, ops: [] }),
      400,
      'validation_failed',
    );
    expectError(
      await env.send('POST', '/api/skills/preview-edit', {
        markdown: RICH_SKILL,
        ops: [{ op: 'explode' }],
      }),
      400,
      'validation_failed',
    );
  });
});

describe('skills: update, revisions, rollback, diff', () => {
  it('writes a new revision and bumps the patch number when the version was left alone', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    const edited = skillMd('alpha', { body: 'Değişen içerik.' });
    const updated = detail(
      await env.send('PUT', '/api/skills/alpha', {
        markdown: edited,
        baseRevision: 1,
        note: 'ikinci',
      }),
    );
    expect(updated.skill).toMatchObject({ revision: 2, version: '1.0.1' });
    expect(updated.markdown).toBe(edited.replace('studio-version: 1.0.0', 'studio-version: 1.0.1'));
    expect(readFileSync(path.join(env.skillsDir, 'alpha', 'SKILL.md'), 'utf8')).toBe(
      updated.markdown,
    );
    expect(updated.revisions.map((r) => [r.revision, r.version, r.origin, r.note])).toEqual([
      [1, '1.0.0', 'user', null],
      [2, '1.0.1', 'user', 'ikinci'],
    ]);

    // An explicit version is kept as given.
    const explicit = skillMd('alpha', { version: '3.0.0', body: 'Büyük sürüm.' });
    const third = detail(
      await env.send('PUT', '/api/skills/alpha', { markdown: explicit, baseRevision: 2 }),
    );
    expect(third.skill).toMatchObject({ revision: 3, version: '3.0.0' });
    expect(third.markdown).toBe(explicit);
    expect(env.skillEvents()).toEqual([
      { name: 'alpha', revision: 1 },
      { name: 'alpha', revision: 2 },
      { name: 'alpha', revision: 3 },
    ]);
  });

  it('adds the version key when the file has no metadata at all', async () => {
    const env = await start();
    const bare = '---\nname: bare\ndescription: Çıplak skill.\n---\n\n## İş akışı\n1. **A** — b\n';
    await env.create(bare);
    const updated = detail(
      await env.send('PUT', '/api/skills/bare', {
        markdown: bare.replace('— b', '— c'),
        baseRevision: 1,
      }),
    );
    expect(updated.skill.version).toBe('1.0.1');
    expect(updated.markdown).toBe(
      '---\nname: bare\ndescription: Çıplak skill.\nmetadata:\n  studio-version: 1.0.1\n---\n\n## İş akışı\n1. **A** — c\n',
    );
  });

  it('identical content is not a new revision and not an event', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    const same = detail(
      await env.send('PUT', '/api/skills/alpha', { markdown: skillMd('alpha'), baseRevision: 1 }),
    );
    expect(same.skill).toMatchObject({ revision: 1, version: '1.0.0' });
    expect(env.skillEvents()).toHaveLength(1);
  });

  it('a stale baseRevision is a 409 and the file stays', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    await env.send('PUT', '/api/skills/alpha', {
      markdown: skillMd('alpha', { body: 'iki' }),
      baseRevision: 1,
    });
    const before = snapshotTree(env.skillsDir);
    const res = await env.send('PUT', '/api/skills/alpha', {
      markdown: skillMd('alpha', { body: 'eski tabanla' }),
      baseRevision: 1,
    });
    const error = expectConflict(res, 'stale_revision');
    expect(error.details).toContainEqual({ path: 'currentRevision', message: '2' });
    expect(snapshotTree(env.skillsDir)).toEqual(before);
    expect(env.skillEvents()).toHaveLength(2);
  });

  it('invalid markdown on update is a 400 and the file stays', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    const before = snapshotTree(env.skillsDir);
    const invalid = [
      'gövde ama ön bilgi yok',
      '---\nname: alpha\ndescription: [broken\n---\nbody',
      skillMd('alpha').replace('name: alpha', 'name: other-name'),
      skillMd('alpha', { version: 'not-semver' }),
      skillMd('alpha', { extra: 'allowed-tools: Bash\n' }),
      `${skillMd('alpha')}\n[kaçış](../../etc/passwd)\n`,
      '---\nname: alpha\ndescription: d\n---\n',
    ];
    const expected = [
      'frontmatter.missing',
      'frontmatter.invalid_yaml',
      'name.mismatch',
      'version.invalid',
      'tools.unknown',
      'link.outside',
      'body.empty',
    ];
    for (const [i, markdown] of invalid.entries()) {
      const res = await env.send('PUT', '/api/skills/alpha', { markdown, baseRevision: 1 });
      const error = expectError(res, 400, 'validation_failed');
      expect(
        error.details?.map((d) => d.path),
        markdown.slice(0, 40),
      ).toContain(expected[i]);
    }
    expect(snapshotTree(env.skillsDir)).toEqual(before);
    expect(detail(await env.get('/api/skills/alpha')).skill.revision).toBe(1);
    expectError(
      await env.send('PUT', '/api/skills/ghost', { markdown: skillMd('ghost'), baseRevision: 1 }),
      404,
      'not_found',
    );
    expectError(
      await env.send('PUT', '/api/skills/alpha', { markdown: skillMd('alpha') }),
      400,
      'validation_failed',
    );
    expect(env.skillEvents()).toHaveLength(1);
  });

  it('serves revision content and a correct diff, and rolls back as a new revision', async () => {
    const env = await start();
    const v1 = skillMd('alpha');
    await env.create(v1);
    const v2 = v1.replace('Hazırlık yap.', 'Hazırlığı tamamla.').replace('1.0.0', '1.1.0');
    await env.send('PUT', '/api/skills/alpha', { markdown: v2, baseRevision: 1 });

    expect(
      DefinitionRevisionContent.parse((await env.get('/api/skills/alpha/revisions/1')).json()),
    ).toEqual({
      revision: 1,
      markdown: v1,
    });
    expect((await env.get('/api/skills/alpha/revisions/2')).json()).toEqual({
      revision: 2,
      markdown: v2,
    });
    expectError(await env.get('/api/skills/alpha/revisions/3'), 404, 'not_found');
    expectError(await env.get('/api/skills/alpha/revisions/0'), 400, 'validation_failed');
    expectError(await env.get('/api/skills/alpha/revisions/abc'), 400, 'validation_failed');

    const diff = DefinitionDiff.parse((await env.get('/api/skills/alpha/diff?from=1&to=2')).json());
    expect(diff).toMatchObject({ from: 1, to: 2, added: 2, removed: 2 });
    const changed = diff.hunks.flatMap((h) => h.lines).filter((l) => l.kind !== 'context');
    expect(changed.map((l) => [l.kind, l.text.trim(), l.oldLine, l.newLine])).toEqual([
      ['removed', 'studio-version: 1.0.0', 6, null],
      ['added', 'studio-version: 1.1.0', null, 6],
      ['removed', '1. **İlk adım** (zorunlu) — Hazırlık yap.', 15, null],
      ['added', '1. **İlk adım** (zorunlu) — Hazırlığı tamamla.', null, 15],
    ]);
    const reverse = DefinitionDiff.parse(
      (await env.get('/api/skills/alpha/diff?from=2&to=1')).json(),
    );
    expect(reverse).toMatchObject({ from: 2, to: 1, added: 2, removed: 2 });
    expect((await env.get('/api/skills/alpha/diff?from=1&to=1')).json()).toEqual({
      from: 1,
      to: 1,
      added: 0,
      removed: 0,
      hunks: [],
    });
    expectError(await env.get('/api/skills/alpha/diff?from=1&to=7'), 404, 'not_found');
    expectError(await env.get('/api/skills/alpha/diff?from=1'), 400, 'validation_failed');

    const rolled = detail(await env.send('POST', '/api/skills/alpha/rollback', { revision: 1 }));
    expect(rolled.skill).toMatchObject({ revision: 3, version: '1.0.0' });
    expect(rolled.markdown).toBe(v1);
    expect(rolled.revisions.map((r) => r.origin)).toEqual(['user', 'user', 'rollback']);
    expect((await env.get('/api/skills/alpha/revisions/2')).json()).toEqual({
      revision: 2,
      markdown: v2,
    });
    expect(env.skillEvents().at(-1)).toEqual({ name: 'alpha', revision: 3 });
    expectError(
      await env.send('POST', '/api/skills/alpha/rollback', { revision: 99 }),
      404,
      'not_found',
    );
    expectError(await env.send('POST', '/api/skills/alpha/rollback', {}), 400, 'validation_failed');
  });

  it('adopts an edit made outside Studio and refuses to roll back to an invalid revision', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    writeFileSync(path.join(env.skillsDir, 'alpha', 'SKILL.md'), 'elle bozuldu, ön bilgi yok\n');

    const broken = detail(await env.get('/api/skills/alpha'));
    expect(broken.skill).toMatchObject({ name: 'alpha', revision: 2, valid: false });
    expect(broken.issues.map((i) => i.code)).toContain('frontmatter.missing');
    expect(broken.revisions[1]).toMatchObject({
      origin: 'user',
      note: 'Studio dışında değiştirildi',
    });
    expect(SkillListResponse.parse((await env.get('/api/skills')).json()).items[0]).toMatchObject({
      valid: false,
      revision: 2,
    });

    const fixed = detail(await env.send('POST', '/api/skills/alpha/rollback', { revision: 1 }));
    expect(fixed.skill).toMatchObject({ revision: 3, valid: true });
    expectError(
      await env.send('POST', '/api/skills/alpha/rollback', { revision: 2 }),
      400,
      'validation_failed',
    );
    expect(detail(await env.get('/api/skills/alpha')).skill.revision).toBe(3);
  });
});

describe('skills: archive, duplicate, delete', () => {
  it('archives and restores; the list filters by the flag', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    await env.create(skillMd('beta'));
    const archived = detail(
      await env.send('POST', '/api/skills/alpha/archive', { archived: true }),
    );
    expect(archived.skill).toMatchObject({ archived: true, revision: 1 });
    const names = async (query: string) =>
      SkillListResponse.parse((await env.get(`/api/skills${query}`)).json()).items.map(
        (s) => s.name,
      );
    expect(await names('')).toEqual(['beta']);
    expect(await names('?archived=false')).toEqual(['beta']);
    expect(await names('?archived=true')).toEqual(['alpha']);
    expect(
      detail(await env.send('POST', '/api/skills/alpha/archive', { archived: false })).skill
        .archived,
    ).toBe(false);
    expect(await names('')).toEqual(['alpha', 'beta']);
    expect(env.skillEvents().slice(2)).toEqual([
      { name: 'alpha', revision: 1 },
      { name: 'alpha', revision: 1 },
    ]);
    expectError(
      await env.send('POST', '/api/skills/alpha/archive', { archived: 'yes' }),
      400,
      'validation_failed',
    );
    expectError(
      await env.send('POST', '/api/skills/ghost/archive', { archived: true }),
      404,
      'not_found',
    );
  });

  it('duplicates under a new name with only the name line changed', async () => {
    const env = await start();
    await env.send('POST', '/api/skills/import', {
      bundle: bundleOf('form-validation', RICH_SKILL, [
        utf8File('references/boundaries.md', 'sınır'),
      ]),
    });
    const copy = detail(
      await env.send('POST', '/api/skills/form-validation/duplicate', { name: 'form-copy' }),
      201,
    );
    expect(copy.skill).toMatchObject({
      name: 'form-copy',
      source: 'user',
      revision: 1,
      valid: true,
    });
    expect(copy.markdown).toBe(RICH_SKILL.replace('name: form-validation', 'name: form-copy'));
    expect(copy.revisions[0]).toMatchObject({ origin: 'duplicate' });
    expect(copy.files.map((f) => [f.path, f.kind])).toEqual([
      ['SKILL.md', 'skill'],
      ['references/boundaries.md', 'reference'],
    ]);
    expect(env.skillEvents().at(-1)).toEqual({ name: 'form-copy', revision: 1 });
    expectConflict(
      await env.send('POST', '/api/skills/form-validation/duplicate', { name: 'form-copy' }),
      'name_conflict',
    );
    expectError(
      await env.send('POST', '/api/skills/form-validation/duplicate', { name: '../x' }),
      400,
      'validation_failed',
    );
    expectError(
      await env.send('POST', '/api/skills/ghost/duplicate', { name: 'other' }),
      404,
      'not_found',
    );
  });

  it('deletes a user skill for good', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    const res = await env.send('DELETE', '/api/skills/alpha');
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(existsSync(path.join(env.skillsDir, 'alpha'))).toBe(false);
    expectError(await env.get('/api/skills/alpha'), 404, 'not_found');
    expectError(await env.send('DELETE', '/api/skills/alpha'), 404, 'not_found');
    expect(env.skillEvents()).toEqual([
      { name: 'alpha', revision: 1 },
      { name: 'alpha', revision: null },
    ]);
  });
});

describe('skills: builtins', () => {
  const builtins = {
    'core/SKILL.md': skillMd('core', { version: '2.0.0' }),
    'core/references/guide.md': '# Kılavuz\n',
    'core/scripts/check.sh': '#!/bin/sh\ntouch /tmp/should-never-run\n',
    'extra/SKILL.md': skillMd('extra'),
  };

  it('serves builtins read-only; editing shadows them; deleting the copy restores them', async () => {
    const env = await start({ builtins });
    const libraryBefore = snapshotTree(env.libraryDir);

    const list = SkillListResponse.parse((await env.get('/api/skills')).json());
    expect(list.items.map((s) => [s.name, s.source, s.revision, s.valid])).toEqual([
      ['core', 'builtin', 1, true],
      ['extra', 'builtin', 1, true],
    ]);
    const core = detail(await env.get('/api/skills/core'));
    expect(core.files.map((f) => [f.path, f.kind])).toEqual([
      ['SKILL.md', 'skill'],
      ['references/guide.md', 'reference'],
      ['scripts/check.sh', 'script'],
    ]);
    expect(core.revisions).toEqual([
      expect.objectContaining({ revision: 1, origin: 'builtin', version: '2.0.0' }),
    ]);
    expectConflict(await env.send('DELETE', '/api/skills/core'), 'builtin_read_only');
    expectConflict(
      await env.send('POST', '/api/skills', { markdown: skillMd('core') }),
      'name_conflict',
    );

    const edited = detail(
      await env.send('PUT', '/api/skills/core', {
        markdown: skillMd('core', { version: '2.0.0', body: 'Kullanıcı düzenledi.' }),
        baseRevision: 1,
      }),
    );
    expect(edited.skill).toMatchObject({ source: 'user', revision: 2, version: '2.0.1' });
    expect(edited.revisions.map((r) => [r.revision, r.origin])).toEqual([
      [1, 'builtin'],
      [2, 'user'],
    ]);
    expect((await env.get('/api/skills/core/revisions/1')).json()).toEqual({
      revision: 1,
      markdown: builtins['core/SKILL.md'],
    });
    expect(edited.files.map((f) => f.path)).toEqual([
      'SKILL.md',
      'references/guide.md',
      'scripts/check.sh',
    ]);
    expect(
      SkillListResponse.parse((await env.get('/api/skills')).json()).items.map((s) => [
        s.name,
        s.source,
      ]),
    ).toEqual([
      ['core', 'user'],
      ['extra', 'builtin'],
    ]);

    expect((await env.send('DELETE', '/api/skills/core')).statusCode).toBe(204);
    expect(env.skillEvents().at(-1)).toEqual({ name: 'core', revision: 1 });
    const restored = detail(await env.get('/api/skills/core'));
    expect(restored.skill).toMatchObject({ source: 'builtin', revision: 1, version: '2.0.0' });
    expect(restored.markdown).toBe(builtins['core/SKILL.md']);

    // Archive, duplicate, rollback, import and export never write to the library either.
    await env.send('POST', '/api/skills/extra/archive', { archived: true });
    await env.send('POST', '/api/skills/core/duplicate', { name: 'core-copy' });
    await env.send('POST', '/api/skills/core/rollback', { revision: 1 });
    await env.send('POST', '/api/skills/import', {
      markdown: skillMd('core', { version: '5.0.0' }),
      onConflict: 'new_revision',
    });
    expect((await env.get('/api/skills/core/export')).statusCode).toBe(200);
    expect(snapshotTree(env.libraryDir)).toEqual(libraryBefore);
    expect(existsSync('/tmp/should-never-run')).toBe(false);
  });
});

describe('skills: files', () => {
  async function withFiles(): Promise<Env> {
    const env = await start();
    const res = await env.send('POST', '/api/skills/import', {
      bundle: bundleOf('alpha', skillMd('alpha'), [
        utf8File('references/notes.md', '# Notlar\nçğış\n'),
        utf8File('scripts/run.sh', '#!/bin/sh\necho hi\n'),
        {
          path: 'assets/logo.png',
          encoding: 'base64',
          content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xff]).toString('base64'),
        },
        utf8File('references/big.txt', 'ö'.repeat(200_000)),
      ]),
    });
    expect(res.statusCode, res.body).toBe(201);
    return env;
  }

  it('reads text files, truncates at 256 kB on a character boundary, refuses binary', async () => {
    const env = await withFiles();
    const notes = SkillFileContent.parse(
      (await env.get('/api/skills/alpha/file?path=references/notes.md')).json(),
    );
    expect(notes).toEqual({
      path: 'references/notes.md',
      content: '# Notlar\nçğış\n',
      truncated: false,
    });
    const script = SkillFileContent.parse(
      (await env.get('/api/skills/alpha/file?path=scripts/run.sh')).json(),
    );
    expect(script.content).toBe('#!/bin/sh\necho hi\n');
    expect(
      SkillFileContent.parse((await env.get('/api/skills/alpha/file?path=SKILL.md')).json())
        .content,
    ).toBe(skillMd('alpha'));

    const big = SkillFileContent.parse(
      (await env.get('/api/skills/alpha/file?path=references/big.txt')).json(),
    );
    expect(big.truncated).toBe(true);
    expect(big.content).toBe('ö'.repeat(131_072));

    expectError(
      await env.get('/api/skills/alpha/file?path=assets/logo.png'),
      415,
      'unsupported_media_type',
    );
    expectError(await env.get('/api/skills/alpha/file?path=references/none.md'), 404, 'not_found');
    expectError(await env.get('/api/skills/alpha/file?path=references'), 404, 'not_found');
    expectError(await env.get('/api/skills/alpha/file'), 400, 'validation_failed');
    expectError(await env.get('/api/skills/ghost/file?path=SKILL.md'), 404, 'not_found');
  });

  it('refuses traversal, absolute paths, control characters, .studio and symlinks', async () => {
    const env = await withFiles();
    const secretDir = tempDir('studio-secret-');
    writeFileSync(path.join(secretDir, 'secret.txt'), 'TOP-SECRET');
    const dir = path.join(env.skillsDir, 'alpha');
    symlinkSync(path.join(secretDir, 'secret.txt'), path.join(dir, 'references', 'leak.md'));
    symlinkSync(secretDir, path.join(dir, 'linked-dir'));

    const attempts = [
      '../../../etc/passwd',
      '..',
      'references/../../alpha/SKILL.md',
      'references/../SKILL.md',
      '/etc/passwd',
      path.join(secretDir, 'secret.txt'),
      'references//notes.md',
      './SKILL.md',
      'references\\notes.md',
      'references/notes.md\u0000.png',
      'a\nb',
      'references/leak.md',
      'linked-dir/secret.txt',
    ];
    for (const attempt of attempts) {
      const res = await env.get(`/api/skills/alpha/file?path=${encodeURIComponent(attempt)}`);
      expect(res.statusCode, `${attempt} → ${res.statusCode}`).toBe(400);
      expect(res.body).not.toContain('TOP-SECRET');
      expect(res.body).not.toContain('root:');
    }
    expectError(await env.get('/api/skills/alpha/file?path=.studio/index.json'), 404, 'not_found');
    expectError(
      await env.get('/api/skills/alpha/file?path=.studio/revisions/000001.md'),
      404,
      'not_found',
    );

    // Links are not listed and not exported.
    const shown = detail(await env.get('/api/skills/alpha'));
    expect(shown.files.map((f) => f.path)).toEqual([
      'SKILL.md',
      'assets/logo.png',
      'references/big.txt',
      'references/notes.md',
      'scripts/run.sh',
    ]);
    const exported = SkillBundle.parse((await env.get('/api/skills/alpha/export')).json());
    expect(exported.files.map((f) => f.path)).toEqual(shown.files.map((f) => f.path));
    expect(JSON.stringify(exported)).not.toContain('TOP-SECRET');
  });
});

describe('skills: import and export', () => {
  it('imports a single SKILL.md', async () => {
    const env = await start();
    const imported = detail(
      await env.send('POST', '/api/skills/import', { markdown: skillMd('alpha') }),
      201,
    );
    expect(imported.skill).toMatchObject({
      name: 'alpha',
      source: 'imported',
      revision: 1,
      valid: true,
    });
    expect(imported.revisions[0]).toMatchObject({ origin: 'import' });
    expect(imported.markdown).toBe(skillMd('alpha'));
    expect(env.skillEvents()).toEqual([{ name: 'alpha', revision: 1 }]);
  });

  it('acceptance 15: a malformed SKILL.md is refused clearly and nothing is written', async () => {
    const env = await start();
    const malformed = [
      'Bu bir skill değil.\n',
      '---\nname: broken\ndescription: [unclosed\n---\n# x\n',
      '---\nname: Broken Name\ndescription: d\n---\n# x\n',
      '---\ndescription: adı yok\n---\n# x\n',
      '---\nname: empty-body\ndescription: d\n---\n',
      '---\nname: synced\ndescription: d\n---\n# x\n',
    ];
    const expected = [
      'frontmatter.missing',
      'frontmatter.invalid_yaml',
      'name.invalid',
      'name.missing',
      'body.empty',
      'name.reserved',
    ];
    for (const [i, markdown] of malformed.entries()) {
      for (const body of [
        { markdown },
        { bundle: bundleOf('broken', markdown) },
        { markdown, onConflict: 'new_revision' },
      ]) {
        const error = expectError(
          await env.send('POST', '/api/skills/import', body),
          400,
          'validation_failed',
        );
        expect(error.message).toBe('Skill geçersiz; içe aktarılmadı');
        expect(
          error.details?.map((d) => d.path),
          markdown,
        ).toContain(expected[i]);
        expect(error.details?.every((d) => d.message.length > 0)).toBe(true);
      }
    }
    expect(existsSync(env.skillsDir) ? readdirSync(env.skillsDir) : []).toEqual([]);
    expect(SkillListResponse.parse((await env.get('/api/skills')).json()).items).toEqual([]);
    expect(env.skillEvents()).toEqual([]);
  });

  it('acceptance 16: same name is a conflict; version tells which kind; rename and new_revision resolve it', async () => {
    const env = await start();
    await env.create(skillMd('alpha', { version: '1.2.0' }));
    const before = snapshotTree(env.skillsDir);

    const sameVersion = skillMd('alpha', { version: '1.2.0', body: 'Başka içerik, aynı sürüm.' });
    const otherVersion = skillMd('alpha', { version: '2.0.0', body: 'Yeni sürüm.' });

    const versionConflict = expectConflict(
      await env.send('POST', '/api/skills/import', { markdown: sameVersion }),
      'version_conflict',
    );
    expect(versionConflict.details).toEqual([
      { path: 'kind', message: 'version_conflict' },
      { path: 'name', message: 'alpha' },
      { path: 'existingVersion', message: '1.2.0' },
      { path: 'importedVersion', message: '1.2.0' },
    ]);
    const nameConflict = expectConflict(
      await env.send('POST', '/api/skills/import', { markdown: otherVersion }),
      'name_conflict',
    );
    expect(nameConflict.details).toContainEqual({ path: 'importedVersion', message: '2.0.0' });
    expectConflict(
      await env.send('POST', '/api/skills/import', { bundle: bundleOf('alpha', sameVersion) }),
      'version_conflict',
    );
    expect(snapshotTree(env.skillsDir)).toEqual(before);
    expect(env.skillEvents()).toHaveLength(1);

    // rename: needs a free new name; the imported file is rewritten to carry it.
    expectError(
      await env.send('POST', '/api/skills/import', {
        markdown: otherVersion,
        onConflict: 'rename',
      }),
      400,
      'validation_failed',
    );
    expectConflict(
      await env.send('POST', '/api/skills/import', {
        markdown: otherVersion,
        onConflict: 'rename',
        newName: 'alpha',
      }),
      'name_conflict',
    );
    expect(snapshotTree(env.skillsDir)).toEqual(before);
    const renamed = detail(
      await env.send('POST', '/api/skills/import', {
        markdown: otherVersion,
        onConflict: 'rename',
        newName: 'alpha-2',
      }),
      201,
    );
    expect(renamed.skill).toMatchObject({
      name: 'alpha-2',
      source: 'imported',
      revision: 1,
      version: '2.0.0',
      valid: true,
    });
    expect(renamed.markdown).toBe(otherVersion.replace('name: alpha', 'name: alpha-2'));
    expect(detail(await env.get('/api/skills/alpha')).skill).toMatchObject({
      revision: 1,
      version: '1.2.0',
    });

    // new_revision: written onto the existing skill; same version + new content → patch bump.
    const merged = detail(
      await env.send('POST', '/api/skills/import', {
        markdown: otherVersion,
        onConflict: 'new_revision',
      }),
      201,
    );
    expect(merged.skill).toMatchObject({
      name: 'alpha',
      revision: 2,
      version: '2.0.0',
      source: 'user',
    });
    expect(merged.revisions[1]).toMatchObject({ origin: 'import', version: '2.0.0' });
    expect(merged.markdown).toBe(otherVersion);
    const again = skillMd('alpha', { version: '2.0.0', body: 'Aynı sürüm, yine farklı.' });
    const bumped = detail(
      await env.send('POST', '/api/skills/import', { markdown: again, onConflict: 'new_revision' }),
      201,
    );
    expect(bumped.skill).toMatchObject({ revision: 3, version: '2.0.1' });
    expect(bumped.markdown).toBe(again.replace('studio-version: 2.0.0', 'studio-version: 2.0.1'));
    expect(env.skillEvents().slice(1)).toEqual([
      { name: 'alpha-2', revision: 1 },
      { name: 'alpha', revision: 2 },
      { name: 'alpha', revision: 3 },
    ]);
  });

  it('imports a bundle with its files and exports it back unchanged', async () => {
    const env = await start();
    const binary = Buffer.from([0, 1, 2, 3, 0xfe, 0xff]).toString('base64');
    const bundle = bundleOf('form-validation', RICH_SKILL, [
      utf8File('references/boundaries.md', '# Sınır değerleri\n'),
      utf8File('scripts/collect.py', 'print("asla çalışmaz")\n'),
      { path: 'assets/icon.bin', encoding: 'base64', content: binary },
      utf8File('notes.txt', 'serbest'),
    ]);
    const imported = detail(await env.send('POST', '/api/skills/import', { bundle }), 201);
    expect(imported.skill).toMatchObject({
      name: 'form-validation',
      source: 'imported',
      valid: true,
    });
    expect(imported.files.map((f) => [f.path, f.kind])).toEqual([
      ['SKILL.md', 'skill'],
      ['assets/icon.bin', 'asset'],
      ['notes.txt', 'other'],
      ['references/boundaries.md', 'reference'],
      ['scripts/collect.py', 'script'],
    ]);
    expect(imported.issues.map((i) => i.code)).toEqual(['frontmatter.unknown_key']);

    const res = await env.get('/api/skills/form-validation/export');
    expect(res.statusCode).toBe(200);
    const exported = SkillBundle.parse(res.json());
    expect(exported.format).toBe('jarqa-skill/1');
    expect(exported.name).toBe('form-validation');
    const byPath = (files: SkillBundle['files']) =>
      [...files].sort((a, b) => a.path.localeCompare(b.path));
    expect(byPath(exported.files)).toEqual(byPath(bundle.files as SkillBundle['files']));

    // The export imports cleanly on another installation.
    const other = await start();
    const again = detail(await other.send('POST', '/api/skills/import', { bundle: exported }), 201);
    expect(again.markdown).toBe(RICH_SKILL);
    expect(again.files).toEqual(imported.files);
    expectError(await env.get('/api/skills/ghost/export'), 404, 'not_found');
  });

  it('refuses unsafe bundle paths and writes nothing, inside or outside the data directory', async () => {
    const env = await start();
    const outside = path.dirname(env.dataDir);
    const marker = `escape-${path.basename(env.dataDir)}`;
    const unsafe = [
      `../${marker}`,
      `../../${marker}`,
      `references/../../../${marker}`,
      path.join(outside, marker),
      `/tmp/${marker}`,
      '.studio/index.json',
      '.studio/revisions/000001.md',
      'references//x.md',
      'references/./x.md',
      'references\\x.md',
      'a\u0000b',
      'a\rb',
      'skill.md',
      'SKILL.md',
    ];
    for (const badPath of unsafe) {
      const res = await env.send('POST', '/api/skills/import', {
        bundle: bundleOf('alpha', skillMd('alpha'), [
          utf8File('references/ok.md', 'ok'),
          utf8File(badPath, 'pwned'),
        ]),
      });
      expect(res.statusCode, `${JSON.stringify(badPath)} → ${res.body}`).toBe(400);
    }
    expect(existsSync(env.skillsDir) ? readdirSync(env.skillsDir) : []).toEqual([]);
    expect(existsSync(path.join(outside, marker))).toBe(false);
    expect(existsSync(`/tmp/${marker}`)).toBe(false);
    expect(existsSync(path.join(env.dataDir, marker))).toBe(false);
    expect(env.skillEvents()).toEqual([]);
  });

  it('refuses inconsistent or oversize bundles', async () => {
    const env = await start();
    const post = (body: unknown) => env.send('POST', '/api/skills/import', body);
    // Bundle name and SKILL.md name must agree.
    const mismatch = expectError(
      await post({ bundle: bundleOf('other-name', skillMd('alpha')) }),
      400,
      'validation_failed',
    );
    expect(mismatch.details?.map((d) => d.path)).toContain('name.mismatch');
    // No SKILL.md, SKILL.md only in a subdirectory, two of them, bad base64, both or neither input.
    expectError(
      await post({
        bundle: { format: 'jarqa-skill/1', name: 'alpha', files: [utf8File('readme.md', 'x')] },
      }),
      400,
      'validation_failed',
    );
    expectError(
      await post({
        bundle: {
          format: 'jarqa-skill/1',
          name: 'alpha',
          files: [utf8File('sub/SKILL.md', skillMd('alpha'))],
        },
      }),
      400,
      'validation_failed',
    );
    expectError(
      await post({
        bundle: bundleOf('alpha', skillMd('alpha'), [utf8File('SKILL.md', skillMd('alpha'))]),
      }),
      400,
      'validation_failed',
    );
    expectError(
      await post({
        bundle: bundleOf('alpha', skillMd('alpha'), [
          { path: 'a.bin', encoding: 'base64', content: 'not base64!' },
        ]),
      }),
      400,
      'validation_failed',
    );
    expectError(
      await post({ markdown: skillMd('alpha'), bundle: bundleOf('alpha', skillMd('alpha')) }),
      400,
      'validation_failed',
    );
    expectError(await post({}), 400, 'validation_failed');
    expectError(
      await post({ bundle: { format: 'zip', name: 'alpha', files: [] } }),
      400,
      'validation_failed',
    );
    // Limits: 200 files, 2 MB a file, 200 kB SKILL.md, 10 MB in total.
    const many = Array.from({ length: 200 }, (_, i) => utf8File(`references/f${i}.md`, 'x'));
    expectError(
      await post({ bundle: bundleOf('alpha', skillMd('alpha'), many) }),
      400,
      'validation_failed',
    );
    expectError(
      await post({
        bundle: bundleOf('alpha', skillMd('alpha'), [utf8File('big.txt', 'x'.repeat(2_000_001))]),
      }),
      400,
      'validation_failed',
    );
    expectError(
      await post({
        bundle: bundleOf('alpha', skillMd('alpha'), [utf8File('big.txt', 'ö'.repeat(1_500_000))]),
      }),
      413,
      'payload_too_large',
    );
    expectError(
      await post({ bundle: bundleOf('alpha', `${skillMd('alpha')}${'x'.repeat(200_000)}`) }),
      413,
      'payload_too_large',
    );
    const sixBig = Array.from({ length: 6 }, (_, i) =>
      utf8File(`assets/b${i}.txt`, 'x'.repeat(1_900_000)),
    );
    expectError(
      await post({ bundle: bundleOf('alpha', skillMd('alpha'), sixBig) }),
      413,
      'payload_too_large',
    );
    expectError(await post({ markdown: 'x'.repeat(200_001) }), 400, 'validation_failed');

    expect(existsSync(env.skillsDir) ? readdirSync(env.skillsDir) : []).toEqual([]);
    // Just inside the limits it works.
    const ok = await post({ bundle: bundleOf('alpha', skillMd('alpha'), many.slice(0, 199)) });
    expect(ok.statusCode, ok.body.slice(0, 300)).toBe(201);
  });

  it('an import onto an existing skill cannot write through a symlink planted in it', async () => {
    const env = await start();
    await env.create(skillMd('alpha'));
    const outside = tempDir('studio-outside-');
    symlinkSync(outside, path.join(env.skillsDir, 'alpha', 'references'));
    mkdirSync(path.join(env.skillsDir, 'alpha', 'assets'));
    symlinkSync(
      path.join(outside, 'target.txt'),
      path.join(env.skillsDir, 'alpha', 'assets', 'link.txt'),
    );
    const before = snapshotTree(path.join(env.skillsDir, 'alpha'));

    for (const badPath of ['references/pwned.md', 'assets/link.txt']) {
      const res = await env.send('POST', '/api/skills/import', {
        bundle: bundleOf('alpha', skillMd('alpha', { version: '2.0.0' }), [
          utf8File(badPath, 'pwned'),
        ]),
        onConflict: 'new_revision',
      });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect(readdirSync(outside)).toEqual([]);
    expect(snapshotTree(path.join(env.skillsDir, 'alpha'))).toEqual(before);
    expect(detail(await env.get('/api/skills/alpha')).skill.revision).toBe(1);
  });
});

describe('skills: persistence and wiring', () => {
  it('everything is still there after a restart on the same data directory', async () => {
    const first = await start();
    await first.create(skillMd('alpha'));
    await first.send('PUT', '/api/skills/alpha', {
      markdown: skillMd('alpha', { body: 'iki' }),
      baseRevision: 1,
    });
    await first.send('POST', '/api/skills/import', {
      bundle: bundleOf('beta', skillMd('beta'), [utf8File('references/r.md', 'r')]),
    });
    await first.send('POST', '/api/skills/beta/archive', { archived: true });
    const alpha = detail(await first.get('/api/skills/alpha'));
    const beta = detail(await first.get('/api/skills/beta'));
    await first.app.close();

    const second = await start({ dataDir: first.dataDir, libraryDir: first.libraryDir });
    expect(detail(await second.get('/api/skills/alpha'))).toEqual(alpha);
    expect(detail(await second.get('/api/skills/beta'))).toEqual(beta);
    expect((await second.get('/api/skills/alpha/revisions/1')).json()).toEqual({
      revision: 1,
      markdown: skillMd('alpha'),
    });
    expect(
      SkillListResponse.parse((await second.get('/api/skills?archived=true')).json()).items.map(
        (s) => s.name,
      ),
    ).toEqual(['beta']);
    const next = detail(
      await second.send('PUT', '/api/skills/alpha', {
        markdown: skillMd('alpha', { body: 'üç' }),
        baseRevision: 2,
      }),
    );
    expect(next.skill.revision).toBe(3);
  });

  it('takes assigned and known agents from the injected lookup', async () => {
    const env = await start();
    await env.create(
      skillMd('alpha', { extra: '  studio-supported-agents: "ui-test-expert, ghost-agent"\n' }),
    );
    env.app.studio.skills.setAgentLookup({ assignedAgents: () => [], knownAgents: () => null });
    expect(detail(await env.get('/api/skills/alpha')).skill.assignedAgents).toEqual([]);
    expect(detail(await env.get('/api/skills/alpha')).issues).toEqual([]);

    env.app.studio.skills.setAgentLookup({
      assignedAgents: (name) =>
        name === 'alpha' ? ['ui-test-expert', 'qa-reviewer', 'ui-test-expert'] : [],
      knownAgents: () => ['ui-test-expert', 'qa-reviewer'],
    });
    const shown = detail(await env.get('/api/skills/alpha'));
    expect(shown.skill.assignedAgents).toEqual(['ui-test-expert', 'qa-reviewer']);
    expect(shown.skill).toMatchObject({ valid: true, warningCount: 1 });
    expect(shown.issues).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'agents.unknown' }),
    ]);
    expect(
      SkillListResponse.parse((await env.get('/api/skills')).json()).items[0]!.assignedAgents,
    ).toEqual(['ui-test-expert', 'qa-reviewer']);
  });

  it('keeps skill data private to the user and never executes scripts', async () => {
    const env = await start();
    const marker = path.join(env.dataDir, 'script-ran');
    await env.send('POST', '/api/skills/import', {
      bundle: bundleOf('alpha', skillMd('alpha'), [
        utf8File('scripts/run.sh', `#!/bin/sh\ntouch ${marker}\n`),
      ]),
    });
    await env.get('/api/skills/alpha');
    await env.get('/api/skills/alpha/file?path=scripts/run.sh');
    await env.get('/api/skills/alpha/export');
    expect(existsSync(marker)).toBe(false);
    const script = path.join(env.skillsDir, 'alpha', 'scripts', 'run.sh');
    expect(readFileSync(script, 'utf8')).toContain('touch');
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      expect(statSync(script).mode & 0o111).toBe(0);
      expect(statSync(env.skillsDir).mode & 0o077).toBe(0);
    }
  });
});
