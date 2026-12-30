/**
 * K-391: a bridged run that cannot go on (the person's computer did not come back, the test app
 * was not installed) ends its test run as blocked, with the sentence for the person; the version
 * of the test app Studio installed is on the run with its device.
 */
import { describe, expect, it } from 'vitest';
import { RunReport } from '@studio/contracts';
import { CASE } from './execution-fakes.ts';
import { get, start, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

const LOST =
  "Ayse MacBook ile bağlantı koptu. Bilgisayarın açık ve VPN'in bağlıyken testi yeniden iste.";
const skillWorld = () => world({ config: { guards: 'off' } });
const jsonOf = async (w: World, runId: string) =>
  RunReport.parse((await get(w, `/api/test-runs/${runId}/report.json`)).json());

describe('K-391: a run that cannot go on', () => {
  it('closes as blocked with the sentence; a test still open is not finished', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    await w.tools.beginCase(run.id, { ...CASE, title: 'Sepet' }, caller);
    await w.tools.endCase(run.id, { outcome: 'passed', reason: 'ölçüldü' }, caller);
    await w.tools.beginCase(run.id, { ...CASE, title: 'Ödeme' }, caller);
    await w.tools.blockRun!(run.id, LOST);
    const stored = w.execution.runs.get(run.id);
    expect(stored.state).toBe('completed');
    expect(stored.result).toBe('blocked');
    expect(stored.agentVerdict).toMatchObject({ verdict: 'blocked', notes: LOST });
    expect(stored.summary).toBe(LOST);
    const report = await jsonOf(w, run.id);
    expect(report.cases.map((item) => [item.title, item.result])).toEqual([
      ['Sepet', 'passed'],
      ['Ödeme', expect.not.stringMatching(/^passed$/)],
    ]);
    // Nothing more: the run is over.
    await w.tools.blockRun!(run.id, 'ikinci kez');
    expect(w.execution.runs.get(run.id).summary).toBe(LOST);
  });

  it('is kept when the agent run ends right after (the close that follows does not overwrite it)', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    // Not awaited, as the runtime does at the end of an agent run.
    const blocking = w.tools.blockRun!(run.id, LOST);
    await w.tools.agentRunEnded(caller.agentRunId!, 'completed', null);
    await blocking;
    const stored = w.execution.runs.get(run.id);
    expect(stored.result).toBe('blocked');
    expect(stored.agentVerdict).toMatchObject({ verdict: 'blocked', notes: LOST });
  });

  it('does nothing to a run that is not live', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    await w.tools.finish(run.id, { summary: 'bitti', verdict: 'passed' }, caller);
    await w.tools.blockRun!(run.id, LOST);
    expect(w.execution.runs.get(run.id).agentVerdict).toMatchObject({ verdict: 'passed' });
  });
});

describe('K-391: the version of the installed test app', () => {
  it('is on the run with the device it was put on, and wins over the agent’s word', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    w.tools.noteRunDevice!(run.id, {
      platform: 'android',
      name: 'Pixel 8',
      osVersion: '15',
      kind: 'emulator',
      appVersion: '4.2.1 (902)',
    });
    await w.tools.beginCase(run.id, { ...CASE, title: 'Sepet' }, caller);
    await w.tools.endCase(
      run.id,
      {
        outcome: 'passed',
        reason: 'ölçüldü',
        report: { platform: 'android', appVersion: '9.9.9' },
      },
      caller,
    );
    await w.tools.finish(run.id, { summary: '', verdict: 'passed' }, caller);
    const report = await jsonOf(w, run.id);
    expect(report.run.appVersions).toEqual([
      { platform: 'android', version: '4.2.1 (902)', source: 'device' },
    ]);
    expect(report.run.devices).toEqual([
      { platform: 'android', name: 'Pixel 8', osVersion: '15', kind: 'emulator' },
    ]);
  });
});

describe('K-390 (item 12): the event that ends a partial pass', () => {
  it('carries the name of the run, so the activity feed says "kısmen geçti"', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    await w.tools.beginCase(run.id, { ...CASE, title: 'Sepet' }, caller);
    await w.tools.endCase(run.id, { outcome: 'passed', reason: 'ölçüldü' }, caller);
    await w.tools.beginCase(run.id, { ...CASE, title: 'Ödeme' }, caller);
    await w.tools.endCase(run.id, { outcome: 'blocked', reason: 'cihaz yok' }, caller);
    await w.tools.finish(run.id, { summary: '', verdict: 'partial' }, caller);
    const last = w.events
      .filter((event) => event.type === 'run.state' && event.payload.runId === run.id)
      .at(-1);
    expect(last?.payload).toMatchObject({ state: 'completed', partialPass: true });

    // A run that simply passed carries no such field.
    const other = await start(w, w.caller());
    await w.tools.finish(other.id, { summary: '', verdict: 'passed' }, w.caller());
    const plain = w.events
      .filter((event) => event.type === 'run.state' && event.payload.runId === other.id)
      .at(-1);
    expect(plain?.payload).not.toHaveProperty('partialPass');
  });
});
