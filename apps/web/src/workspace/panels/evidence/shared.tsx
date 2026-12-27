import type { Evidence, Json, WorkspacePanel, WorkspacePanelKind } from '@studio/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { EyeOff, FileX } from 'lucide-react';
import { useEffect, useMemo, type ReactNode } from 'react';
import type { z } from 'zod';
import { ApiClientError } from '../../../api/client';
import {
  evidenceApi,
  type EvidenceJson,
  type EvidenceSlice,
  type EvidenceText,
} from '../../../api/evidence';
import { queryClient } from '../../../api/queries';
import { runKeys } from '../../../api/runQueries';
import { isOnline } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { Button, toast } from '../../../ds';
import { t } from '../../../i18n';
import { formatNumber } from '../../../lib/format';
import { cx } from '../../../lib/cx';
import { openRunPanel } from '../../../runs/workspace';
import type { WorkspaceStoreApi } from '../../store';

/** Pieces the test matrix, the evidence viewer and the API inspector share. */

/* ---- Moving between the panels of a run ---- */

type RunPanelTarget = Pick<WorkspacePanel['target'], 'caseId' | 'evidenceId' | 'stepId'>;

/**
 * "Show this in that panel": the run's panel of `kind` is brought to the front on the wanted
 * evidence, step or test (`openRunPanel`: one tab per kind, pointed at the new target, so
 * following ten failed assertions does not leave ten tabs). At the panel limit nothing opens
 * and the user is told why.
 */
export function showRunPanel(
  store: WorkspaceStoreApi,
  kind: WorkspacePanelKind,
  runId: string,
  target: RunPanelTarget = {},
): string | null {
  const next: WorkspacePanel['target'] = { runId };
  if (target.caseId !== undefined) next.caseId = target.caseId;
  if (target.evidenceId !== undefined) next.evidenceId = target.evidenceId;
  if (target.stepId !== undefined) next.stepId = target.stepId;
  const panelId = openRunPanel(store, kind, next);
  if (panelId === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
  return panelId;
}

/* ---- Values ---- */

/** A file size in the unit a person reads: "512 B", "2 kB", "1,4 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return t('evidence.bytes.b', { n: formatNumber(bytes) });
  if (bytes < 1_000_000) {
    return t('evidence.bytes.kb', { n: formatNumber(Math.round(bytes / 100) / 10) });
  }
  return t('evidence.bytes.mb', { n: formatNumber(Math.round(bytes / 100_000) / 10) });
}

/** Milliseconds as measured: "42 ms", "1,25 sn". Never rounded up to a whole second. */
export function formatMs(ms: number): string {
  if (ms < 1000) return t('evidence.ms', { n: formatNumber(Math.round(ms)) });
  return t('evidence.seconds', { n: formatNumber(Math.round(ms / 10) / 100) });
}

/** A JSON value as text: a string as it is, anything else as indented JSON. */
export function jsonText(value: Json): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** `text` as indented JSON when it is JSON; otherwise null (a cut or non-JSON body). */
export function prettyJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.stringify(JSON.parse(trimmed) as unknown, null, 2);
  } catch {
    return null;
  }
}

/** An expected or actual value: machine text that wraps and never runs out of its cell. */
export function JsonValue({ value, className }: { value: Json; className?: string }) {
  return (
    <pre
      className={cx(
        'max-h-40 min-w-0 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-fg-body',
        className,
      )}
    >
      {jsonText(value)}
    </pre>
  );
}

/* ---- Evidence files ---- */

/**
 * Drops what was read of a file from the cache, and from whoever still shows it. The slices of
 * a text file (`useEvidenceSlices`) sit below its `text` key and go with it.
 */
export function forgetEvidenceContent(evidenceId: string, as: 'text' | 'json'): void {
  const queryKey = runKeys.evidenceContent(evidenceId, as);
  // Emptied first: an observer that is still mounted lets go of the content as well.
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) query.reset();
  queryClient.removeQueries({ queryKey });
}

/**
 * The content of a SENSITIVE file lives only while it is shown: it is dropped as soon as the
 * user hides it again (`enabled` turns false), another piece of evidence is opened, or the
 * view goes away. `gcTime: 0` on the query says the same for the cache's own clean-up.
 */
function useForgetSensitive(
  evidenceId: string | null,
  as: 'text' | 'json',
  sensitive: boolean,
  enabled: boolean,
) {
  useEffect(() => {
    if (!sensitive || !enabled || evidenceId === null) return;
    return () => forgetEvidenceContent(evidenceId, as);
  }, [evidenceId, as, sensitive, enabled]);
}

/**
 * The file of a piece of evidence as text. It is read once (a file is written once) and only
 * when `enabled`: a sensitive file is not even requested before the user asks to see it, and
 * is not kept once it is hidden again (`sensitive`).
 */
export function useEvidenceText(evidenceId: string | null, enabled = true, sensitive = false) {
  const online = useConnection(isOnline);
  useForgetSensitive(evidenceId, 'text', sensitive, enabled);
  return useQuery<EvidenceText>(
    {
      queryKey:
        evidenceId === null ? ['runs', 'none'] : runKeys.evidenceContent(evidenceId, 'text'),
      queryFn: () => evidenceApi.text(evidenceId!),
      enabled: online && enabled && evidenceId !== null,
      retry: false,
      staleTime: Infinity,
      ...(sensitive ? { gcTime: 0 } : {}),
    },
    queryClient,
  );
}

