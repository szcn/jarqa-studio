import { useConversationJira } from '../../api/jiraQueries';
import { Badge } from '../../ds';
import { t } from '../../i18n';

/** The card is about the issue: more than this many are counted, the Jira panel lists them all. */
const SHOWN = 8;

/**
 * K-428: the criteria the agent derived for the focus issue, in the read's card, from the moment
 * it stored them. Studio draws them: the agent goes on to the tests without waiting for an
 * approval (and often without a word), and what the tests rest on must be readable meanwhile.
 * The explicit criteria of the issue are not repeated here.
 */
export function JiraDerivedCriteria({ conversationId }: { conversationId: string }) {
  const { data: context } = useConversationJira(conversationId);
  if (!context || context.focus === null || context.proposals.length === 0) return null;
  const items = context.proposals;
  const none = (context.read?.criteria.length ?? 0) === 0;
  return (
    <details open className="min-w-0" data-testid="jira-derived-criteria">
      <summary className="cursor-pointer py-1 text-xs font-medium text-fg-body hover:text-fg">
        {t(none ? 'jira.chat.derivedCriteria.none' : 'jira.chat.derivedCriteria.added', {
          count: items.length,
        })}
      </summary>
      {/* Plain text the agent wrote: never markup. */}
      <ul className="mt-1 flex min-w-0 list-disc flex-col gap-1 pl-5 text-sm text-fg-body">
        {items.slice(0, SHOWN).map((criterion) => (
          <li key={criterion.id} className="min-w-0 break-words" data-kind={criterion.kind}>
            {criterion.text}
            {criterion.kind === 'assumption' ? (
              <Badge tone="warning" className="ml-2">
                {t('jira.chat.derivedCriteria.assumption')}
              </Badge>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-xs text-pretty text-fg-secondary">
        {items.length > SHOWN
          ? `${t('jira.chat.derivedCriteria.more', { count: items.length - SHOWN })} `
          : ''}
        {t('jira.chat.derivedCriteria.note')}
      </p>
    </details>
  );
}
