import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import {
  knowledgeDocument,
  knowledgeHealth,
  knowledgeList,
  knowledgePlan,
  knowledgeRun,
  knowledgeSource,
  RUN_ID,
  SOURCE_ID,
} from '../test/knowledge';
import { ApiClientError } from './client';
import {
  createKnowledgeApi,
  isKnowledgeDisabled,
  knowledgeErrorCode,
  profileRefusalReason,
} from './knowledge';

const apiWith = withFetch(createKnowledgeApi);
const REF = { sourceId: SOURCE_ID, documentId: 'markdown/favoriler/a b/kurallar.md' };

describe('knowledge api', () => {
  it('reads health (also with the module off) and declares the profile', async () => {
    const off = {
      ...knowledgeHealth(),
      enabled: false,
      status: 'unknown' as const,
      reachable: false,
      version: null,
      profile: null,
    };
    const health = apiWith(() => json(off));
    await expect(health.api.health()).resolves.toEqual(off);
    expect(call(health.fetch)).toMatchObject({ url: '/api/knowledge/health', method: 'GET' });

    const profile = apiWith(() => json(knowledgeHealth().profile));
    await expect(profile.api.setProfile('subscription')).resolves.toMatchObject({
      declared: 'local',
    });
    expect(call(profile.fetch)).toEqual({
      url: '/api/knowledge/profile',
      method: 'PUT',
      body: { declared: 'subscription' },
    });
  });

  it('lists, creates, updates and removes sources', async () => {
    const list = apiWith(() => json(knowledgeList()));
    await expect(list.api.sources.list()).resolves.toEqual(knowledgeList());
    expect(call(list.fetch)).toMatchObject({ url: '/api/knowledge/sources', method: 'GET' });

    const body = {
      kind: 'markdown',
      name: 'Favoriler',
      location: { type: 'directory', path: '/srv/kb/favoriler' },
      collection: 'favoriler',
      scope: 'kb-favoriler',
      area: 'business_rules',
      contentPolicy: 'local_only',
    } as const;
    const created = apiWith(() => json(knowledgeSource(), 201));
    await expect(created.api.sources.create(body)).resolves.toEqual(knowledgeSource());
    expect(call(created.fetch)).toEqual({ url: '/api/knowledge/sources', method: 'POST', body });

    const options = { ...knowledgeSource().options, maskSecrets: true };
    const updated = apiWith(() => json(knowledgeSource({ options })));
    await expect(updated.api.sources.update(SOURCE_ID, { options })).resolves.toMatchObject({
      options: { maskSecrets: true },
    });
    expect(call(updated.fetch)).toEqual({
      url: `/api/knowledge/sources/${SOURCE_ID}`,
      method: 'PATCH',
      body: { options },
    });

    const run = knowledgeRun({ mode: 'purge' });
    const removed = apiWith(() => json({ run }, 202));
    await expect(removed.api.sources.remove(SOURCE_ID)).resolves.toEqual({ run });
    expect(call(removed.fetch)).toMatchObject({
      url: `/api/knowledge/sources/${SOURCE_ID}`,
      method: 'DELETE',
    });
  });

  it('previews and starts a sync', async () => {
    const preview = apiWith(() => json(knowledgePlan()));
    await expect(preview.api.sources.preview(SOURCE_ID)).resolves.toEqual(knowledgePlan());
    expect(call(preview.fetch)).toEqual({
      url: `/api/knowledge/sources/${SOURCE_ID}/preview`,
      method: 'POST',
      body: {},
    });

    const sync = apiWith(() => json(knowledgeRun(), 202));
    await expect(
      sync.api.sources.sync(SOURCE_ID, { maxDocs: 50, allowMassDelete: true }),
    ).resolves.toEqual(knowledgeRun());
    expect(call(sync.fetch)).toEqual({
      url: `/api/knowledge/sources/${SOURCE_ID}/sync`,
      method: 'POST',
      body: { maxDocs: 50, allowMassDelete: true },
    });
  });

  it('lists, cancels and resumes runs', async () => {
    const list = apiWith(() => json({ items: [knowledgeRun()] }));
    await expect(list.api.runs.list({ limit: 50 })).resolves.toEqual({ items: [knowledgeRun()] });
    expect(call(list.fetch).url).toBe('/api/knowledge/runs?limit=50');

    const cancelled = apiWith(() => json(knowledgeRun({ status: 'cancelling' })));
    await expect(cancelled.api.runs.cancel(RUN_ID)).resolves.toMatchObject({
      status: 'cancelling',
    });
    expect(call(cancelled.fetch)).toMatchObject({
      url: `/api/knowledge/runs/${RUN_ID}/cancel`,
      method: 'POST',
    });

    const resumed = apiWith(() => json(knowledgeRun({ attempt: 2 }), 202));
    await expect(resumed.api.runs.resume(RUN_ID)).resolves.toMatchObject({ attempt: 2 });
    expect(call(resumed.fetch).url).toBe(`/api/knowledge/runs/${RUN_ID}/resume`);
  });

  it('keeps a document id (it holds "/") out of the path: query for reads, body for writes', async () => {
    const page = { items: [knowledgeDocument()], next: null };
    const list = apiWith(() => json(page));
    await expect(
      list.api.documents.list({
        sourceId: SOURCE_ID,
        limit: 100,
        after: 'markdown/favoriler/a.md',
      }),
    ).resolves.toEqual(page);
    expect(call(list.fetch).url).toBe(
      `/api/knowledge/documents?sourceId=${SOURCE_ID}&limit=100&after=markdown%2Ffavoriler%2Fa.md`,
    );

    const text = {
      documentId: REF.documentId,
      bank: 'jqs-kb',
      text: 'düz metin',
      truncated: false,
    };
    const content = apiWith(() => json(text));
    await expect(content.api.documents.content(REF)).resolves.toEqual(text);
    expect(call(content.fetch)).toMatchObject({
      url: `/api/knowledge/documents/content?sourceId=${SOURCE_ID}&documentId=markdown%2Ffavoriler%2Fa+b%2Fkurallar.md`,
      method: 'GET',
    });

    const removed = apiWith(() => json(knowledgeDocument({ status: 'skipped', bank: null })));
    await removed.api.documents.remove(REF);
    expect(call(removed.fetch)).toEqual({
      url: '/api/knowledge/documents/delete',
      method: 'POST',
      body: REF,
    });
    const included = apiWith(() => json(knowledgeDocument()));
    await included.api.documents.include(REF);
    expect(call(included.fetch)).toEqual({
      url: '/api/knowledge/documents/include',
      method: 'POST',
      body: REF,
    });
  });

  it('tells "module off" and a profile refusal apart from other failures', async () => {
    const off = apiWith(() => apiError(409, 'knowledge_disabled'));
    const disabled = await off.api.sources.list().catch((error: unknown) => error);
    expect(isKnowledgeDisabled(disabled)).toBe(true);
    expect(profileRefusalReason(disabled)).toBeNull();

    const refused = apiWith(() =>
      json(
        {
          error: {
            code: 'knowledge_profile_refused',
            message: 'Bu kaynak yalnız yerel modelle işlenebilir.',
            requestId: 'r-2',
          },
        },
        409,
      ),
    );
    const refusal = await refused.api.sources.sync(SOURCE_ID).catch((error: unknown) => error);
    expect(knowledgeErrorCode(refusal)).toBe('knowledge_profile_refused');
    expect(profileRefusalReason(refusal)).toBe('Bu kaynak yalnız yerel modelle işlenebilir.');
    expect(isKnowledgeDisabled(refusal)).toBe(false);

    // Not a refusal of the server: no code is read into it.
    expect(isKnowledgeDisabled(new ApiClientError('network', 'fetch failed'))).toBe(false);
    expect(knowledgeErrorCode(new Error('x'))).toBeNull();
  });
});
