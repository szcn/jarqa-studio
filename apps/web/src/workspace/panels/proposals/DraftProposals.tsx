import type {
  DecideProposalRequest,
  DraftMergeResult,
  DraftProposal,
  ProposalHunk,
  WorkspaceDraft,
} from '@studio/contracts';
import { useState } from 'react';
import { conflictKind, conflictNumber } from '../../../api/conflict';
import { definitionKeys, useDraftProposals } from '../../../api/definitionQueries';
import { queryClient } from '../../../api/queries';
import { workspaceDraftsApi } from '../../../api/workspaceDrafts';
import { Badge, Button, type Tone } from '../../../ds';
import { t } from '../../../i18n';
import { DiffView } from '../../../skills/DiffView';
import { applyDraft } from '../../draftsStore';
import { errorText, Muted, Section } from '../parts';

/*
 * FAZ 8 §8 (K-248): when an agent would overwrite what the user wrote, its text becomes a
 * `DraftProposal` instead, and the user accepts or rejects it part by part (hunk). Every decision
 * carries the iteration the user saw (`baseIteration`); if the draft has moved on, the server
 * answers 409 `stale_iteration`, nothing is applied, and the decision can be sent again on the
 * current iteration once the user has seen it.
 */

type Decisions = DecideProposalRequest['decisions'];

const HUNK_TONE: Record<ProposalHunk['status'], Tone> = {
  pending: 'ai',
  accepted: 'success',
  rejected: 'neutral',
  conflict: 'warning',
};

interface Outcome {
  proposalId: string;
  result: DraftMergeResult;
}

interface Problem {
  proposalId: string;
  text: string;
  /** Set for `stale_iteration`: the same decisions can be sent again on the current text. */
  retry: Decisions | null;
}

const countLines = (hunk: ProposalHunk, kind: 'added' | 'removed') =>
  hunk.lines.filter((line) => line.kind === kind).length;

/**
 * #442: the heading a hunk falls under, as the text reads it (the nearest Markdown heading at or
 * above the hunk's first line in the proposed text); null when there is none.
 */
export function headingAbove(content: string, line: number): string | null {
  const lines = content.split('\n');
  for (let index = Math.min(Math.max(line, 1), lines.length) - 1; index >= 0; index -= 1) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(lines[index] ?? '');
    if (match) return match[1]!;
  }
  return null;
}

/** Closed by the user's decision (or a conflict of it), not by the agent's newer text. */
const DECIDED: ReadonlySet<DraftProposal['status']> = new Set([
  'accepted',
  'partially_accepted',
  'rejected',
  'conflicted',
]);

/**
 * #380 (K-301): the agent's newest proposal that its own newer text replaced (`superseded`),
 * kept on screen with a plain note instead of vanishing, while nothing the user decided came
 * after it. Older replaced proposals are history and stay out of the way.
 */
export function supersededToShow(items: readonly DraftProposal[]): DraftProposal | null {
  const newest = (list: readonly DraftProposal[]) =>
    list.reduce<DraftProposal | null>(
      (best, item) => (best === null || item.createdAt > best.createdAt ? item : best),
      null,
    );
  const replaced = newest(items.filter((item) => item.status === 'superseded'));
  if (replaced === null) return null;
  const decided = newest(items.filter((item) => DECIDED.has(item.status)));
  return decided !== null && decided.createdAt > replaced.createdAt ? null : replaced;
}

/**
 * The open proposals of a draft. Read only while the draft says it has some (`openProposals`),
 * so a server without FAZ 8 is never asked; the outcome of a decision made here stays visible
 * after the last proposal closed.
 */
