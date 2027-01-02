/**
 * K-390: the devices a run drove are recorded on the run (one per platform) and shown with the
 * app's version in the top box of the report, in its JSON and in the exported file. A wide
 * screenshot in the exported file leaves room for the edge of the next one.
 */
import { describe, expect, it } from 'vitest';
import { RUN_DEVICE_NAME_MAX, RUN_DEVICE_OS_MAX, RunReport, TestRun } from '@studio/contracts';
import type { RunDevice } from '@studio/contracts';
import { failureSummaryText } from '../src/reports/failure-summary.ts';
import { imageSize } from '../src/reports/image-size.ts';
import { CASE } from './execution-fakes.ts';
import { get, start, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

const PIXEL: RunDevice = { platform: 'android', name: 'Pixel 8', osVersion: '15', kind: 'phone' };
const IPHONE: RunDevice = {
  platform: 'ios',
  name: 'iPhone 16 Pro',
  osVersion: null,
  kind: 'simulator',
};

const skillWorld = () => world({ config: { guards: 'off' } });
const jsonOf = async (w: World, runId: string) =>
  RunReport.parse((await get(w, `/api/test-runs/${runId}/report.json`)).json());
const htmlOf = async (w: World, runId: string) =>
  (await get(w, `/api/test-runs/${runId}/report.html`)).body;
/** The visible text of the top box. */
const heroOf = (html: string) =>
  html
    .slice(html.indexOf('class="kart hero"'), html.indexOf('<h2>'))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** One closed test; `during` runs while the run is live. */
async function runOf(
  w: World,
  during: (runId: string) => Promise<void> | void,
  appVersion?: string,
): Promise<string> {
  const caller = w.caller();
  const run = await start(w, caller);
  await w.tools.beginCase(run.id, { ...CASE, title: 'Sepet' }, caller);
  await during(run.id);
  await w.tools.endCase(
    run.id,
    {
      outcome: 'passed',
      reason: 'ölçüldü',
      ...(appVersion === undefined ? {} : { report: { platform: 'android', appVersion } }),
    },
    caller,
  );
  await w.tools.finish(run.id, { summary: '', verdict: 'passed' }, caller);
  return run.id;
}

/** The first bytes of a PNG of this size: enough for a reader of its header. */
function pngOf(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe('K-390: the devices of a run', () => {
  it('one per platform, cut to the contract; the later device of a platform replaces the earlier', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, (id) => {
      w.tools.noteRunDevice!(id, IPHONE);
      w.tools.noteRunDevice!(id, { ...PIXEL, name: 'Pixel 6', osVersion: '13', kind: 'emulator' });
      w.tools.noteRunDevice!(id, {
        ...PIXEL,
        name: `  ${'P'.repeat(200)}`,
        osVersion: '1'.repeat(80),
      });
      // Nothing to show: the record stays as it was.
      w.tools.noteRunDevice!(id, { ...PIXEL, name: '   ' });
    });
    const devices = TestRun.parse(w.execution.runs.get(runId)).devices!;
    expect(devices).toEqual([
      IPHONE,
      {
        platform: 'android',
        name: 'P'.repeat(RUN_DEVICE_NAME_MAX),
        osVersion: '1'.repeat(RUN_DEVICE_OS_MAX),
        kind: 'phone',
      },
    ]);
    expect((await jsonOf(w, runId)).run.devices).toEqual(devices);
  });

  it('is in the report’s JSON and in the top box of the file, with the app’s version', async () => {
    const w = await skillWorld();
    const runId = await runOf(
      w,
      (id) => {
        w.tools.noteRunDevice!(id, PIXEL);
        w.tools.noteRunDevice!(id, IPHONE);
      },
      '4.2.1 (902)',
    );
    const report = await jsonOf(w, runId);
    expect(report.run.devices).toEqual([IPHONE, PIXEL]);
    expect(report.run.appVersions).toEqual([
      { platform: 'android', version: '4.2.1 (902)', source: 'agent' },
    ]);
    const html = await htmlOf(w, runId);
    expect(html).toContain('<div><dt>iOS</dt><dd>iPhone 16 Pro (simülatör)</dd></div>');
    expect(html).toContain('<div><dt>Android</dt><dd>4.2.1 (902) · Pixel 8, Android 15</dd></div>');
    expect(heroOf(html)).toContain(
      'iOS iPhone 16 Pro (simülatör) Android 4.2.1 (902) · Pixel 8, Android 15',
    );
  });

  it('is in the failure summary, one line per platform: the developer sees where it ran', async () => {
    const w = await skillWorld();
    const runId = await runOf(
      w,
      (id) => {
        w.tools.noteRunDevice!(id, PIXEL);
        w.tools.noteRunDevice!(id, IPHONE);
      },
      '4.2.1 (902)',
    );
    const text = failureSummaryText(await jsonOf(w, runId), null);
    expect(text).toContain(
      '\niOS: iPhone 16 Pro (simülatör)\nAndroid: 4.2.1 (902) · Pixel 8, Android 15\n',
    );
    expect(text).not.toContain('Uygulama sürümü');
  });

  it('a device without a version of the app: the device alone', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, (id) => w.tools.noteRunDevice!(id, PIXEL));
    expect(await htmlOf(w, runId)).toContain(
      '<div><dt>Android</dt><dd>Pixel 8, Android 15</dd></div>',
    );
  });

  it('a run without a device is as before; a run that ended takes none', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, () => undefined, '4.2.1 (902)');
    w.tools.noteRunDevice!(runId, PIXEL);
    w.tools.noteRunDevice!('yok', PIXEL);
    expect(TestRun.parse(w.execution.runs.get(runId))).not.toHaveProperty('devices');
    const report = await jsonOf(w, runId);
    expect(report.run).not.toHaveProperty('devices');
    const html = await htmlOf(w, runId);
    expect(html).toContain('<div><dt>Android</dt><dd>4.2.1 (902)</dd></div>');
    expect(heroOf(html)).not.toContain('Pixel');
    expect(
      w.app.studio.database.sqlite.prepare('SELECT devices_json FROM test_runs').all(),
    ).toEqual([{ devices_json: null }]);
  });
});

