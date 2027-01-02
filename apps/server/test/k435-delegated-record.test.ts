/**
 * K-435: the agent that gave a job sees what Studio recorded beside the expert's sentence, so its
 * summary cannot contradict the run (in a real run the summary said a test had not been tried on
 * a tap, while the record said it had). Synthetic texts only.
 */
import { describe, expect, it } from 'vitest';
import type { TestCase, TestRun } from '@studio/contracts';
import { delegatedRecord } from '../src/agents/run-tools.ts';
import { CASE, rig } from './execution-fakes.ts';

const counts = {
  total: 2,
  passed: 1,
  failed: 0,
  blocked: 0,
  skipped: 0,
  inconclusive: 1,
  error: 0,
  cancelled: 0,
  open: 0,
};
const run = { id: 'run-1', title: 'Örnek koşu', counts } as TestRun;
const testCase = (title: string, more: Partial<TestCase>) =>
  ({ id: title, title, result: 'passed', resultReason: null, ...more }) as TestCase;

describe('K-435: the run record handed to the manager', () => {
  it('a passed test is its title; another one says what was seen, why and what to ask', () => {
    const text = delegatedRecord([
      {
        run,
        cases: [
          testCase('Masaüstünde cümle görünür', { resultReason: 'uzun gerekçe' }),
          testCase('Mobilde cümle görünür', {
            result: 'inconclusive',
            actual: 'Adıma dokununca da açılmıyor.',
            resultReason: 'Ölçüm: gizli.',
            productQuestion: 'Mobilde görünmeli mi?',
          }),
        ],
      },
    ]);
    expect(text).toContain('kayıt geçerlidir');
    expect(text).toContain('Koşu "Örnek koşu" [run-1]: toplam 2 · geçti 1');
    expect(text).toContain('- "Masaüstünde cümle görünür" → passed (geçti)');
    expect(text).not.toContain('uzun gerekçe');
    expect(text).toContain('- "Mobilde cümle görünür" → inconclusive (sonuçsuz)');
    expect(text).toContain('  Görülen: Adıma dokununca da açılmıyor.');
    expect(text).toContain('  Neden: Ölçüm: gizli.');
    expect(text).toContain('  Ürüne sorulacak: Mobilde görünmeli mi?');
  });

  it('nothing recorded: nothing added; a long run is cut and says so', () => {
    expect(delegatedRecord([])).toBe('');
    const cases = Array.from({ length: 34 }, (_, i) => testCase(`Test ${i}`, {}));
    expect(delegatedRecord([{ run, cases }])).toContain('- … 4 test daha (raporda)');
  });

  it('the engine gives the tests recorded since the job was given, also after the run closed', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const caller = r.caller({ agentRunId: 'root-1' });
    const runId = await r.startRun({ agentRunId: 'root-1' });
    await r.tools.beginCase(runId, { ...CASE, title: 'Önceki' }, caller);
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'atlandı' }, caller);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const since = new Date().toISOString();
    await r.tools.beginCase(runId, { ...CASE, title: 'Yeni' }, caller);
    await r.tools.endCase(
      runId,
      { outcome: 'inconclusive', reason: 'belirsiz', report: { actual: 'gizli' } },
      caller,
    );
    // A test still open is not a result yet.
    await r.tools.beginCase(runId, { ...CASE, title: 'Açık' }, caller);
    const open = r.tools.recordSince!('root-1', since);
    expect(open.map(({ cases }) => cases.map((c) => c.title))).toEqual([['Yeni']]);
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'atlandı' }, caller);
    await r.tools.finish(runId, { summary: 'bitti' }, caller);
    const closed = r.tools.recordSince!('root-1', since);
    expect(closed[0]!.cases.map((c) => c.title)).toEqual(['Yeni', 'Açık']);
    expect(closed[0]!.cases[0]!.actual).toBe('gizli');
    expect(r.tools.recordSince!('başka', since)).toEqual([]);
  });
});
