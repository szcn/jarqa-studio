import type { EvidenceExportMode, ReportEvidence } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ApiClientError, createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryClient } from './queries';
import { seg } from './request';
import { runKeys } from './runQueries';

/**
 * FAZ 6 export: `GET /api/test-runs/:id/report.json` and `…/report.html`.
 *
 * Both files are made by the SERVER (re-masked, HTML without script or external request). The
 * interface only links to them and reads their size from the answer's headers; it never builds,
 * rewrites or embeds an exported file.
 */

export type ReportExportFormat = 'json' | 'html';
export const REPORT_EXPORT_FORMATS = ['json', 'html'] as const satisfies ReportExportFormat[];

/** The report can embed screenshots (megabytes) and is derived on every read. */
export const REPORT_EXPORT_TIMEOUT_MS = 30_000;

/**
 * The address of an exported report, for `<a href>` (same origin). With `download` the server
 * answers with `Content-Disposition: attachment` and names the file. Never put the HTML address
 * in an `<iframe>`: the server forbids framing (`X-Frame-Options: DENY`).
 */
export function reportExportUrl(
  runId: string,
  format: ReportExportFormat,
  options: { download?: boolean } = {},
): string {
  return `/api/test-runs/${seg(runId)}/report.${format}${options.download === true ? '?download=1' : ''}`;
}

export interface ReportExportInfo {
  format: ReportExportFormat;
  /** Size of the file in bytes as the server would send it now; null when it could not be read. */
  sizeBytes: number | null;
  /** Media type of the answer, lower case, without parameters. */
  mediaType: string;
  /**
   * HTML only: the answer's own policy forbids script and every request but inline images
   * (`default-src 'none'` and `sandbox`). Only then may the file be opened in a tab from here.
   */
  scriptless: boolean;
}

const mediaTypeOf = (response: Response) =>
  (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();

/** Whether a `Content-Security-Policy` value forbids script and sandboxes the document. */
export function isScriptlessPolicy(policy: string | null): boolean {
  if (policy === null) return false;
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives.set(name.toLowerCase(), values);
  }
  const fallback = directives.get('default-src');
  const script = directives.get('script-src') ?? fallback;
  const sandbox = directives.get('sandbox');
  return (
    script !== undefined &&
    script.length === 1 &&
    script[0] === "'none'" &&
    sandbox !== undefined &&
    !sandbox.includes('allow-scripts') &&
    !sandbox.includes('allow-same-origin')
  );
}

function declaredSize(response: Response): number | null {
  // A compressed answer declares the size on the wire, not the size of the file.
  if (response.headers.get('content-encoding')) return null;
  const header = response.headers.get('content-length');
  if (header === null || !/^\d+$/.test(header)) return null;
  return Number(header);
}

export type ReportExportApi = ReturnType<typeof createReportExportApi>;

export function createReportExportApi(options: ApiClientOptions = {}) {
  const { requestRaw } = createApiClient(options);
  return {
    /**
     * Size and headers of an export. `HEAD` first; when the answer does not declare a length
     * (or the server has no `HEAD` for the route) the file is read once and measured. A run
     * that does not exist is 404 and thrown.
     */
    async info(
      runId: string,
      format: ReportExportFormat,
      read: ReadOptions = {},
    ): Promise<ReportExportInfo> {
      const url = reportExportUrl(runId, format);
      const init = {
        headers: { accept: '*/*' },
        cache: 'no-store' as const,
        timeoutMs: REPORT_EXPORT_TIMEOUT_MS,
        ...(read.signal ? { signal: read.signal } : {}),
      };
      let head: Response | null = null;
      try {
        head = await requestRaw(url, { ...init, method: 'HEAD' });
      } catch (error) {
        // No HEAD route (404 without a body, 405): measured with GET below. A real 404 of the
        // run is then thrown by that GET, with the server's error body.
        if (!(error instanceof ApiClientError) || error.isUnreachable) throw error;
      }
      const size = head === null ? null : declaredSize(head);
      if (head !== null && size !== null) {
        return {
          format,
          sizeBytes: size,
          mediaType: mediaTypeOf(head),
          scriptless: isScriptlessPolicy(head.headers.get('content-security-policy')),
        };
      }
      const response = await requestRaw(url, init);
      const blob = await response.blob();
      return {
        format,
        sizeBytes: blob.size,
        mediaType: mediaTypeOf(response),
        scriptless: isScriptlessPolicy(response.headers.get('content-security-policy')),
      };
    },
  };
}

export const reportExportApi = createReportExportApi();

/** Size and headers of one export of a run, read when the export bar is shown. */
export function useReportExportInfo(runId: string | null, format: ReportExportFormat) {
  const online = useConnection(isOnline);
  return useQuery<ReportExportInfo>(
    {
      queryKey: runId === null ? ['runs', 'none'] : [...runKeys.summary(runId), 'export', format],
      queryFn: ({ signal }) => reportExportApi.info(runId!, format, { signal }),
      enabled: online && runId !== null,
      retry: false,
      // The report is derived on every read: a size is true for the moment it was read.
      staleTime: 0,
      gcTime: 0,
    },
    queryClient,
  );
}

/* ---- What the export leaves out ---- */

export const OMITTED_MODES = [
  'omitted_sensitive',
  'omitted_large',
  'omitted_missing',
] as const satisfies EvidenceExportMode[];
export type OmittedMode = (typeof OMITTED_MODES)[number];

export type EvidenceByExportMode = Record<EvidenceExportMode, ReportEvidence[]>;

/**
 * The report's evidence records grouped by the export mode the SERVER gave each one
 * (`ReportEvidence.export`). Nothing is decided here: a record is listed under the mode it
 * carries. CONTRACT ADAPTER: the report has no per-mode totals of its own; if it gains them
 * (`RunReport.export.counts`), the bar reads those and this grouping only feeds the lists.
 */
export function evidenceByExportMode(evidence: readonly ReportEvidence[]): EvidenceByExportMode {
  const groups: EvidenceByExportMode = {
    embedded: [],
    referenced: [],
    omitted_sensitive: [],
    omitted_large: [],
    omitted_missing: [],
  };
  for (const item of evidence) groups[item.export].push(item);
  return groups;
}