describe('K-390: a wide screenshot shows the edge of the next one', () => {
  it('reads the size from the file’s own header', () => {
    expect(imageSize(pngOf(1280, 800))).toEqual({ width: 1280, height: 800 });
    expect(imageSize(Buffer.from('89504e470d0a1a0a', 'hex'))).toBeNull();
    // JPEG: SOI, an APP0 segment, then the frame header (height before width).
    const jpeg = Buffer.from('ffd8ffe000044a46ffc0001108034004b0030000000000', 'hex');
    expect(imageSize(jpeg)).toEqual({ width: 1200, height: 832 });
    expect(imageSize(Buffer.from('ffd8ffd9', 'hex'))).toBeNull();
    expect(imageSize(Buffer.from('merhaba'))).toBeNull();
  });

  it('marks the wide ones; a tall one, and one whose size is unknown, stay as they are', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    await w.tools.beginCase(run.id, { ...CASE, title: 'Görüntülü' }, caller);
    const now = new Date().toISOString();
    await w.tools.recordAgentStep!(
      run.id,
      {
        tool: 'playwright:browser_take_screenshot',
        title: 'ekran',
        kind: 'browser',
        status: 'succeeded',
        startedAt: now,
        finishedAt: now,
        images: [pngOf(1280, 800), pngOf(390, 844), pngOf(0, 0)].map((data) => ({
          mediaType: 'image/png' as const,
          data,
        })),
      },
      null,
    );
    await w.tools.endCase(run.id, { outcome: 'passed', reason: 'ölçüldü' }, caller);
    await w.tools.finish(run.id, { summary: '', verdict: 'passed' }, caller);
    const html = await htmlOf(w, run.id);
    expect(html).toContain('.film:not(.dar) figure.yatay{flex-basis:min(88%,420px)}');
    expect([...html.matchAll(/<figure( class="[^"]*")?>/g)].map((m) => m[1] ?? '')).toEqual([
      ' class="yatay"',
      '',
      '',
    ]);
  });
});
