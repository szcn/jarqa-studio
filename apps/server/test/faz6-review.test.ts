/**
 * FAZ 6 review findings (independent review of faz6 @ 4555675), one regression test each.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  RunNarrative,
  RunReport,
  RunSnapshot,
  SNAPSHOT_ABSENT_NOTE,
  SNAPSHOT_CAPTURE_FAILED_NOTE,
  TestRunListResponse,
} from '@studio/contracts';
import type { TestPlan } from '@studio/contracts';
import { MASK } from '../src/execution/http/mask.ts';
import { sanitizeDeep, sanitizeText, SANITIZE_MAX_DEPTH } from '../src/reports/sanitize.ts';
import { buildTraceability } from '../src/reports/traceability.ts';
import { REPORT_MAX_ITEMS } from '../src/reports/report.ts';
import { post } from './chat-helpers.ts';
import { agentScript } from './fake-provider.ts';
import { ended, failedCase, get, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

const report = async (w: World, runId: string): Promise<RunReport> => {
  const res = await get(w, `/api/test-runs/${runId}/report`);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return RunReport.parse(res.json());
};
const snapshot = async (w: World, runId: string): Promise<RunSnapshot> =>
  RunSnapshot.parse((await get(w, `/api/test-runs/${runId}/snapshot`)).json());
const narrative = async (w: World, runId: string): Promise<RunNarrative> =>
  RunNarrative.parse((await get(w, `/api/test-runs/${runId}/report/narrative`)).json());
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function conversation(w: World): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  w.app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

const scenario = (id: string, covers: string[]): TestPlan['scenarios'][number] => ({
  id,
  title: `Senaryo ${id}`,
  type: 'positive',
  priority: 'high',
  covers,
  preconditions: [],
  steps: ['adım'],
  expectedResult: 'olur',
  state: 'designed',
  stateReason: null,
  agentId: null,
  skillRef: null,
});

const plan = (requirementId = 'R1'): TestPlan => ({
  taskUnderstanding: 'Giriş sınanır',
  requirements: [{ id: requirementId, text: 'Giriş yapılır', testable: true, ambiguity: null }],
  scope: { inScope: ['giriş'], outOfScope: [] },
  assumptions: [],
  requiredInformation: [],
  selectedAgents: [],
  selectedSkills: [],
  scenarios: [scenario('S1', [requirementId])],
  preconditions: [],
  dependencies: [],
  verificationStrategy: 'deterministik',
  evidenceRequirements: [],
  risks: [],
});

function submitPlan(w: World, conversationId: string, content: TestPlan = plan()): void {
  w.app.studio.agents.drafts.write({
    conversationId,
    kind: 'plan',
    name: null,
    content: JSON.stringify(content),
    title: 'Test planı',
  });
}

describe('1. a run gets only the plan written for it', () => {
  it('an earlier run’s plan is not inherited; a plan sent while the run is live is', async () => {
    const w = await world();
    const conversationId = conversation(w);
    const c = w.caller({ conversationId });
    submitPlan(w, conversationId);
    await sleep(5);
    const first = await start(w, c);
    await uiCase(w, first.id, c, { scenarioId: 'S1', requirementIds: ['R1'] });
    await w.tools.finish(first.id, { summary: '' }, c);
    expect((await snapshot(w, first.id)).plan).toMatchObject({ phase: 'at_start' });

    // The second run of the conversation submits no plan: none is invented for it.
    await sleep(5);
    const second = await start(w, c);
    await uiCase(w, second.id, c);
    await w.tools.finish(second.id, { summary: '' }, c);
    expect((await snapshot(w, second.id)).plan).toBeNull();
    const secondReport = await report(w, second.id);
    expect(secondReport.traceability.source).not.toBe('plan');
    expect(secondReport.traceability.coverage).toBeNull();

    // A plan submitted while the third run is live is its plan, recorded at the end.
    await sleep(5);
    const third = await start(w, c);
    await sleep(5);
    submitPlan(w, conversationId);
    await uiCase(w, third.id, c, { scenarioId: 'S1', requirementIds: ['R1'] });
    await w.tools.finish(third.id, { summary: '' }, c);
    expect((await snapshot(w, third.id)).plan).toMatchObject({ phase: 'at_finish' });
  });

  it('after a crash, finalising at startup looks only inside the run’s own lifetime', async () => {
    const w = await world();
    const conversationId = conversation(w);
    const c = w.caller({ conversationId });
    const run = await start(w, c);
    await uiCase(w, run.id, c);
    // The process died: the run is closed by recovery, never by its own terminal event.
    await sleep(5);
    const diedAt = new Date().toISOString();
    w.app.studio.database.sqlite
      .prepare(`UPDATE test_runs SET state = 'error', finished_at = ? WHERE id = ?`)
      .run(diedAt, run.id);
    await sleep(5);
    // Written after the run ended: belongs to whatever comes next.
    submitPlan(w, conversationId);
    w.app.studio.reports.recover();
    expect((await snapshot(w, run.id)).plan).toBeNull();
  });
});

describe('2. a requirement is verified only by a sound pass', () => {
  it('an unsound "passed" leaves the requirement executed but unverified', () => {
    const base = {
      id: 'c1',
      state: 'finished' as const,
      result: 'passed' as const,
      requirement: null,
      scenarioId: 'S1',
      requirementIds: [],
      assertionIds: [],
      evidenceIds: [],
    };
    const unsound = buildTraceability(plan(), [{ ...base, soundPass: false }]);
    expect(unsound.requirements[0]!.status).toBe('executed_unverified');
    expect(unsound.coverage).toEqual({ numerator: 0, denominator: 1 });
    const sound = buildTraceability(plan(), [{ ...base, soundPass: true }]);
    expect(sound.requirements[0]!.status).toBe('verified');
  });
});

describe('3–4. export sanitisation', () => {
  it('fails closed past the depth limit', () => {
    let deep: unknown = { note: 'derinde: KANARYA-derin-1234' };
    for (let n = 0; n < SANITIZE_MAX_DEPTH + 5; n += 1) deep = { inner: deep };
    const out = JSON.stringify(sanitizeDeep(deep));
    expect(out).not.toContain('KANARYA-derin-1234');
    expect(out).toContain(MASK);
  });

  it('masks every credential form in free text', () => {
    const cases: [string, string][] = [
      ['client_secret=KANARYAcs123456', 'KANARYAcs123456'],
      ['"private_key": "KANARYApk-abcdef"', 'KANARYApk-abcdef'],
      ['sessionid=KANARYAsid998877', 'KANARYAsid998877'],
      ['pwd: KANARYApwd55', 'KANARYApwd55'],
      ['user_password=KANARYAup77', 'KANARYAup77'],
      ['form: name=ayse user_password=KANARYAup88 remember=1', 'KANARYAup88'],
      ['"sessionid":"KANARYAjson1"', 'KANARYAjson1'],
      ['token ghp_KANARYA0123456789abcdefghijABCD', 'ghp_KANARYA0123456789'],
      ['github_pat_KANARYA_0123456789abcdefghij', 'github_pat_KANARYA'],
      ['aws AKIAKANARYA123456789', 'AKIAKANARYA123456789'],
      ['slack xoxb-KANARYA-123456789-abcdef', 'xoxb-KANARYA'],
      [
        'Authorization: Digest username="ayse", realm="x", response="KANARYAdigest6f"',
        'KANARYAdigest6f',
      ],
      [
        '-----BEGIN RSA PRIVATE KEY-----\nKANARYApemMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----',
        'KANARYApem',
      ],
      ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJLQU5BUllBIn0.KANARYAsig1234', 'KANARYAsig1234'],
      ['stripe sk_live_KANARYA0123456789', 'sk_live_KANARYA'],
    ];
    for (const [text, secret] of cases) {
      const out = sanitizeText(text);
      expect(out, text).not.toContain(secret);
      expect(out, text).toContain(MASK);
    }
    // Ordinary text and references stay readable.
    expect(sanitizeText('page=2 sort=price durum: 500')).toBe('page=2 sort=price durum: 500');
    expect(sanitizeText('pwd={{secret:PAROLA}}')).toBe('pwd={{secret:PAROLA}}');
  });
});

describe('5–7, 10. narrative', () => {
  async function failingRun(w: World): Promise<string> {
    const c = w.caller();
    const run = await start(w, c);
    await uiCase(w, run.id, c);
    await failedCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    return run.id;
  }

  it('5. two requests at once start one generation', async () => {
    const w = await world();
    const runId = await failingRun(w);
    // The model answers only when let go: every request arrives while one is in flight.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let generations = 0;
    w.provider.script = async function* (input, n) {
      generations += 1;
      await gate;
      yield* agentScript(w.provider, [
        { structured: { summary: [{ text: 'Başlık kaldı.', refs: ['C2'] }], recommendations: [] } },
      ])(input, n);
    };
    const answers = await Promise.all(
      [1, 2, 3].map(() => post(w.app, `/api/test-runs/${runId}/report/narrative`, {})),
    );
    expect(answers.map((a) => a.statusCode)).toEqual([202, 202, 202]);
    for (const a of answers) expect(RunNarrative.parse(a.json()).status).toBe('generating');
    release();
    await w.app.studio.reports.narrative.settled(runId);
    expect(generations).toBe(1);
    expect((await narrative(w, runId)).status).toBe('ready');
  });

  it('6. a failed regeneration keeps the last ready narrative', async () => {
    const w = await world();
    const runId = await failingRun(w);
    const answers = [
      { summary: [{ text: 'Başlık testi kaldı.', refs: ['C2'] }], recommendations: [] },
      { summary: [{ text: 'Dayanaksız.', refs: ['Z1'] }], recommendations: [] },
    ];
    let call = 0;
    w.provider.script = (input, n) =>
      agentScript(w.provider, [{ structured: answers[Math.min(call++, 1)] }])(input, n);
    await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    await w.app.studio.reports.narrative.settled(runId);
    const first = await narrative(w, runId);
    expect(first.status).toBe('ready');

    const again = await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    // While the new one is generated, the old one is still shown.
    expect(RunNarrative.parse(again.json())).toMatchObject({
      status: 'generating',
      summary: first.summary,
    });
    await w.app.studio.reports.narrative.settled(runId);
    const kept = await narrative(w, runId);
    expect(kept).toMatchObject({ status: 'ready', summary: first.summary });
    expect(kept.error).toMatch(/önceki anlatım duruyor/);

    // A restart in the middle of a regeneration keeps it as well.
    w.app.studio.database.sqlite
      .prepare(`UPDATE run_narratives SET status = 'generating' WHERE run_id = ?`)
      .run(runId);
    w.app.studio.reports.recover();
    expect(await narrative(w, runId)).toMatchObject({ status: 'ready', summary: first.summary });
  });

  it('7. the narrative GET of an unknown run is a 404 without building any report', async () => {
    const w = await world();
    expect((await get(w, '/api/test-runs/yok/report/narrative')).statusCode).toBe(404);
    const runId = await failingRun(w);
    expect((await narrative(w, runId)).status).toBe('none');
  });

  it('10. a requirement named like a case alias cannot be taken for the case', async () => {
    const w = await world();
    const conversationId = conversation(w);
    const c = w.caller({ conversationId });
    submitPlan(w, conversationId, plan('C1'));
    await sleep(5);
    const run = await start(w, c);
    await uiCase(w, run.id, c, { scenarioId: 'S1', requirementIds: ['C1'] });
    await w.tools.finish(run.id, { summary: '' }, c);
    let prompt = '';
    w.provider.script = (input, n) => {
      prompt = input.prompt;
      return agentScript(w.provider, [
        {
          structured: {
            summary: [
              { text: 'Test geçti.', refs: ['C1'] },
              { text: 'Gereksinim doğrulandı.', refs: ['G1'] },
            ],
            recommendations: [],
          },
        },
      ])(input, n);
    };
    await post(w.app, `/api/test-runs/${run.id}/report/narrative`, {});
    await w.app.studio.reports.narrative.settled(run.id);
    const ready = await narrative(w, run.id);
    expect(ready.summary[0]!.citations).toEqual([
      expect.objectContaining({ kind: 'case', id: (await report(w, run.id)).cases[0]!.id }),
    ]);
    expect(ready.summary[1]!.citations).toEqual([
      expect.objectContaining({ kind: 'requirement', id: 'C1' }),
    ]);
    expect(prompt).toMatch(/"ref":\s*"G1"/);
  });
});

describe('7. built reports of finished runs are cached and invalidated', () => {
  it('a retraction, a lost evidence file and a definition change each give a new report', async () => {
    const w = await world();
    const c = w.caller();
    const run = await start(w, c);
    await uiCase(w, run.id, c);
    const failing = await failedCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    const first = await report(w, run.id);
    await sleep(5);
    // Nothing changed: the same build.
    expect((await report(w, run.id)).generatedAt).toBe(first.generatedAt);

    w.execution.runs.retractByUser(run.id, failing.id, 'Beklenen değer yanlış yazılmıştı');
    const retracted = await report(w, run.id);
    expect(retracted.generatedAt).not.toBe(first.generatedAt);
    expect(retracted.cases[1]!.category).toBe('test_error');

    await sleep(5);
    w.execution.store.markRunEvidenceMissing(run.id);
    const missing = await report(w, run.id);
    expect(missing.generatedAt).not.toBe(retracted.generatedAt);
    expect(missing.warnings.map((x) => x.code)).toContain('evidence_missing');

    await sleep(5);
    w.app.studio.bus.publish({
      type: 'skill.changed',
      payload: { name: 'form-validation', revision: 2 },
    } as never);
    expect((await report(w, run.id)).generatedAt).not.toBe(missing.generatedAt);
  });
});

describe('8. counts and verdict come from every record, not the capped lists', () => {
  it('a pass whose evidence lies beyond the listing cap is still a sound pass', async () => {
    const w = await world();
    const c = w.caller();
    const run = await start(w, c);
    await uiCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    // Older filler records push the case's own evidence beyond the listed ones.
    const sqlite = w.app.studio.database.sqlite;
    const insert = sqlite.prepare(
      `INSERT INTO evidence (id, run_id, case_id, step_id, agent_id, type, title, media_type,
         size_bytes, sha256, relative_path, missing, sensitive, metadata_json, created_at)
       VALUES (?, ?, NULL, NULL, NULL, 'log', 'dolgu', 'text/plain', 1, ?, 'yok.txt', 0, 0, '{}',
         '2000-01-01T00:00:00.000Z')`,
    );
    sqlite.transaction(() => {
      for (let n = 0; n <= REPORT_MAX_ITEMS; n += 1)
        insert.run(randomUUID(), run.id, '0'.repeat(64));
    })();
    const built = await report(w, run.id);
    expect(built.truncated.evidence).toBe(true);
    expect(built.verdict.overall).toBe('passed');
    expect(built.cases[0]!.checks).toMatchObject({ evidenceLinked: true });
    const total = (
      sqlite.prepare('SELECT count(*) AS n FROM evidence WHERE run_id = ?').get(run.id) as {
        n: number;
      }
    ).n;
    expect(total).toBeGreaterThan(REPORT_MAX_ITEMS + 1);
    expect(built.metrics.find((m) => m.id === 'evidence_available')!.denominator).toBe(total);
  });
});

describe('9. the date filter compares instants, not text', () => {
  it('a bound without milliseconds or with an offset selects by time', async () => {
    const w = await world();
    const c = w.caller();
    const run = await start(w, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    await ended(w, run.id);
    const at = run.startedAt ?? run.createdAt;
    const second = `${at.slice(0, 19)}Z`; // up to 999 ms BEFORE the run
    const list = async (query: string) =>
      TestRunListResponse.parse((await get(w, `/api/test-runs?${query}`)).json()).items.map(
        (r) => r.id,
      );
    expect(await list(`from=${encodeURIComponent(second)}`)).toContain(run.id);
    expect(await list(`to=${encodeURIComponent(second)}`)).not.toContain(run.id);
  });
});

describe('11. a failed snapshot capture is not a pre-FAZ 6 run', () => {
  it('says the capture failed and keeps the run’s agents and skills by name and version', async () => {
    const w = await world();
    const sqlite = w.app.studio.database.sqlite;
    sqlite.exec(`CREATE TRIGGER test_no_snapshot BEFORE INSERT ON run_snapshots
                 BEGIN SELECT RAISE(ABORT, 'disk dolu'); END;`);
    const c = w.caller();
    const run = await start(w, c);
    sqlite.exec('DROP TRIGGER test_no_snapshot');
    await uiCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    const snap = await snapshot(w, run.id);
    expect(snap).toMatchObject({
      status: 'absent',
      absentReason: 'capture_failed',
      note: SNAPSHOT_CAPTURE_FAILED_NOTE,
    });
    expect(snap.note).not.toBe(SNAPSHOT_ABSENT_NOTE);
    const rows = sqlite
      .prepare('SELECT kind, name, version, recorded FROM run_definitions WHERE run_id = ?')
      .all(run.id) as { kind: string; name: string; version: string; recorded: number }[];
    expect(rows).toEqual(
      expect.arrayContaining([
        { kind: 'agent', name: 'ui-test-expert', version: '2.1.0', recorded: 0 },
        { kind: 'skill', name: 'form-validation', version: '1.0.0', recorded: 0 },
      ]),
    );
    const built = await report(w, run.id);
    expect(built.warnings.find((x) => x.code === 'snapshot_absent')!.message).toBe(
      SNAPSHOT_CAPTURE_FAILED_NOTE,
    );
  });
});