export function DraftProposals({ draft }: { draft: WorkspaceDraft }) {
  const open = draft.openProposals ?? 0;
  // Once there were proposals the list stays read: the agent's next ordinary version closes
  // them (`superseded`, #380) and takes `openProposals` to 0, and that must be shown, not lost.
  const [watched, setWatched] = useState(open > 0);
  if (open > 0 && !watched) setWatched(true);
  const query = useDraftProposals(draft.id, open > 0 || watched);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);

  const proposals = (query.data ?? []).filter((proposal) => proposal.status === 'open');
  const replaced = supersededToShow(query.data ?? []);
  if (open === 0 && replaced === null && outcome === null && problem === null) return null;

  async function decide(proposal: DraftProposal, decisions: Decisions) {
    setBusy(proposal.id);
    setProblem(null);
    setOutcome(null);
    try {
      const result = await workspaceDraftsApi.decideProposal(draft.id, proposal.id, {
        decisions,
        baseIteration: draft.iteration,
      });
      applyDraft(result.draft);
      queryClient.setQueryData<DraftProposal[]>(definitionKeys.draftProposals(draft.id), (items) =>
        items?.map((item) => (item.id === result.proposal.id ? result.proposal : item)),
      );
      setOutcome({ proposalId: proposal.id, result });
    } catch (cause) {
      const kind = conflictKind(cause);
      if (kind === 'stale_iteration') {
        // The draft moved on while the user looked: show the current text first, then let the
        // user send the same decisions again on it.
        const current = await workspaceDraftsApi.get(draft.id).catch(() => null);
        if (current) applyDraft(current);
        const n = current?.iteration ?? conflictNumber(cause, 'currentIteration') ?? '';
        setProblem({
          proposalId: proposal.id,
          text: t('draftProposal.stale', { n }),
          retry: decisions,
        });
      } else if (kind !== null) {
        // The proposal is no longer open (decided elsewhere, superseded, conflicted).
        void queryClient.invalidateQueries({ queryKey: definitionKeys.draftProposals(draft.id) });
        setProblem({ proposalId: proposal.id, text: t('draftProposal.closed'), retry: null });
      } else {
        setProblem({ proposalId: proposal.id, text: errorText(cause), retry: null });
      }
    } finally {
      setBusy(null);
    }
  }

  const outcomeOf = (id: string) => (outcome?.proposalId === id ? outcome.result : null);
  const problemOf = (id: string) => (problem?.proposalId === id ? problem : null);
  // A decision whose proposal is closed now (all its hunks decided) is still reported.
  const closedOutcome =
    outcome !== null && !proposals.some((proposal) => proposal.id === outcome.proposalId)
      ? outcome.result
      : null;
  // A decision refused because the agent replaced the proposal meanwhile: its card says why.
  const closedProblem =
    problem !== null &&
    !proposals.some((proposal) => proposal.id === problem.proposalId) &&
    problem.proposalId !== replaced?.id
      ? problem
      : null;

  return (
    <Section title={t('draftProposal.heading')} count={proposals.length}>
      <div data-testid="draft-proposals" className="flex min-w-0 flex-col gap-3">
        {proposals.length > 0 ? <Muted>{t('draftProposal.intro')}</Muted> : null}
        {query.isError ? (
          <p role="alert" className="text-sm text-failure">
            {t('draftProposal.loadError')} {errorText(query.error)}
          </p>
        ) : null}
        {replaced ? <SupersededCard proposal={replaced} /> : null}
        {proposals.map((proposal) => (
          <ProposalCard
            key={proposal.id}
            draft={draft}
            proposal={proposal}
            busy={busy === proposal.id}
            onDecide={(decisions) => void decide(proposal, decisions)}
            outcome={outcomeOf(proposal.id)}
            problem={problemOf(proposal.id)}
          />
        ))}
        {closedOutcome ? <OutcomeNote result={closedOutcome} /> : null}
        {closedProblem ? <ProblemNote problem={closedProblem} onRetry={null} /> : null}
      </div>
    </Section>
  );
}

