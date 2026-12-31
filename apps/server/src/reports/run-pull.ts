/**
 * K-398: saves one test run of a shared Studio into a folder, read from outside the sign-in with
 * an administrator's `runs:read` key (`scripts/run-pull.ts`): the report as the screen shows it,
 * the run's records, the agents' steps, the run's events and its evidence files. Studio is only
 * read; the key is in no line and no file.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentRun,
  AgentRunListResponse,
  AssertionListResponse,
  Evidence,
  EvidenceListResponse,
  EventPageResponse,
  RunStepListResponse,
  TestRunDetailResponse,
  TestRunListResponse,
} from '@studio/contracts';
import type { FetchLike } from '../execution/http/transport.ts';

const DOOR = '/api/admin/read';
const REQUEST_TIMEOUT_MS = 60_000;
const PAGES_MAX = 50;

export interface RunPullOptions {
  url: URL;
  key: string;
  out: (line: string) => void;
  fetcher?: FetchLike;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** The run a text names: its id, or any address that carries it (the report's, a link's). */
export const runIdIn = (text: string): string | null => UUID.exec(text)?.[0].toLowerCase() ?? null;

/** The server's own words for a refusal; never the request, which carries the key. */
async function refusal(response: Response): Promise<string> {
  const said = (await response.json().catch(() => null)) as {
    error?: { message?: unknown };
  } | null;
  const message = said?.error?.message;
  return `${response.status}${typeof message === 'string' ? `: ${message}` : ''}`;
}

export class RunPullError extends Error {}

class Door {
  readonly #o: RunPullOptions;
  constructor(options: RunPullOptions) {
    this.#o = options;
  }

