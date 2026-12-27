import {
  DELEGATED_BY_AGENT_MAX,
  type DelegatedAgentUsage,
  type MessageUsage,
} from '@studio/contracts';
import { t } from '../i18n';
import { formatDuration, formatNumber } from '../lib/format';

interface Tokens {
  inputTokens: number;
  outputTokens: number;
  /** Null: the provider did not report it. */
  cacheReadTokens: number | null;
}

export interface UsageBreakdown {
  total: Tokens;
  /**
   * The delegated agent runs (K-145), or null when the reply delegated nothing (or is older
   * than FAZ 7.1). `own` is the reply's own turn: total − delegated.
   */
  split: {
    own: Tokens;
    delegated: Tokens;
    runs: number;
    unreportedRuns: number;
    /**
     * The same delegated spend per agent (K-178), in the server's order, at most
     * `DELEGATED_BY_AGENT_MAX` rows. Null for a reply older than FAZ 7.2: only the sum is known.
     */
    byAgent: readonly DelegatedAgentUsage[] | null;
    /** Runs that are in the sum but in no row (more agents than the server lists). */
    unlistedRuns: number;
  } | null;
}

/**
 * A reply's usage as the contract defines it: `inputTokens` / `outputTokens` are the TOTAL
 * (own turn + delegated runs), `delegated` is the part the specialist runs spent. Nothing is
 * estimated: runs that reported no usage are counted, their spend is in no number.
 */
export function usageBreakdown(usage: MessageUsage): UsageBreakdown {
  const total: Tokens = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? null,
  };
  const d = usage.delegated;
  if (d === undefined || d.runs + d.unreportedRuns === 0) return { total, split: null };
  const rest = (all: number, part: number) => Math.max(0, all - part);
  const byAgent =
    d.byAgent === undefined || d.byAgent.length === 0
      ? null
      : d.byAgent.slice(0, DELEGATED_BY_AGENT_MAX);
  const listed = (byAgent ?? []).reduce((sum, row) => sum + row.runs + row.unreportedRuns, 0);
  return {
    total,
    split: {
      own: {
        inputTokens: rest(usage.inputTokens, d.inputTokens),
        outputTokens: rest(usage.outputTokens, d.outputTokens),
        // Known only when both sides reported it.
        cacheReadTokens:
          usage.cacheReadTokens === undefined || d.cacheReadTokens === undefined
            ? null
            : rest(usage.cacheReadTokens, d.cacheReadTokens),
      },
      delegated: {
        inputTokens: d.inputTokens,
        outputTokens: d.outputTokens,
        cacheReadTokens: d.cacheReadTokens ?? null,
      },
      runs: d.runs,
      unreportedRuns: d.unreportedRuns,
      byAgent,
      unlistedRuns: byAgent === null ? 0 : rest(d.runs + d.unreportedRuns, listed),
    },
  };
}

const tokensText = (tokens: Tokens) =>
  [
    t('chat.usage.tokens', {
      input: formatNumber(tokens.inputTokens),
      output: formatNumber(tokens.outputTokens),
    }),
    tokens.cacheReadTokens === null
      ? null
      : t('chat.usage.cacheRead', { count: formatNumber(tokens.cacheReadTokens) }),
  ]
    .filter(Boolean)
    .join(' · ');

function Row({ label, tokens, testId }: { label: string; tokens: Tokens; testId: string }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-2" data-testid={testId}>
      <dt className="shrink-0 basis-40 text-fg-muted">{label}</dt>
      <dd className="min-w-0 font-mono break-words text-fg-secondary">{tokensText(tokens)}</dd>
    </div>
  );
}

/** Under a second the Turkish units would say "0 sn"; the server's milliseconds are shown. */
const durationText = (ms: number) =>
  ms < 1000 ? t('chat.usage.agent.milliseconds', { ms: formatNumber(ms) }) : formatDuration(ms);

/**
 * K-178: one agent's share of the delegated runs. Every number is the server's; the row adds
 * nothing up and prices nothing (there is no cost field).
 */