function ProposalCard({
  draft,
  proposal,
  busy,
  onDecide,
  outcome,
  problem,
}: {
  draft: WorkspaceDraft;
  proposal: DraftProposal;
  busy: boolean;
  onDecide: (decisions: Decisions) => void;
  outcome: DraftMergeResult | null;
  problem: Problem | null;
}) {
  const pending = proposal.hunks.filter((hunk) => hunk.status === 'pending');
  const all = (decision: 'accept' | 'reject') =>
    onDecide(pending.map((hunk) => ({ hunkId: hunk.id, decision })));
  const author = authorOf(proposal);

  return (
    <article
      data-testid="draft-proposal"
      data-proposal-id={proposal.id}
      data-status={proposal.status}
      className="flex min-w-0 flex-col gap-2 rounded-md border border-ai-line bg-panel p-3"
    >
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-fg">{author}</span>
          <Badge tone="ai">{t(`draftProposal.status.${proposal.status}`)}</Badge>
          <span className="font-mono text-xs text-fg-muted">
            {t('draftProposal.base', { n: proposal.baseIteration })}
          </span>
        </div>
        {proposal.summary === '' ? null : (
          <p className="text-sm break-words text-fg-body">{proposal.summary}</p>
        )}
        {proposal.baseIteration < draft.iteration ? (
          <p data-testid="proposal-behind" className="text-xs text-fg-secondary">
            {t('draftProposal.behind', {
              base: proposal.baseIteration,
              current: draft.iteration,
            })}
          </p>
        ) : null}
      </header>

      <ol className="flex min-w-0 flex-col gap-2">
        {proposal.hunks.map((hunk, index) => {
          const heading = headingAbove(proposal.content, hunk.newStart || hunk.oldStart);
          return (
            <li
              key={hunk.id}
              data-testid="proposal-hunk"
              data-hunk-id={hunk.id}
              data-status={hunk.status}
              className="flex min-w-0 flex-col gap-1"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-fg-secondary">
                  {t('draftProposal.hunk.label', { n: index + 1 })}
                </span>
                {heading === null && hunk.sectionId === null ? null : (
                  <span className="min-w-0 text-xs break-words text-fg-secondary">
                    {t('draftProposal.hunk.section', { section: heading ?? hunk.sectionId! })}
                  </span>
                )}
                <Badge tone={HUNK_TONE[hunk.status]}>
                  {t(`draftProposal.hunk.status.${hunk.status}`)}
                </Badge>
              </div>
              <DiffView
                diff={{
                  added: countLines(hunk, 'added'),
                  removed: countLines(hunk, 'removed'),
                  hunks: [{ lines: hunk.lines }],
                }}
                beforeLabel={t('draftProposal.before', { n: proposal.baseIteration })}
                afterLabel={t('draftProposal.after')}
              />
              {hunk.status === 'pending' ? (
                <div
                  role="group"
                  aria-label={t('draftProposal.hunkActions', { n: index + 1 })}
                  className="flex flex-wrap items-center gap-2"
                >
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => onDecide([{ hunkId: hunk.id, decision: 'accept' }])}
                  >
                    {t('draftProposal.accept')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => onDecide([{ hunkId: hunk.id, decision: 'reject' }])}
                  >
                    {t('draftProposal.reject')}
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>

      {pending.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy} loading={busy} onClick={() => all('accept')}>
            {t('draftProposal.acceptRest')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => all('reject')}>
            {t('draftProposal.rejectRest')}
          </Button>
        </div>
      ) : null}

      {outcome ? <OutcomeNote result={outcome} /> : null}
      {problem ? (
        <ProblemNote
          problem={problem}
          onRetry={problem.retry === null ? null : () => onDecide(problem.retry!)}
          busy={busy}
        />
      ) : null}
    </article>
  );
}

const authorOf = (proposal: DraftProposal) =>
  proposal.author === 'user'
    ? t('draftProposal.by.user')
    : proposal.agentId === null
      ? t('draftProposal.by.agentUnknown')
      : t('draftProposal.by.agent', { agent: proposal.agentId });

/**
 * #380 (K-301): a proposal the agent's newer text replaced. It cannot be decided any more (the
 * server refuses with 409), so it offers nothing to click: what it was, and that it is void.
 */
function SupersededCard({ proposal }: { proposal: DraftProposal }) {
  return (
    <article
      data-testid="draft-proposal"
      data-proposal-id={proposal.id}
      data-status={proposal.status}
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-line bg-panel p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-fg-secondary">{authorOf(proposal)}</span>
        <Badge tone="neutral">{t('draftProposal.status.superseded')}</Badge>
        <span className="font-mono text-xs text-fg-muted">
          {t('draftProposal.base', { n: proposal.baseIteration })}
        </span>
      </div>
      {proposal.summary === '' ? null : (
        <p className="text-sm break-words text-fg-muted">{proposal.summary}</p>
      )}
      <p role="status" data-testid="proposal-superseded" className="text-sm text-fg-body">
        {t('draftProposal.supersededNote')}
      </p>
    </article>
  );
}

/** A hunk as the card numbers it (1-based); its id when the proposal does not have it. */
const hunkNumber = (proposal: DraftProposal, hunkId: string): string => {
  const index = proposal.hunks.findIndex((hunk) => hunk.id === hunkId);
  return index === -1 ? hunkId : String(index + 1);
};

function OutcomeNote({ result }: { result: DraftMergeResult }) {
  return (
    <div
      role="status"
      data-testid="proposal-outcome"
      data-outcome={result.outcome}
      className="flex flex-col gap-1 text-sm text-fg-body"
    >
      <p>
        {result.outcome === 'merged'
          ? t('draftProposal.result.merged', { n: result.draft.iteration })
          : t(`draftProposal.result.${result.outcome}`)}
      </p>
      {result.proposal.status === 'open' ? null : (
        // #442: the last decision closed the proposal; what it came to as a whole.
        <p data-testid="proposal-overall" data-status={result.proposal.status}>
          {t('draftProposal.result.closed', {
            status: t(`draftProposal.status.${result.proposal.status}`),
          })}
        </p>
      )}
      {result.conflicts.length > 0 ? (
        <ul className="flex list-disc flex-col gap-0.5 pl-5 text-xs text-fg-secondary">
          {result.conflicts.map((conflict) => (
            <li key={conflict.hunkId}>
              {t(`draftProposal.conflictReason.${conflict.reason}`, {
                n: hunkNumber(result.proposal, conflict.hunkId),
              })}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ProblemNote({
  problem,
  onRetry,
  busy = false,
}: {
  problem: Problem;
  onRetry: (() => void) | null;
  busy?: boolean;
}) {
  return (
    <div
      role="alert"
      data-testid="proposal-problem"
      data-retry={onRetry === null ? undefined : 'true'}
      className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-warning-soft px-3 py-2 text-sm text-fg-body"
    >
      <span>{problem.text}</span>
      {onRetry ? (
        <Button size="sm" disabled={busy} onClick={onRetry}>
          {t('draftProposal.retry')}
        </Button>
      ) : null}
    </div>
  );
}
