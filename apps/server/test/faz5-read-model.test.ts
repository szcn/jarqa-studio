import { describe, expect, it } from 'vitest';
import {
  AssertionListResponse,
  EVIDENCE_PAGE_MAX,
  EVIDENCE_SLICE_MAX_BYTES,
  EvidenceContentSlice,
  EvidenceListResponse,
  PreferenceResponse,
  PreferencesResponse,
  RunStepListResponse,
  RunSummary,
  WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES,
  WorkspacePreferences,
} from '@studio/contracts';
import type { Evidence } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { cutTextSlice, SLICE_GUARD_BYTES, sliceWindow } from '../src/execution/evidence-slice.ts';
import { EvidenceStore } from '../src/execution/evidence-store.ts';
import { createHttpEngine } from '../src/execution/http/index.ts';
import { chat, count, createDone, expectApiError, ofType } from './chat-helpers.ts';
import { CASE, PNG, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { get } from './faz5-helpers.ts';
import { onCleanup } from './helpers.ts';
import { startTarget } from './http-helpers.ts';

const put = (app: FastifyInstance, url: string, value: unknown) =>
  app.inject({ method: 'PUT', url, payload: { value } });
const del = (app: FastifyInstance, url: string) => app.inject({ method: 'DELETE', url });

/** Writes evidence straight into a run's store, as the engine does after masking. */
function writer(r: Rig, runId: string) {
  const store = new EvidenceStore({ dataDir: r.dataDir, store: r.execution.store });
  return (
    data: Buffer | string,
    over: Partial<Parameters<EvidenceStore['write']>[0]> = {},
  ): Evidence =>
    store.write(
      {
        runId,
        caseId: null,
        stepId: null,
        agentId: null,
        type: 'log',
        title: 'Kayıt',
        mediaType: 'text/plain',
        extension: 'txt',
        data: typeof data === 'string' ? Buffer.from(data, 'utf8') : data,
        ...over,
      },
      1024 * 1024 * 1024,
    );
}

/** Reads a whole evidence in slices of `limit` bytes. */
async function readSlices(app: FastifyInstance, id: string, limit: number) {
  const slices: EvidenceContentSlice[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const res = await get(app, `/api/evidence/${id}/content?offset=${offset}&limit=${limit}`);
    if (res.statusCode !== 200) throw new Error(`${res.statusCode} ${res.body}`);
    expect(res.headers['content-type']).toContain('application/json');
    const slice = EvidenceContentSlice.parse(res.json());
    slices.push(slice);
    offset = slice.nextOffset;
    if (slices.length > 100_000) throw new Error('slices never ended');
  }
  return slices;
}

/** Byte ranges of every mask token (reference or `•` run) in `text`. */
function tokenRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let seenChars = 0;
  let seenBytes = 0;
  for (const match of text.matchAll(/\{\{\s*(?:secret|var):[^{}\s]+\s*\}\}|•+/g)) {
    seenBytes += Buffer.byteLength(text.slice(seenChars, match.index));
    const length = Buffer.byteLength(match[0]);
    ranges.push([seenBytes, seenBytes + length]);
    seenBytes += length;
    seenChars = match.index + match[0].length;
  }
  return ranges;
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: Math.max(0, to - from) }, (_, index) => from + index);

/** Whether a slice boundary at byte `at` falls strictly inside a token. */
const tears = (ranges: Array<[number, number]>, at: number): boolean =>
  ranges.some(([from, to]) => from < at && at < to);