function AgentRow({ row }: { row: DelegatedAgentUsage }) {
  return (
    <li
      className="flex min-w-0 flex-col gap-0.5"
      data-testid="message-usage-agent"
      data-agent-id={row.agentId}
      data-runs={row.runs}
      data-unreported-runs={row.unreportedRuns}
      data-input-tokens={row.inputTokens}
      data-output-tokens={row.outputTokens}
      data-cache-read-tokens={row.cacheReadTokens ?? ''}
      data-duration-ms={row.durationMs}
    >
      <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-fg-secondary">
        <span className="min-w-0 font-medium break-words" data-testid="message-usage-agent-name">
          {row.agentName}
        </span>
        {row.agentVersion === undefined ? null : (
          <span className="font-mono text-fg-muted" data-testid="message-usage-agent-version">
            {t('chat.usage.agent.version', { version: row.agentVersion })}
          </span>
        )}
        <span className="text-fg-muted" data-testid="message-usage-agent-runs">
          {t('chat.usage.agent.runs', { count: row.runs + row.unreportedRuns })}
        </span>
      </p>
      <p className="min-w-0 font-mono break-words text-fg-secondary">
        {tokensText({
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens ?? null,
        })}
        {' · '}
        <span data-testid="message-usage-agent-duration">
          {t('chat.usage.agent.duration', { duration: durationText(row.durationMs) })}
        </span>
      </p>
      {row.unreportedRuns > 0 ? (
        <p className="text-warning" data-testid="message-usage-agent-unreported">
          {t('chat.usage.agent.unreported', { count: row.unreportedRuns })}
        </p>
      ) : null}
    </li>
  );
}

/**
 * #174 (K-145, K-178): what a reply spent, under the reply. One line with the total; when the reply
 * delegated work to specialist agents the line opens to the split (total, the reply's own
 * turn, the specialists), then to one row per specialist agent when the server split it
 * (`delegated.byAgent`; a reply older than FAZ 7.2 has only the sum), and says how many runs
 * reported nothing. No currency anywhere: the real price is not known.
 */
export function MessageUsageSummary({ usage }: { usage: MessageUsage }) {
  const { total, split } = usageBreakdown(usage);
  const line = `${t('chat.usage.label')}: ${tokensText(total)}`;
  if (split === null) {
    return (
      <p className="text-2xs text-fg-muted" data-testid="message-usage">
        {line}
      </p>
    );
  }
  const runs = split.runs + split.unreportedRuns;
  return (
    <details className="min-w-0 text-2xs text-fg-muted" data-testid="message-usage" data-delegated>
      <summary className="cursor-pointer rounded-xs py-0.5 select-none hover:text-fg-secondary">
        {line} · {t('chat.usage.includesRuns', { count: runs })}
      </summary>
      <dl
        className="mt-1 flex min-w-0 flex-col gap-0.5 border-l-2 border-line pl-3 text-xs"
        data-testid="message-usage-detail"
      >
        <Row label={t('chat.usage.total')} tokens={total} testId="message-usage-total" />
        <Row label={t('chat.usage.own')} tokens={split.own} testId="message-usage-own" />
        <Row
          label={t('chat.usage.delegated', { count: split.runs })}
          tokens={split.delegated}
          testId="message-usage-delegated"
        />
      </dl>
      {split.byAgent === null ? null : (
        <div className="mt-1.5 flex min-w-0 flex-col gap-1 pl-3 text-xs">
          <p className="text-fg-muted">{t('chat.usage.agent.title')}</p>
          <ul
            className="flex min-w-0 flex-col gap-1.5 border-l-2 border-line pl-3"
            data-testid="message-usage-by-agent"
          >
            {split.byAgent.map((row) => (
              <AgentRow key={row.agentId} row={row} />
            ))}
          </ul>
          {split.unlistedRuns > 0 ? (
            <p className="text-fg-muted" data-testid="message-usage-unlisted">
              {t('chat.usage.agent.unlisted', {
                shown: split.byAgent.length,
                count: split.unlistedRuns,
              })}
            </p>
          ) : null}
          <p className="text-pretty text-fg-muted" data-testid="message-usage-duration-hint">
            {t('chat.usage.agent.durationHint')}
          </p>
        </div>
      )}
      {split.unreportedRuns > 0 ? (
        <p className="mt-1 pl-3 text-xs text-warning" data-testid="message-usage-unreported">
          {t('chat.usage.unreported', { count: split.unreportedRuns })}
        </p>
      ) : null}
      <p className="mt-1 pl-3 text-xs text-fg-muted">{t('chat.usage.note')}</p>
    </details>
  );
}
