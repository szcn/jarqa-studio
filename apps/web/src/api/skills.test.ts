import { describe, expect, it } from 'vitest';
import { skillDetail, skillSummary } from '../test/definitions';
import { apiError, call, conflict, hangingFetch, json, slowFetch, withFetch } from '../test/fetch';
import { conflictKind } from './conflict';
import { DEFINITION_WRITE_TIMEOUT_MS } from './request';
import { createSkillsApi, SKILL_IMPORT_TIMEOUT_MS, SKILL_PREVIEW_TIMEOUT_MS } from './skills';

const apiWith = withFetch(createSkillsApi);
const detail = skillDetail('giris-testi');
const MD = detail.markdown;
const validation = { document: detail.document, issues: [], valid: true };

describe('skills api', () => {
  it('lists skills, with the archive filter only when asked', async () => {
    const { api, fetch } = apiWith(() => json({ items: [skillSummary('a'), skillSummary('b')] }));
    const data = await api.list();
    await api.list({ archived: true });
    await api.list({ archived: false });
    expect(data.items.map((item) => item.name)).toEqual(['a', 'b']);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/skills',
      '/api/skills?archived=true',
      '/api/skills?archived=false',
    ]);
  });

  it('rejects a list or a detail that does not match the contract', async () => {
    const { api } = apiWith(() => json({ items: [{ name: 'Not Valid' }] }));
    await expect(api.list()).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(api.get('a')).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('reads one skill and encodes the name in the path', async () => {
    const { api, fetch } = apiWith(() => json(detail));
    await expect(api.get('giris-testi')).resolves.toEqual(detail);
    await api.get('a/b c');
    expect(call(fetch, 0)).toMatchObject({ url: '/api/skills/giris-testi', method: 'GET' });
    expect(call(fetch, 1).url).toBe('/api/skills/a%2Fb%20c');
  });

  it('validates and previews edits without saving', async () => {
    const { api, fetch } = apiWith((url) =>
      json(url.endsWith('preview-edit') ? { ...validation, markdown: `${MD}\n` } : validation),
    );
    await expect(api.validate(MD)).resolves.toEqual(validation);
    const ops = [{ op: 'add_step' as const, title: 'Yeni adım' }];
    const preview = await api.previewEdit(MD, ops);
    expect(preview.markdown).toBe(`${MD}\n`);
    expect(call(fetch, 0)).toEqual({
      url: '/api/skills/validate',
      method: 'POST',
      body: { markdown: MD },
    });
    expect(call(fetch, 1)).toEqual({
      url: '/api/skills/preview-edit',
      method: 'POST',
      body: { markdown: MD, ops },
    });
  });

  it('creates, updates, duplicates, archives and rolls back with the contract bodies', async () => {
    const { api, fetch } = apiWith((_url, init) =>
      json(detail, init?.method === 'PUT' ? 200 : 201),
    );
    await api.create({ markdown: MD, note: 'ilk' });
    await api.update('giris-testi', { markdown: MD, baseRevision: 3 });
    await api.duplicate('giris-testi', 'giris-testi-2');
    await api.archive('giris-testi', true);
    await api.rollback('giris-testi', 2);
    expect([0, 1, 2, 3, 4].map((index) => call(fetch, index))).toEqual([
      { url: '/api/skills', method: 'POST', body: { markdown: MD, note: 'ilk' } },
      { url: '/api/skills/giris-testi', method: 'PUT', body: { markdown: MD, baseRevision: 3 } },
      { url: '/api/skills/giris-testi/duplicate', method: 'POST', body: { name: 'giris-testi-2' } },
      { url: '/api/skills/giris-testi/archive', method: 'POST', body: { archived: true } },
      { url: '/api/skills/giris-testi/rollback', method: 'POST', body: { revision: 2 } },
    ]);
  });

  it('deletes with DELETE and accepts the empty 204 answer', async () => {
    const { api, fetch } = apiWith(() => new Response(null, { status: 204 }));
    await expect(api.remove('giris-testi')).resolves.toBeUndefined();
    expect(call(fetch)).toEqual({
      url: '/api/skills/giris-testi',
      method: 'DELETE',
      body: undefined,
    });
  });

  it('reads a revision, a diff and a file', async () => {
    const diff = {
      from: 1,
      to: 3,
      added: 1,
      removed: 0,
      hunks: [{ lines: [{ kind: 'added', text: 'x', oldLine: null, newLine: 4 }] }],
    };
    const file = { path: 'references/a b.md', content: '# a', truncated: false };
    const { api, fetch } = apiWith((url) =>
      json(
        url.includes('/revisions/')
          ? { revision: 2, markdown: MD }
          : url.includes('/diff')
            ? diff
            : file,
      ),
    );
    await expect(api.revision('s', 2)).resolves.toEqual({ revision: 2, markdown: MD });
    await expect(api.diff('s', 1, 3)).resolves.toEqual(diff);
    await expect(api.file('s', 'references/a b.md')).resolves.toEqual(file);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/skills/s/revisions/2',
      '/api/skills/s/diff?from=1&to=3',
      '/api/skills/s/file?path=references%2Fa+b.md',
    ]);
  });

  it('imports markdown or a bundle and exports a bundle', async () => {
    const bundle = {
      format: 'jarqa-skill/1' as const,
      name: 'giris-testi',
      files: [{ path: 'SKILL.md', encoding: 'utf8' as const, content: MD }],
    };
    const { api, fetch } = apiWith((url) => json(url.endsWith('/export') ? bundle : detail, 201));
    await api.import({ markdown: MD });
    await api.import({ bundle, onConflict: 'rename', newName: 'yeni-ad' });
    await expect(api.export('giris-testi')).resolves.toEqual(bundle);
    expect(call(fetch, 0)).toEqual({
      url: '/api/skills/import',
      method: 'POST',
      body: { markdown: MD },
    });
    expect(call(fetch, 1).body).toEqual({ bundle, onConflict: 'rename', newName: 'yeni-ad' });
    expect(call(fetch, 2)).toMatchObject({ url: '/api/skills/giris-testi/export', method: 'GET' });
  });

  it('surfaces each conflict with its reason', async () => {
    const cases = [
      [
        'stale_revision',
        (api: ReturnType<typeof createSkillsApi>) =>
          api.update('s', { markdown: MD, baseRevision: 1 }),
      ],
      ['name_conflict', (api: ReturnType<typeof createSkillsApi>) => api.create({ markdown: MD })],
      [
        'version_conflict',
        (api: ReturnType<typeof createSkillsApi>) => api.import({ markdown: MD }),
      ],
      ['builtin_read_only', (api: ReturnType<typeof createSkillsApi>) => api.remove('s')],
    ] as const;
    for (const [kind, run] of cases) {
      const { api } = apiWith(() => conflict(kind));
      const error = await run(api).catch((cause: unknown) => cause);
      expect(conflictKind(error), kind).toBe(kind);
    }
  });

  it('surfaces a save refused for error-level issues as validation_failed, not as a conflict', async () => {
    const { api } = apiWith(() =>
      apiError(400, 'validation_failed', [{ path: 'markdown', message: 'workflow.empty' }]),
    );
    const error = await api
      .update('s', { markdown: MD, baseRevision: 1 })
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'validation_failed', status: 400 });
    expect(conflictKind(error)).toBeNull();
  });

  it('gives writes, preview and import more time than a read, and still times out', async () => {
    expect(DEFINITION_WRITE_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(SKILL_PREVIEW_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(SKILL_IMPORT_TIMEOUT_MS).toBeGreaterThanOrEqual(SKILL_PREVIEW_TIMEOUT_MS);

    // The client's short read deadline does not cut a write off.
    const slow = slowFetch(60, () => json(detail));
    const patient = createSkillsApi({ fetch: slow as typeof fetch, timeoutMs: 10 });
    await expect(patient.update('s', { markdown: MD, baseRevision: 1 })).resolves.toEqual(detail);
    await expect(patient.get('s')).rejects.toMatchObject({ kind: 'timeout' });

    const hanging = createSkillsApi({
      fetch: hangingFetch() as typeof fetch,
      previewTimeoutMs: 20,
      importTimeoutMs: 20,
    });
    await expect(hanging.previewEdit(MD, [{ op: 'remove_step', index: 0 }])).rejects.toMatchObject({
      kind: 'timeout',
    });
    await expect(hanging.import({ markdown: MD })).rejects.toMatchObject({ kind: 'timeout' });
  });
});
