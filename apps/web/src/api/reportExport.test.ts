import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiError, fakeFetch } from '../test/fetch';
import { reportEvidence } from '../reports/evidence/testing';
import {
  createReportExportApi,
  evidenceByExportMode,
  isScriptlessPolicy,
  reportExportUrl,
} from './reportExport';

afterEach(() => vi.unstubAllGlobals());

const REPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

describe('reportExportUrl', () => {
  it('addresses the two exports of a run, escaped', () => {
    expect(reportExportUrl('run-1', 'json')).toBe('/api/test-runs/run-1/report.json');
    expect(reportExportUrl('a/b', 'html', { download: true })).toBe(
      '/api/test-runs/a%2Fb/report.html?download=1',
    );
  });
});

describe('isScriptlessPolicy', () => {
  it('needs both "no script" and a sandbox without script or same-origin', () => {
    expect(isScriptlessPolicy(REPORT_CSP)).toBe(true);
    expect(isScriptlessPolicy("script-src 'none'; sandbox allow-popups")).toBe(true);
    expect(isScriptlessPolicy(null)).toBe(false);
    expect(isScriptlessPolicy("default-src 'none'")).toBe(false);
    expect(isScriptlessPolicy("default-src 'self'; sandbox")).toBe(false);
    expect(isScriptlessPolicy("default-src 'none'; script-src 'unsafe-inline'; sandbox")).toBe(
      false,
    );
    expect(isScriptlessPolicy("default-src 'none'; sandbox allow-scripts")).toBe(false);
    expect(isScriptlessPolicy("default-src 'none'; sandbox allow-same-origin")).toBe(false);
  });
});

describe('reportExportApi.info', () => {
  it('reads the size and policy from a HEAD answer without reading the file', async () => {
    const fetch = fakeFetch(
      () =>
        new Response(null, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-length': '1234',
            'content-security-policy': REPORT_CSP,
          },
        }),
    );
    const api = createReportExportApi({ fetch });
    expect(await api.info('run-1', 'html')).toEqual({
      format: 'html',
      sizeBytes: 1234,
      mediaType: 'text/html',
      scriptless: true,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]?.method).toBe('HEAD');
  });

  it('measures the file with GET when HEAD declares no length', async () => {
    const fetch = fakeFetch((_url, init) =>
      init?.method === 'HEAD'
        ? new Response(null, { headers: { 'content-type': 'application/json' } })
        : new Response('{"a":"ğ"}', { headers: { 'content-type': 'application/json' } }),
    );
    const info = await createReportExportApi({ fetch }).info('run-1', 'json');
    expect(info.sizeBytes).toBe(10);
    expect(info.scriptless).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws the 404 of a run that does not exist', async () => {
    const fetch = fakeFetch(() => apiError(404, 'not_found'));
    await expect(createReportExportApi({ fetch }).info('nope', 'json')).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('evidenceByExportMode', () => {
  it('lists every record under the mode it carries and decides nothing itself', () => {
    const groups = evidenceByExportMode([
      // Sensitive AND missing: the server chose `omitted_missing`; that is what is shown.
      reportEvidence('a', 'log', { sensitive: true, missing: true, export: 'omitted_missing' }),
      reportEvidence('b', 'screenshot', { export: 'omitted_large' }),
      reportEvidence('c', 'screenshot'),
    ]);
    expect(groups.omitted_missing.map((item) => item.id)).toEqual(['a']);
    expect(groups.omitted_sensitive).toEqual([]);
    expect(groups.omitted_large.map((item) => item.id)).toEqual(['b']);
    expect(groups.embedded.map((item) => item.id)).toEqual(['c']);
  });
});