/**
 * A text file read a slice at a time (`GET /api/evidence/:id/content?offset=&limit=`): the
 * first slice when the preview opens, the next one only when the user asks. A file is written
 * once, so slices never go stale; what was read is let go with the rest of the query cache.
 * The slices of a SENSITIVE file live only while they are shown, like `useEvidenceText`.
 */
export function useEvidenceSlices(
  evidenceId: string | null,
  options: { enabled?: boolean; sensitive?: boolean } = {},
) {
  const { enabled = true, sensitive = false } = options;
  const online = useConnection(isOnline);
  useForgetSensitive(evidenceId, 'text', sensitive, enabled);
  const query = useInfiniteQuery(
    {
      queryKey:
        evidenceId === null
          ? ['runs', 'none', 'slices']
          : [...runKeys.evidenceContent(evidenceId, 'text'), 'slices'],
      queryFn: ({ pageParam }) =>
        evidenceApi.slice(evidenceId!, pageParam, undefined, { sensitive }),
      initialPageParam: 0,
      getNextPageParam: (last: EvidenceSlice) =>
        last.kind === 'slice' && last.hasMore && last.nextOffset !== null
          ? last.nextOffset
          : undefined,
      enabled: online && enabled && evidenceId !== null,
      retry: false,
      staleTime: Infinity,
      ...(sensitive ? { gcTime: 0 } : {}),
    },
    queryClient,
  );
  const pages = query.data?.pages;
  const joined = useMemo(() => {
    if (pages === undefined) return undefined;
    const first = pages[0];
    if (first === undefined || first.kind === 'gone') return { kind: 'gone' as const };
    let text = '';
    let loadedBytes = 0;
    for (const page of pages) {
      if (page.kind !== 'slice') break;
      text += page.text;
      loadedBytes = page.offset + page.length;
    }
    return { kind: 'text' as const, text, loadedBytes, totalBytes: first.totalBytes };
  }, [pages]);
  return { query, joined };
}

/** The file as JSON checked against its content schema; same rules as `useEvidenceText`. */
export function useEvidenceJson<T>(
  evidenceId: string | null,
  schema: z.ZodType<T>,
  enabled = true,
  sensitive = false,
) {
  const online = useConnection(isOnline);
  useForgetSensitive(evidenceId, 'json', sensitive, enabled);
  return useQuery<EvidenceJson<T>>(
    {
      queryKey:
        evidenceId === null ? ['runs', 'none'] : runKeys.evidenceContent(evidenceId, 'json'),
      queryFn: () => evidenceApi.json(evidenceId!, schema),
      enabled: online && enabled && evidenceId !== null,
      retry: false,
      staleTime: Infinity,
      ...(sensitive ? { gcTime: 0 } : {}),
    },
    queryClient,
  );
}

/** Why a file could not be shown, in words. A file that does not fit its schema says so. */
export function contentErrorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.isUnreachable) return t('drafts.errors.unreachable');
    if (error.kind === 'invalid_response') return t('evidence.contentInvalid');
  }
  return t('evidence.contentError');
}

function Notice({
  icon,
  title,
  body,
  actions,
  testId,
  role,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  actions?: ReactNode;
  testId: string;
  role?: 'alert' | 'status';
}) {
  return (
    <div
      role={role}
      data-testid={testId}
      className="flex min-w-0 items-start gap-3 rounded-sm border border-line bg-panel px-3 py-3"
    >
      <span className="mt-0.5 flex shrink-0 text-fg-secondary [&_svg]:size-4">{icon}</span>
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="text-sm font-medium text-fg">{title}</p>
        <p className="text-sm break-words text-fg-body">{body}</p>
        {actions ? <div className="flex flex-wrap gap-2 pt-1">{actions}</div> : null}
      </div>
    </div>
  );
}

/** The file was removed by retention (HTTP 410, or `Evidence.missing`); the record remains. */
export function GoneNotice() {
  return (
    <Notice
      testId="evidence-gone"
      role="status"
      icon={<FileX aria-hidden="true" />}
      title={t('evidence.gone.title')}
      body={t('evidence.gone.body')}
    />
  );
}

export function ContentError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <Notice
      testId="evidence-content-error"
      role="alert"
      icon={<FileX aria-hidden="true" />}
      title={t('evidence.contentErrorTitle')}
      body={contentErrorText(error)}
      actions={
        onRetry ? (
          <Button size="sm" onClick={onRetry}>
            {t('errors.tryAgain')}
          </Button>
        ) : undefined
      }
    />
  );
}

/**
 * Stands where the preview of a sensitive piece of evidence would be. Nothing of the file is
 * requested or drawn until the user presses the button.
 */
export function SensitiveGate({ onShow }: { onShow: () => void }) {
  return (
    <Notice
      testId="evidence-sensitive-gate"
      icon={<EyeOff aria-hidden="true" />}
      title={t('evidence.sensitive.title')}
      body={t('evidence.sensitive.body')}
      actions={
        <Button size="sm" onClick={onShow} data-testid="evidence-sensitive-show">
          {t('evidence.sensitive.show')}
        </Button>
      }
    />
  );
}

/** `http_exchange` metadata the server writes beside the file; absent fields are null. */
export function exchangeSummary(evidence: Pick<Evidence, 'metadata'>) {
  const { method, url, status, durationMs } = evidence.metadata;
  return {
    method: typeof method === 'string' ? method.toUpperCase() : null,
    url: typeof url === 'string' ? url : null,
    status: typeof status === 'number' ? status : null,
    durationMs: typeof durationMs === 'number' ? durationMs : null,
  };
}
