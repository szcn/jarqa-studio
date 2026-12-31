/**
 * K-399: a run that ended because Studio's server could not reach the test site says so once at
 * the top of its report, with the address. The source is the engine's own recorded reason, never
 * a text of the agent. Any other recorded technical reason stands beside the verdict instead of
 * the general sentence.
 */
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { RunReport } from '@studio/contracts';
import {
  readUnreachable,
  unreachableCause,
  unreachableReason,
} from '../src/execution/environment-reason.ts';
import { httpProbe, PROBE_TIMEOUT_MS } from '../src/execution/environments.ts';
import { environmentIssueOf } from '../src/reports/environment-issue.ts';
import type { EnvironmentIssueCase } from '../src/reports/environment-issue.ts';
import { decideVerdict } from '../src/reports/outcome.ts';
import { BASE_URL } from './execution-fakes.ts';
import { get, start, world } from './faz6-helpers.ts';

const ADDRESS = 'https://test.example.test';
const item = (
  id: string,
  result: EnvironmentIssueCase['result'],
  resultReason: string | null = null,
): EnvironmentIssueCase => ({ id, result, resultReason }) as EnvironmentIssueCase;
const LINE = (address: string, tail: string, cause = '') =>
  `Studio sunucusu test sitesine ulaşamadı: ${address}${cause}. Ortam sorunu (ağ izni, VPN ya da adres); ${tail}.`;

describe('K-399: the reason and its reading are one constant', () => {
  it('reads back what the engine writes, with and without a cause; nothing else', () => {
    expect(unreachableReason(ADDRESS)).toBe(`Ortam yanıt vermiyor: ${ADDRESS}`);
    expect(readUnreachable(unreachableReason(ADDRESS))).toEqual({ address: ADDRESS, cause: null });
    const why = unreachableReason(ADDRESS, 'adres bulunamadı (DNS)');
    expect(why).toBe(`Ortam yanıt vermiyor: ${ADDRESS} · adres bulunamadı (DNS)`);
    expect(readUnreachable(why)).toEqual({ address: ADDRESS, cause: 'adres bulunamadı (DNS)' });
    for (const other of [null, undefined, '', 'Sağlayıcı yanıt vermedi.', 'Ortam yanıt vermiyor: '])
      expect(readUnreachable(other)).toBeNull();
  });

  it('the cause is classified from the error code, never the raw text', () => {
    const fetchFailed = (code: string) =>
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error(`gizli ayrıntı ${code}`), { code }),
      });
    const cause = (err: unknown) => unreachableCause(err, 15_000);
    expect(cause(fetchFailed('ENOTFOUND'))).toBe('adres bulunamadı (DNS)');
    expect(cause(fetchFailed('EAI_AGAIN'))).toBe('adres bulunamadı (DNS)');
    expect(cause(fetchFailed('ECONNREFUSED'))).toBe('bağlantı reddedildi');
    // No connection at all is not "late": Node gives up on its own, earlier limit.
    for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'])
      expect(cause(fetchFailed(code))).toBe('bağlantı kurulamadı');
    const both = Object.assign(new DOMException('timed out', 'TimeoutError'), {
      cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    expect(cause(both)).toBe('bağlantı kurulamadı');
    expect(cause(new DOMException('The operation timed out', 'TimeoutError'))).toBe(
      '15 saniyede yanıt gelmedi',
    );
    for (const code of [
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'CERT_HAS_EXPIRED',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ])
      expect(cause(fetchFailed(code))).toBe('sertifika doğrulanamadı');
    for (const other of [fetchFailed('ECONNRESET'), new Error('başka'), null, 'metin'])
      expect(cause(other)).toBeNull();
    // A self-referring cause does not loop.
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(cause(loop)).toBeNull();
  });

  it('the real probe says why: a closed port is "refused"; a stopped run says nothing', async () => {
    expect(PROBE_TIMEOUT_MS).toBe(15_000);
    const signal = new AbortController().signal;
    // A port that was just free: nothing listens there.
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const closed = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await new Promise((done) => server.close(done));
    await expect(httpProbe(closed, signal)).resolves.toEqual({
      reachable: false,
      cause: 'bağlantı reddedildi',
    });
    const stopped = new AbortController();
    stopped.abort();
    await expect(httpProbe(closed, stopped.signal)).resolves.toEqual({
      reachable: false,
      cause: null,
    });
  });
});