  async get(where: string): Promise<Response> {
    const send = this.#o.fetcher ?? ((url, init) => fetch(url, init));
    let response: Response;
    try {
      response = await send(new URL(DOOR + where, this.#o.url).href, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.#o.key}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      throw new RunPullError(
        `Studio'ya ulaşılamadı: ${cause instanceof Error ? cause.message : 'bilinmeyen hata'}`,
      );
    }
    if (response.status === 200) return response;
    throw new RunPullError(`${where.split('?', 1)[0]} okunamadı (${await refusal(response)})`);
  }

  async json<T>(where: string): Promise<T> {
    return (await (await this.get(where)).json()) as T;
  }

  /** Every page of a list whose next page starts after its last item. */
  async all<T extends { id: string }>(
    where: string,
    after: (item: T) => string,
    limit: number,
  ): Promise<T[]> {
    const items: T[] = [];
    let from = '';
    for (let page = 0; page < PAGES_MAX; page += 1) {
      const answer = await this.json<{ items: T[]; hasMore?: boolean }>(
        `${where}?limit=${limit}${from}`,
      );
      items.push(...answer.items);
      const last = answer.items.at(-1);
      if (answer.hasMore !== true || last === undefined) break;
      from = `&after=${encodeURIComponent(after(last))}`;
    }
    return items;
  }
}

const when = (value: string | null | undefined): string =>
  value ? value.slice(0, 16).replace('T', ' ') : '';

/** The latest runs, one line each: date, state, verdict, title, whose, id. */
export async function listRuns(options: RunPullOptions, count: number): Promise<void> {
  const { items } = await new Door(options).json<TestRunListResponse>(`/test-runs?limit=${count}`);
  if (items.length === 0) options.out('Koşu yok.');
  for (const run of items)
    options.out(
      // No owner is told for a run of the key holder's own.
      [when(run.createdAt), run.verdictLabel ?? run.state, run.title, run.owner?.name, run.id]
        .filter(Boolean)
        .join(' · '),
    );
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/json': 'json',
  'text/html': 'html.txt',
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'application/zip': 'zip',
};
const extensionOf = (mediaType: string): string => {
  const bare = mediaType.split(';', 1)[0]!.trim().toLowerCase();
  return EXTENSIONS[bare] ?? (bare.startsWith('text/') ? 'txt' : 'bin');
};

const quoted = (text: string, max: number): string =>
  (text.length > max ? `${text.slice(0, max)} …` : text)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');

/** What each agent was asked, did and answered, as a text a person reads. */
function agentSteps(runs: AgentRun[]): string {
  const lines = ['# Ajan adımları', ''];
  for (const run of runs) {
    lines.push(
      `## ${run.agentName} · ${run.status} · ${when(run.startedAt)}`,
      '',
      `Model: ${run.model ?? run.providerKind} · Çalıştırma: ${run.id}`,
      '',
    );
    if (run.error) lines.push(`Hata: ${JSON.stringify(run.error)}`, '');
    lines.push('Görev:', '', quoted(run.input, 6000), '');
    for (const call of run.toolCalls)
      lines.push(
        `- ${call.startedAt.slice(11, 19)} \`${call.tool}\` ${call.status}${call.code ? ` (${call.code})` : ''}: ${call.summary}` +
          (call.detail ? `\n  ${call.detail.replaceAll('\n', '\n  ')}` : ''),
      );
    if (run.output) lines.push('', 'Yanıt:', '', quoted(run.output, 12_000));
    lines.push('');
  }
  return lines.join('\n');
}

export interface PulledRun {
  folder: string;
  files: number;
  /** Evidence that was not saved, with the reason. */
  skipped: string[];
}

/** Saves the run under `<folder>/kosu-<first 8 of the id>` and says what it found. */
export async function pullRun(
  options: RunPullOptions,
  input: { runId: string; folder: string; evidence: boolean },
): Promise<PulledRun> {
  const door = new Door(options);
  const base = `/test-runs/${input.runId}`;
  const detail = await door.json<TestRunDetailResponse>(base);
  const folder = path.join(input.folder, `kosu-${input.runId.slice(0, 8)}`);
  // Company data: only the person who asked for it reads it.
  mkdirSync(path.join(folder, 'kanit'), { recursive: true, mode: 0o700 });
  let files = 0;
  const save = (name: string, content: string | Buffer): void => {
    writeFileSync(path.join(folder, name), content, { mode: 0o600 });
    files += 1;
  };
  const saveJson = (name: string, value: unknown): void =>
    save(name, JSON.stringify(value, null, 2) + '\n');

  save('rapor.html', await (await door.get(`${base}/report.html`)).text());
  saveJson('rapor.json', await door.json(`${base}/report.json`));
  const byId = (item: { id: string }): string => item.id;
  const steps = await door.all<RunStepListResponse['items'][number]>(
    `${base}/steps`,
    (step) => String(step.index),
    500,
  );
  const assertions = await door.all<AssertionListResponse['items'][number]>(
    `${base}/assertions`,
    byId,
    500,
  );
  const evidence = await door.all<EvidenceListResponse['items'][number]>(
    `${base}/evidence`,
    byId,
    1000,
  );
  saveJson('kosu.json', { ...detail, steps, assertions, evidence });

  const { conversationId, agentRunId } = detail.run;
  const agents = conversationId
    ? (
        await door.json<AgentRunListResponse>(
          `/agent-runs?conversationId=${encodeURIComponent(conversationId)}`,
        )
      ).items
    : agentRunId
      ? [await door.json<AgentRun>(`/agent-runs/${agentRunId}`)]
      : [];
  saveJson('ajanlar.json', agents);
  save('ajan-adimlari.md', agentSteps(agents));

  const events: EventPageResponse['items'] = [];
  for (let page = 0, after = 0; page < PAGES_MAX; page += 1) {
    const answer = await door.json<EventPageResponse>(
      `/event-log?scope=run&id=${input.runId}&after=${after}&limit=500`,
    );
    events.push(...answer.items);
    if (!answer.hasMore) break;
    after = answer.lastSequence;
  }
  saveJson('olaylar.json', events);

  const skipped: string[] = [];
  if (input.evidence)
    for (const [index, item] of evidence.entries()) {
      const why = notSaved(item);
      if (why !== null) {
        skipped.push(`${item.title}: ${why}`);
        continue;
      }
      try {
        const bytes = Buffer.from(
          await (await door.get(`/evidence/${item.id}/content`)).arrayBuffer(),
        );
        const name = `${String(index + 1).padStart(3, '0')}-${item.type}-${item.id.slice(0, 8)}`;
        save(`kanit/${name}.${extensionOf(item.mediaType)}`, bytes);
        if (createHash('sha256').update(bytes).digest('hex') !== item.sha256)
          skipped.push(`${item.title}: dosyanın özeti kayıttakiyle aynı değil (${name})`);
      } catch (error) {
        if (!(error instanceof RunPullError)) throw error;
        skipped.push(`${item.title}: ${error.message}`);
      }
    }

  const { out } = options;
  out(`${detail.run.title} · ${detail.run.state} · ${when(detail.run.createdAt)}`);
  for (const testCase of detail.cases)
    out(
      `- ${testCase.title}: ${testCase.result ?? testCase.state}` +
        (testCase.actual ? ` · ${testCase.actual.slice(0, 300)}` : ''),
    );
  out(`${files} dosya: ${folder}`);
  for (const line of skipped) out(`Kaydedilmedi: ${line}`);
  return { folder, files, skipped };
}

function notSaved(item: Evidence): string | null {
  if (item.missing) return 'dosyası Studio’da artık yok';
  if (item.sensitive || item.type === 'trace') return 'hassas işaretli, yalnız web’de açılır';
  return null;
}
