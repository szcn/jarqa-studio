/**
 * K-434: in skill mode the mobile browser (`playwright-mobil`) measures as well as the desktop
 * one. Until then its measurements were not counted, and a check about the mobile page was held
 * against the desktop measurement of the same test. Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import { browserNamedIn, measureToolOf, pickMeasurement } from '../src/execution/measured.ts';
import { CASE, rig } from './execution-fakes.ts';

const result = (value: string) => ['### Result', value, '### Page', '- Page URL: x'].join('\n');
const DESKTOP = 'playwright:browser_evaluate';
const MOBILE = 'playwright-mobil:browser_evaluate';

const step = (tool: string, value: string) => ({
  tool,
  kind: 'browser' as const,
  title: `${tool}: ölçüm`,
  status: 'succeeded' as const,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: result(value),
});

async function openTest() {
  const r = await rig({ config: { guards: 'off' } });
  const runId = await r.startRun();
  await r.tools.beginCase(runId, CASE, r.caller());
  const measure = (tool: string, value: string) =>
    r.tools.recordAgentStep!(runId, step(tool, value), 'ui-test-expert');
  const check = (
    description: string,
    more: { browser?: 'desktop' | 'mobile'; source?: 'evaluate' | 'network' } = {},
    equals: string | number | boolean = true,
  ) => r.tools.checkMeasured!(runId, { description, expect: { equals }, ...more }, r.caller());
  return { r, runId, measure, check };
}

describe('K-434: which measurement a check is about (pure)', () => {
  it('knows the measuring tools of both browsers and of a device', () => {
    expect(measureToolOf(DESKTOP)).toEqual({ source: 'evaluate', browser: 'desktop' });
    expect(measureToolOf(MOBILE)).toEqual({ source: 'evaluate', browser: 'mobile' });
    expect(measureToolOf('playwright-mobil:browser_network_requests')).toEqual({
      source: 'network',
      browser: 'mobile',
    });
    expect(measureToolOf('mobile:mobile_list_elements_on_screen')).toEqual({
      source: 'screen',
      browser: null,
    });
    for (const other of ['playwright-mobil:browser_click', 'constructor', 'toString', 'Bash'])
      expect(measureToolOf(other)).toBeNull();
  });

  it('reads the one browser a description names', () => {
    expect(browserNamedIn('Mobil webde eski cümle yok')).toBe('mobile');
    expect(browserNamedIn('MOBİL görünümde kart açılır')).toBe('mobile');
    expect(browserNamedIn('Masaüstünde yeni cümle görünür')).toBe('desktop');
    expect(browserNamedIn('Masaüstü ve mobil webde eski cümle yok')).toBeNull();
    expect(browserNamedIn('Yeni cümle görünür')).toBeNull();
  });

  it('the newest one it may mean; both browsers and no word about which: undecided', () => {
    const desktop = { source: 'evaluate', browser: 'desktop', id: 1 } as const;
    const mobile = { source: 'evaluate', browser: 'mobile', id: 2 } as const;
    const network = { source: 'network', browser: 'mobile', id: 3 } as const;
    const screen = { source: 'screen', browser: null, id: 4 } as const;
    const pick = (list: Parameters<typeof pickMeasurement>[0], ask = {}, description = 'Kart') =>
      pickMeasurement(list, { description, ...ask });
    expect(pick([])).toBeNull();
    expect(pick([desktop])).toBe(desktop);
    expect(pick([mobile])).toBe(mobile);
    expect(pick([desktop, mobile])).toBe('both');
    expect(pick([desktop, mobile], { browser: 'desktop' })).toBe(desktop);
    expect(pick([mobile, desktop], {}, 'Mobil webde kart açılır')).toBe(mobile);
    expect(pick([desktop, mobile], {}, 'Masaüstünde kart açılır')).toBe(desktop);
    // One browser only: the word does not send it anywhere else (a narrowed desktop window).
    expect(pick([desktop], {}, 'Mobil genişlikte kart açılır')).toBe(desktop);
    // The source narrows first: only the mobile browser listed its requests.
    expect(pick([desktop, network], { source: 'network' })).toBe(network);
    // A device's screen belongs to no browser.
    expect(pick([desktop, mobile, screen])).toBe(screen);
    // K-469: and a check that gives a browser is never about it.
    expect(pick([screen], { browser: 'mobile' })).toBeNull();
    expect(pick([desktop], { browser: 'mobile' })).toBeNull();
  });
});

describe('K-434: the engine counts the mobile browser', () => {
  it('a test measured only in the mobile browser is passed by the engine', async () => {
    const { r, runId, measure, check } = await openTest();
    const recorded = await measure(MOBILE, 'true');
    const { assertion, measured } = await check('Mobil webde kart görünür');
    expect(measured).toMatchObject({ tool: 'evaluate', browser: 'mobile' });
    expect(assertion).toMatchObject({ status: 'passed', stepId: recorded!.id });
    const ended = await r.tools.endCase(runId, {}, r.caller());
    expect(ended.testCase).toMatchObject({ result: 'passed', verdictSource: 'engine' });
  });

  it('a claim about the mobile page is never held against the desktop measurement', async () => {
    const { measure, check } = await openTest();
    const mobile = await measure(MOBILE, 'false');
    const desktop = await measure(DESKTOP, 'true');
    // The desktop measurement is the newer one and says true: before K-434 this "passed".
    const about = await check('Mobil webde eski cümle yok');
    expect(about.assertion).toMatchObject({ status: 'failed', stepId: mobile!.id });
    const wide = await check('Masaüstünde eski cümle yok');
    expect(wide.assertion).toMatchObject({ status: 'passed', stepId: desktop!.id });
    expect(wide.measured.browser).toBe('desktop');
  });

  it('two browsers and no word about which: refused, nothing recorded; `browser` settles it', async () => {
    const { r, measure, check } = await openTest();
    await measure(DESKTOP, 'true');
    await measure(MOBILE, 'false');
    await expect(check('Kart görünür')).rejects.toMatchObject({
      code: 'invalid_state',
      message: expect.stringContaining('`check.browser`') as string,
    });
    const named = await check('Kart görünür', { browser: 'mobile' });
    expect(named.assertion.status).toBe('failed');
    expect(r.execution.store.listCaseAssertions(named.assertion.caseId!)).toHaveLength(1);
  });

  it('waits for the named browser when only the other one has measured so far', async () => {
    const { measure, check } = await openTest();
    await measure(DESKTOP, 'true');
    const checking = check('Mobil webde kart görünür');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const mobile = await measure(MOBILE, 'false');
    expect((await checking).assertion).toMatchObject({ status: 'failed', stepId: mobile!.id });
  });

  it('a browser that has not measured is named in the refusal', async () => {
    const { measure, check } = await openTest();
    await measure(DESKTOP, 'true');
    await expect(check('Kart görünür', { browser: 'mobile' })).rejects.toMatchObject({
      code: 'invalid_state',
      message: expect.stringContaining('`playwright-mobil`') as string,
    });
  }, 15_000);
});