describe('K-399: the rule (pure)', () => {
  const failed = { state: 'failed', reason: unreachableReason(ADDRESS) };

  it('no test at all: the line, no case', () => {
    expect(environmentIssueOf([], failed)).toEqual({
      code: 'environment_unreachable',
      caseIds: [],
      text: LINE(ADDRESS, 'hiçbir senaryo koşulmadı'),
    });
  });

  it('a known cause stands after the address', () => {
    const run = {
      state: 'failed',
      reason: unreachableReason(ADDRESS, '15 saniyede yanıt gelmedi'),
    };
    expect(environmentIssueOf([], run)!.text).toBe(
      LINE(ADDRESS, 'hiçbir senaryo koşulmadı', ', 15 saniyede yanıt gelmedi'),
    );
  });

  it('every test blocked by the engine: none ran', () => {
    const cases = [item('a', 'blocked', failed.reason), item('b', 'blocked', failed.reason)];
    expect(environmentIssueOf(cases, failed)).toMatchObject({
      caseIds: ['a', 'b'],
      text: LINE(ADDRESS, 'hiçbir senaryo koşulmadı'),
    });
  });

  it('some tests ran before: the real number, never "none"', () => {
    const cases = [item('a', 'passed'), item('b', 'failed'), item('c', 'blocked', failed.reason)];
    const issue = environmentIssueOf(cases, failed)!;
    expect(issue.caseIds).toEqual(['c']);
    expect(issue.text).toBe(LINE(ADDRESS, '3 senaryodan 1 tanesi koşulmadı'));
    expect(issue.text).not.toContain('hiçbir');
  });

  it('the source is the run’s record: an agent’s sentence does not make it, another end does not either', () => {
    const said = [item('a', 'blocked', failed.reason), item('b', 'blocked', failed.reason)];
    expect(environmentIssueOf(said, { state: 'completed', reason: null })).toBeNull();
    expect(
      environmentIssueOf(said, { state: 'failed', reason: 'Sağlayıcı yanıt vermedi.' }),
    ).toBeNull();
    expect(environmentIssueOf(said, { state: 'completed', reason: failed.reason })).toBeNull();
    expect(environmentIssueOf(said)).toBeNull();
  });

  it('comes before the browser line; the browser line still needs two tests', () => {
    const browser = 'Tarayıcı başlatılamadı (Chromium: "No usable sandbox").';
    const cases = [item('a', 'blocked', browser), item('b', 'blocked', browser)];
    expect(environmentIssueOf(cases, failed)!.code).toBe('environment_unreachable');
    expect(environmentIssueOf(cases, { state: 'completed', reason: null })!.code).toBe(
      'browser_unavailable',
    );
    expect(environmentIssueOf([cases[0]!], { state: 'completed', reason: null })).toBeNull();
  });
});

describe('K-399: the sentence beside the verdict', () => {
  const counts = {
    total: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    inconclusive: 0,
    error: 0,
    cancelled: 0,
    open: 0,
  } as Parameters<typeof decideVerdict>[0]['counts'];
  const unsound = { missingRequiredCheck: 0, insufficientEvidence: 0 };
  const reason = (state: 'failed' | 'cancelled', stateReason?: string | null) =>
    decideVerdict({ state, counts, unsound, stateReason }).reasons.map((r) => r.message);

  it('a recorded reason replaces the general sentence; none keeps it', () => {
    expect(reason('failed', 'Sağlayıcı 3 kez yanıt vermedi')).toEqual([
      'Koşu teknik nedenle bitti: Sağlayıcı 3 kez yanıt vermedi.',
    ]);
    expect(reason('failed', 'Tavan aşıldı.')).toEqual(['Koşu teknik nedenle bitti: Tavan aşıldı.']);
    for (const none of [null, undefined, '  '])
      expect(reason('failed', none)).toEqual([
        'Koşu teknik nedenle bitti (sağlayıcı, tavan ya da altyapı); sonuçlar eksik olabilir.',
      ]);
    // A stopped run keeps its own sentence.
    expect(reason('cancelled', 'Kullanıcı durdurdu')).toEqual([
      'Koşu durduruldu; bitmemiş testler sonuç üretmedi.',
    ]);
  });
});

describe('K-399: a real run whose site does not answer', () => {
  it('report, JSON and the single file say it once, with the address', async () => {
    const w = await world({ config: { guards: 'off' } });
    w.reachable.value = false;
    await expect(start(w, w.caller(), { title: 'İlan akışı' })).rejects.toThrow(
      /Ortam yanıt vermiyor/,
    );
    const [run] = w.execution.runs.list({ limit: 5 });
    expect(run).toMatchObject({ state: 'failed', stateReason: unreachableReason(BASE_URL) });

    const line = LINE(BASE_URL, 'hiçbir senaryo koşulmadı');
    const report = RunReport.parse((await get(w, `/api/test-runs/${run!.id}/report`)).json());
    expect(report.environmentIssue).toEqual({
      code: 'environment_unreachable',
      caseIds: [],
      text: line,
    });
    expect(report.verdict.overall).toBe('technical_error');
    expect(report.verdict.reasons.map((r) => r.message)).toEqual([
      `Koşu teknik nedenle bitti: ${unreachableReason(BASE_URL)}.`,
    ]);
    const json = (await get(w, `/api/test-runs/${run!.id}/report.json`)).json() as RunReport;
    expect(json.environmentIssue?.text).toBe(line);

    const html = (await get(w, `/api/test-runs/${run!.id}/report.html`)).body;
    expect(html.split(line).length - 1).toBe(1);
    expect(html).toContain('<p class="ortam" data-environment-issue="environment_unreachable">');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('sağlayıcı, tavan ya da altyapı');
  });
});