describe('evidence content slices', () => {
  const MASKED =
    'Authorization: {{secret:API_TOKEN}}\n' +
    'parola=••••••&kullanıcı=ayşe\n' +
    'gövde: {"token":"{{ secret:PAROLA }}","ad":"Şükrü Çağlayan","id":"{{var:siparis_no}}"}\n';

  it('cutting never splits a character, a reference or a mask run (every offset and limit)', () => {
    const bytes = Buffer.from(MASKED.repeat(3), 'utf8');
    const total = bytes.length;
    const tokens = tokenRanges(MASKED.repeat(3));
    expect(tokens).toHaveLength(12);
    for (const limit of [1, 2, 3, 5, 8, 13, 40]) {
      for (let offset = 0; offset < total; offset += 1) {
        const window = sliceWindow(offset, limit);
        const read = bytes.subarray(window.start, Math.min(total, window.end + 1));
        const slice = cutTextSlice(read, window.start, total, offset, limit);
        // Whole characters: the text is exactly the bytes it claims to be.
        expect(Buffer.from(slice.text, 'utf8')).toEqual(
          bytes.subarray(slice.offset, slice.offset + slice.length),
        );
        expect(slice.text).not.toContain('�');
        expect(slice.offset).toBeLessThanOrEqual(offset);
        expect(slice.offset + slice.length).toBeGreaterThan(offset);
        // Neither edge lies inside a reference or a mask run.
        expect(tears(tokens, slice.offset), `${offset}+${limit} start`).toBe(false);
        expect(tears(tokens, slice.offset + slice.length), `${offset}+${limit} end`).toBe(false);
        for (const run of slice.text.match(/•+/g) ?? []) expect(run).toBe('••••••');
        expect(slice.nextOffset).toBe(slice.hasMore ? slice.offset + slice.length : null);
      }
    }
  });

  it('pages a large masked body; the slices join to the stored content exactly', async () => {
    const r = await rig();
    const runId = await r.startRun();
    const write = writer(r, runId);
    const body = MASKED.repeat(4000); // ~630 kB
    const stored = write(body, {
      type: 'http_exchange',
      mediaType: 'application/json',
      extension: 'json',
    });
    expect(stored.sizeBytes).toBeGreaterThan(2 * EVIDENCE_SLICE_MAX_BYTES);
    const tokens = new Set(tokenRanges(body).flatMap(([from, to]) => range(from + 1, to)));

    for (const limit of [EVIDENCE_SLICE_MAX_BYTES, 65_536, 4099]) {
      const slices = await readSlices(r.app, stored.id, limit);
      expect(slices.map((s) => s.text).join('')).toBe(body);
      expect(slices.at(-1)).toMatchObject({ hasMore: false, nextOffset: null });
      let expected = 0;
      for (const slice of slices) {
        // Contiguous, no overlap, never much more than asked for.
        expect(slice.offset).toBe(expected);
        expect(slice.totalBytes).toBe(stored.sizeBytes);
        expect(slice.length).toBeLessThanOrEqual(limit + SLICE_GUARD_BYTES);
        expect(slice.mediaType).toBe('application/json');
        expect(tokens.has(slice.offset)).toBe(false);
        expected += slice.length;
      }
      expect(expected).toBe(stored.sizeBytes);
    }
    // The default limit applies when only an offset is given; an offset inside a token snaps back.
    const inside = body.indexOf('{{secret:API_TOKEN}}') + 5;
    const snapped = EvidenceContentSlice.parse(
      (await get(r.app, `/api/evidence/${stored.id}/content?offset=${inside}`)).json(),
    );
    expect(snapped.offset).toBe(inside - 5);
    expect(snapped.length).toBeGreaterThanOrEqual(65_536);
    expect(snapped.text.startsWith('{{secret:API_TOKEN}}')).toBe(true);
    // The end of the content is an empty last slice, not an error.
    expect(
      EvidenceContentSlice.parse(
        (await get(r.app, `/api/evidence/${stored.id}/content?offset=${stored.sizeBytes}`)).json(),
      ),
    ).toMatchObject({ text: '', length: 0, hasMore: false, nextOffset: null });
  });

  it('a slice of a real exchange shows only what the engine stored: masked values', async () => {
    // The real HTTP engine against a real local server.
    const target = await startTarget();
    onCleanup(() => target.close());
    const r = await rig({ environment: false, execution: { http: createHttpEngine() } });
    await r.execution.environments.create({
      name: 'Hedef',
      baseUrl: target.origin,
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    });
    const caller = r.caller();
    const runId = await r.startRun(caller, target.origin);
    await r.tools.beginCase(runId, CASE, caller);
    const done = await r.tools.request(
      runId,
      {
        description: 'Giriş',
        spec: {
          method: 'POST',
          url: '/api/users',
          headers: { Authorization: 'Bearer cok-gizli-anahtar-123456' },
          json: { user: 'ayse', password: 'Pazar123!', note: 'ş'.repeat(300) },
        },
        assertions: [],
      },
      caller,
    );
    // The values did reach the server; the evidence carries masks instead.
    expect(target.seen.at(-1)!.headers.authorization).toBe('Bearer cok-gizli-anahtar-123456');
    expect(target.seen.at(-1)!.body).toContain('Pazar123!');
    const whole = (await get(r.app, `/api/evidence/${done.evidence.id}/content`)).body;
    expect(whole).not.toContain('cok-gizli-anahtar-123456');
    expect(whole).not.toContain('Pazar123!');
    expect(whole).toContain('••••••');
    expect(whole).toContain('ayse');
    const tokens = tokenRanges(whole);
    expect(tokens.length).toBeGreaterThanOrEqual(2);
    for (const limit of [1, 7, 64, 100_000]) {
      const slices = await readSlices(r.app, done.evidence.id, limit);
      expect(slices.map((s) => s.text).join('')).toBe(whole);
      for (const slice of slices) {
        expect(slice.text).not.toContain('gizli-anahtar');
        expect(slice.text).not.toContain('Pazar123');
        expect(slice.text).not.toContain('\uFFFD');
        expect(tears(tokens, slice.offset)).toBe(false);
        expect(tears(tokens, slice.offset + slice.length)).toBe(false);
      }
    }
  });

  it('refuses what cannot be sliced and leaves the unsliced endpoint as it was', async () => {
    const r = await rig();
    const runId = await r.startRun();
    const write = writer(r, runId);
    const text = write('satır 1\nsatır 2\n');
    const image = write(PNG, { type: 'screenshot', mediaType: 'image/png', extension: 'png' });
    const secretLog = write('hassas kayıt', { sensitive: true });
    const html = write('<b>x</b>', { mediaType: 'text/html', extension: 'html' });

    // Unsliced: raw bytes, the stored media type, exactly as before.
    const raw = await get(r.app, `/api/evidence/${text.id}/content`);
    expect(raw.statusCode).toBe(200);
    expect(raw.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(raw.headers['content-length']).toBe(String(text.sizeBytes));
    expect(raw.body).toBe('satır 1\nsatır 2\n');
    expect((await get(r.app, `/api/evidence/${image.id}/content`)).rawPayload).toEqual(PNG);

    // Sliced text of any text type comes as JSON: never rendered, whatever it contains.
    const htmlSlice = await get(r.app, `/api/evidence/${html.id}/content?limit=100`);
    expect(htmlSlice.headers['content-type']).toContain('application/json');
    expect(htmlSlice.headers['x-content-type-options']).toBe('nosniff');
    expect(EvidenceContentSlice.parse(htmlSlice.json())).toMatchObject({
      text: '<b>x</b>',
      mediaType: 'text/html',
    });

    for (const id of [image.id, secretLog.id])
      expectApiError(
        await get(r.app, `/api/evidence/${id}/content?offset=0&limit=10`),
        415,
        'unsupported_media_type',
      );
    for (const query of [
      `offset=${text.sizeBytes + 1}`,
      'offset=-1',
      'offset=abc',
      'limit=0',
      `limit=${EVIDENCE_SLICE_MAX_BYTES + 1}`,
    ])
      expectApiError(
        await get(r.app, `/api/evidence/${text.id}/content?${query}`),
        400,
        'validation_failed',
      );
    expectApiError(await get(r.app, '/api/evidence/nope/content?offset=0'), 404, 'not_found');
    // A file removed by retention is a 410 in slice mode too.
    r.execution.store.markEvidenceMissing(text.id);
    expectApiError(await get(r.app, `/api/evidence/${text.id}/content?offset=0`), 410, 'not_found');
  });
});

describe('long timelines: a 400-step run', () => {
  it('steps, assertions and evidence page by cursor without gaps or duplicates', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    // 400 steps (the per-run ceiling): 200 actions and 200 assertions, each with a screenshot.
    for (let n = 0; n < 200; n += 1) {
      await r.tools.act(
        runId,
        { action: 'click', target: { locator: { role: 'button', name: `Düğme ${n}` } } },
        caller,
      );
      await r.tools.assertUi(runId, { description: `kontrol ${n}`, spec: VISIBLE }, caller);
    }
    expect(r.execution.store.countSteps(runId)).toBe(400);

    // Steps: `after` is the index of the last step seen.
    const steps: number[] = [];
    let after = -1;
    for (;;) {
      const page = RunStepListResponse.parse(
        (await get(r.app, `/api/test-runs/${runId}/steps?after=${after}&limit=150`)).json(),
      );
      steps.push(...page.items.map((step) => step.index));
      after = page.items.at(-1)!.index;
      expect(page.items.length).toBeLessThanOrEqual(150);
      if (!page.hasMore) break;
    }
    expect(steps).toEqual(Array.from({ length: 400 }, (_, index) => index));
    // The largest page still is not the whole run.
    const widest = RunStepListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/steps?limit=500`)).json(),
    );
    expect(widest).toMatchObject({ hasMore: false });
    expect(widest.items).toHaveLength(400);
    expectApiError(
      await get(r.app, `/api/test-runs/${runId}/steps?limit=501`),
      400,
      'validation_failed',
    );

    // Assertions: `after` is the id of the last one seen.
    const assertions: string[] = [];
    let cursor = '';
    for (;;) {
      const page = AssertionListResponse.parse(
        (
          await get(
            r.app,
            `/api/test-runs/${runId}/assertions?limit=64${cursor ? `&after=${cursor}` : ''}`,
          )
        ).json(),
      );
      assertions.push(...page.items.map((a) => a.description));
      cursor = page.items.at(-1)!.id;
      if (!page.hasMore) break;
    }
    expect(assertions).toEqual(Array.from({ length: 200 }, (_, n) => `kontrol ${n}`));

    // Evidence: paged by `nextCursor`; the unpaged call still returns everything.
    const everything = EvidenceListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/evidence`)).json(),
    );
    expect(everything).toMatchObject({ hasMore: false, nextCursor: null });
    expect(everything.items.length).toBeGreaterThanOrEqual(200);
    const paged: string[] = [];
    let next: string | null = null;
    let pages = 0;
    do {
      const page: EvidenceListResponse = EvidenceListResponse.parse(
        (
          await get(
            r.app,
            `/api/test-runs/${runId}/evidence?limit=37${next ? `&after=${next}` : ''}`,
          )
        ).json(),
      );
      expect(page.items.length).toBeLessThanOrEqual(37);
      expect(page.nextCursor).toBe(page.hasMore ? page.items.at(-1)!.id : null);
      paged.push(...page.items.map((item) => item.id));
      next = page.nextCursor ?? null;
      pages += 1;
    } while (next !== null);
    expect(paged).toEqual(everything.items.map((item) => item.id));
    expect(new Set(paged).size).toBe(paged.length);
    expect(pages).toBe(Math.ceil(paged.length / 37));

    // Filters and the cursor compose.
    const shots = EvidenceListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/evidence?type=screenshot&limit=5`)).json(),
    );
    expect(shots.items.every((item) => item.type === 'screenshot')).toBe(true);
    const moreShots = EvidenceListResponse.parse(
      (
        await get(
          r.app,
          `/api/test-runs/${runId}/evidence?type=screenshot&limit=5&after=${shots.nextCursor}`,
        )
      ).json(),
    );
    const allShots = everything.items.filter((item) => item.type === 'screenshot');
    expect([...shots.items, ...moreShots.items].map((i) => i.id)).toEqual(
      allShots.slice(0, 10).map((i) => i.id),
    );

    // A cursor from another run, an unknown one and an oversized page are refused.
    const otherRun = await r.startRun();
    const foreign = writer(r, otherRun)('x');
    for (const query of [
      `after=${foreign.id}`,
      'after=nope',
      `limit=${EVIDENCE_PAGE_MAX + 1}`,
      'limit=0',
    ])
      expectApiError(
        await get(r.app, `/api/test-runs/${runId}/evidence?${query}`),
        400,
        'validation_failed',
      );
    expectApiError(await get(r.app, '/api/test-runs/nope/evidence'), 404, 'not_found');
  }, 60_000);
});

describe('GET /api/test-runs/:id/summary', () => {
  it('derives the summary from the record, live and finished, and changes nothing', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);

    const live = RunSummary.parse((await get(r.app, `/api/test-runs/${runId}/summary`)).json());
    expect(live).toMatchObject({
      final: false,
      durationMs: null,
      environmentName: 'Mağaza',
      counts: { total: 1, open: 1 },
      cases: [{ title: CASE.title, state: 'running', result: null, classification: null }],
    });

    await r.tools.endCase(runId, {}, caller);
    // A second case that fails its assertion, and one the agent could not run.
    await r.tools.beginCase(
      runId,
      { ...CASE, title: 'Hatalı giriş', technique: 'negative' },
      caller,
    );
    r.browser.onAssert = () => ({ status: 'failed', actual: 'gizli', reason: 'öğe görünmüyor' });
    await r.tools.assertUi(runId, { description: 'uyarı görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Ödeme', kind: 'api' }, caller);
    await r.tools.request(
      runId,
      { description: 'Liste', spec: { method: 'GET', url: '/api/items' }, assertions: [] },
      caller,
    );
    await r.tools.endCase(runId, { outcome: 'blocked', reason: 'Ödeme ortamı kapalı' }, caller);
    await r.tools.finish(runId, { summary: 'İki test bitti, biri engellendi.' }, caller);

    const sequence = r.app.studio.bus.lastSequence;
    const changes = () =>
      (r.app.studio.database.sqlite.prepare('SELECT total_changes() AS n').get() as { n: number })
        .n;
    const written = changes();
    const res = await get(r.app, `/api/test-runs/${runId}/summary`);
    expect(res.statusCode, res.body).toBe(200);
    const summary = RunSummary.parse(res.json());
    const run = r.execution.runs.get(runId);
    const evidence = r.execution.runs.evidence(runId, {});

    expect(summary.run).toEqual(run);
    expect(summary).toMatchObject({
      final: true,
      counts: run.counts,
      durationMs: run.durationMs,
      environmentName: 'Mağaza',
      skills: run.skills,
    });
    expect(summary.counts).toMatchObject({ total: 3, passed: 1, failed: 1, blocked: 1, open: 0 });
    expect(summary.cases.map((c) => [c.title, c.result, c.reason === null])).toEqual([
      [CASE.title, 'passed', true],
      ['Hatalı giriş', 'failed', expect.any(Boolean)],
      ['Ödeme', 'blocked', false],
    ]);
    expect(summary.cases[2]).toMatchObject({
      kind: 'api',
      reason: 'Ödeme ortamı kapalı',
      agentId: 'ui-test-expert',
      classification: null,
      reproducibility: null,
      hasDefect: false,
    });
    for (const item of summary.cases) {
      expect(item.durationMs).toEqual(expect.any(Number));
      expect(item.evidenceCount).toBe(evidence.filter((e) => e.caseId === item.id).length);
    }
    // Counts agree with what the list endpoints return.
    expect(summary.steps.total).toBe(r.execution.store.countSteps(runId));
    expect(summary.assertions).toMatchObject({ total: 2, passed: 1, failed: 1, aiJudgements: 0 });
    expect(summary.evidence.total).toBe(evidence.length);
    expect(summary.evidence.totalBytes).toBe(evidence.reduce((sum, e) => sum + e.sizeBytes, 0));
    const byType: Record<string, number> = {};
    for (const item of evidence) byType[item.type] = (byType[item.type] ?? 0) + 1;
    expect(summary.evidence.byType).toEqual(byType);
    expect(summary.evidence.byType.http_exchange).toBe(1);
    expect(summary.agents).toEqual([
      {
        id: 'ui-test-expert',
        name: 'UI uzmanı',
        version: '1.0.0',
        cases: 3,
        steps: summary.steps.total,
      },
    ]);

    // Derived again on every call, identically; a read model writes nothing and says nothing.
    expect((await get(r.app, `/api/test-runs/${runId}/summary`)).json()).toEqual(res.json());
    expect(r.app.studio.bus.lastSequence).toBe(sequence);
    expect(changes()).toBe(written);
    expectApiError(await get(r.app, '/api/test-runs/nope/summary'), 404, 'not_found');
  });

  it('carries the verification class and the retraction reason of a case', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const begun = await r.tools.beginCase(runId, CASE, caller);
    r.browser.onAssert = () => ({ status: 'failed', actual: 'gizli', reason: 'öğe görünmüyor' });
    await r.tools.assertUi(runId, { description: 'uyarı görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    await r.tools.finish(runId, { summary: 'bitti' }, caller);
    const reason = 'Beklenti yanlıştı: düğme bu sayfada hiç yok.';
    const retracted = await r.app.inject({
      method: 'POST',
      url: `/api/test-runs/${runId}/cases/${begun.testCase.id}/retract`,
      payload: { reason },
    });
    expect(retracted.statusCode, retracted.body).toBe(200);
    const summary = RunSummary.parse((await get(r.app, `/api/test-runs/${runId}/summary`)).json());
    expect(summary.cases[0]).toMatchObject({
      result: 'inconclusive',
      reason: `Geri çekildi: ${reason}`,
      classification: 'test_error',
      reproducibility: 'not_verified',
    });
    expect(summary.counts).toMatchObject({ failed: 0, inconclusive: 1 });
    expect(summary.assertions.failed).toBe(1);
  });
});

describe('workspace preferences per conversation', () => {
  it('stores the validated keys of a conversation and announces each change', async () => {
    const { app, events } = await chat();
    const one = (await createDone(app, 'bir')).conversation.id;
    const two = (await createDone(app, 'iki')).conversation.id;
    const base = `/api/preferences/workspace:${one}`;

    expect(PreferencesResponse.parse((await get(app, base)).json())).toEqual({
      scope: `workspace:${one}`,
      values: {},
    });
    const layout = { main: 'live_browser', sizes: [42, 58], timeline: { collapsed: true } };
    for (const [key, value] of [
      ['followMode', 'manual'],
      ['pinnedPanel', 'live_browser:run-1'],
      ['layout', layout],
      ['watchedAgentRunId', 'b2a3c1de-0000-4000-8000-000000000001'],
    ] as const) {
      const res = await put(app, `${base}/${key}`, value);
      expect(res.statusCode, res.body).toBe(200);
      expect(PreferenceResponse.parse(res.json())).toMatchObject({
        scope: `workspace:${one}`,
        key,
        value,
      });
    }
    const stored = PreferencesResponse.parse((await get(app, base)).json());
    expect(WorkspacePreferences.parse(stored.values)).toEqual({
      followMode: 'manual',
      pinnedPanel: 'live_browser:run-1',
      layout,
      watchedAgentRunId: 'b2a3c1de-0000-4000-8000-000000000001',
    });
    // Nullable keys can be cleared by value; another conversation sees none of it.
    expect((await put(app, `${base}/pinnedPanel`, null)).statusCode).toBe(200);
    expect((await put(app, `${base}/watchedAgentRunId`, null)).statusCode).toBe(200);
    expect(
      PreferencesResponse.parse((await get(app, `/api/preferences/workspace:${two}`)).json())
        .values,
    ).toEqual({});
    // The global scopes are untouched.
    expect(
      PreferencesResponse.parse((await get(app, '/api/preferences/workspace')).json()).values,
    ).toEqual({});

    const announced = ofType(events, 'preferences.updated');
    expect(announced).toHaveLength(6);
    for (const event of announced)
      expect(event).toMatchObject({ sessionId: one, payload: { scope: `workspace:${one}` } });
    expect(announced.map((e) => e.payload.key)).toEqual([
      'followMode',
      'pinnedPanel',
      'layout',
      'watchedAgentRunId',
      'pinnedPanel',
      'watchedAgentRunId',
    ]);

    // Delete returns the key to its default; deleting again says nothing.
    expect((await del(app, `${base}/followMode`)).statusCode).toBe(204);
    expect((await del(app, `${base}/followMode`)).statusCode).toBe(204);
    expect(ofType(events, 'preferences.updated')).toHaveLength(7);
    expect(PreferencesResponse.parse((await get(app, base)).json()).values).not.toHaveProperty(
      'followMode',
    );
  });

  it('rejects unknown keys, invalid values, oversized layouts and unknown conversations', async () => {
    const { app, events } = await chat();
    const id = (await createDone(app, 'bir')).conversation.id;
    const base = `/api/preferences/workspace:${id}`;
    const before = ofType(events, 'preferences.updated').length;

    for (const key of ['theme', 'follow', 'layout.extra', 'sidebar.collapsed'])
      expectApiError(await put(app, `${base}/${key}`, 'x'), 400, 'validation_failed');
    expectApiError(await del(app, `${base}/theme`), 400, 'validation_failed');
    for (const [key, value] of [
      ['followMode', 'sometimes'],
      ['followMode', null],
      ['pinnedPanel', ''],
      ['pinnedPanel', '<script>'],
      ['pinnedPanel', 'x'.repeat(65)],
      ['pinnedPanel', 7],
      ['layout', 'not an object'],
      ['layout', [1, 2]],
      ['layout', null],
      ['watchedAgentRunId', ''],
      ['watchedAgentRunId', 42],
    ] as const)
      expectApiError(await put(app, `${base}/${key}`, value), 400, 'validation_failed');

    // 8 kB is the ceiling for the layout.
    const fits = { panels: 'x'.repeat(WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES - 20) };
    expect(Buffer.byteLength(JSON.stringify(fits))).toBeLessThanOrEqual(
      WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES,
    );
    expect((await put(app, `${base}/layout`, fits)).statusCode).toBe(200);
    expectApiError(
      await put(app, `${base}/layout`, {
        panels: 'x'.repeat(WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES),
      }),
      413,
      'payload_too_large',
    );
    // Multi-byte text is measured in bytes.
    expectApiError(
      await put(app, `${base}/layout`, {
        panels: 'ş'.repeat(WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES / 2),
      }),
      413,
      'payload_too_large',
    );

    // The conversation must exist; malformed scopes are not scopes at all.
    for (const method of ['GET', 'PUT', 'DELETE'] as const)
      expectApiError(
        await app.inject({
          method,
          url: `/api/preferences/workspace:nope${method === 'GET' ? '' : '/followMode'}`,
          ...(method === 'PUT' ? { payload: { value: 'auto' } } : {}),
        }),
        404,
        'not_found',
      );
    for (const scope of ['workspace:', 'run:abc', 'workspace:a/b', 'workspace:a b'])
      expect(
        (await get(app, `/api/preferences/${encodeURIComponent(scope)}`)).statusCode,
        scope,
      ).toBe(400);
    expect(ofType(events, 'preferences.updated')).toHaveLength(before + 1);
    // The global scopes still take any key.
    expect((await put(app, '/api/preferences/app/anything.goes', { a: 1 })).statusCode).toBe(200);
  });

  it('a deleted conversation takes its workspace preferences with it', async () => {
    const { app } = await chat();
    const gone = (await createDone(app, 'bir')).conversation.id;
    const stays = (await createDone(app, 'iki')).conversation.id;
    for (const id of [gone, stays]) {
      expect(
        (await put(app, `/api/preferences/workspace:${id}/followMode`, 'manual')).statusCode,
      ).toBe(200);
      expect((await put(app, `/api/preferences/workspace:${id}/layout`, { a: 1 })).statusCode).toBe(
        200,
      );
    }
    expect((await put(app, '/api/preferences/workspace/custom', 1)).statusCode).toBe(200);
    expect(count(app, 'preferences')).toBe(5);

    expect((await del(app, `/api/conversations/${gone}`)).statusCode).toBe(204);
    expect(count(app, 'preferences', `scope = 'workspace:${gone}'`)).toBe(0);
    expect(count(app, 'preferences', `scope = 'workspace:${stays}'`)).toBe(2);
    expect(count(app, 'preferences', `scope = 'workspace'`)).toBe(1);
    expectApiError(await get(app, `/api/preferences/workspace:${gone}`), 404, 'not_found');
  });
});
