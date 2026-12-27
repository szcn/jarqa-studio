import { AccountAcquireCode, type ToolCallOutcome } from '@studio/contracts';
import { KeyRound } from 'lucide-react';
import { useAgentRun } from '../../api/definitionQueries';
import { t, type MessageKey } from '../../i18n';

type AccountOutcome = Extract<ToolCallOutcome, { kind: 'account_acquisition' }>;

/** K-333: the words of an acquisition code (`chat.parts.account.code.*`). */
export function accountCodeText(code: string): string | null {
  const known = AccountAcquireCode.safeParse(code);
  return known.success ? t(`chat.parts.account.code.${known.data}` as MessageKey) : null;
}

/**
 * K-333: what an `account.acquire` call did, read from the reply's agent run (`toolCalls[]
 * .outcome`): the code, and for an acquired account the user name (K-327: not a secret) and the
 * vault entry names. The password is never in the record, so it can never be shown.
 */
export function AccountAcquireOutcome({
  runId,
  toolUseId,
}: {
  runId: string | null;
  toolUseId: string;
}) {
  const { data: run } = useAgentRun(runId);
  const outcome = run?.toolCalls.find((call) => call.id === toolUseId)?.outcome;
  if (outcome?.kind !== 'account_acquisition') return null;
  const shown: AccountOutcome = outcome;
  const acquired = shown.code === 'edinildi';
  return (
    <div
      className="flex min-w-0 flex-col gap-1 rounded-md border border-line-subtle bg-panel px-2.5 py-2 text-xs"
      data-testid="account-outcome"
      data-code={shown.code}
    >
      <p className="flex items-center gap-1.5 font-medium text-fg">
        <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
        {t('chat.parts.account.heading')}
        <span
          className={acquired ? 'text-success' : 'text-failure'}
          data-testid="account-outcome-code"
        >
          · {accountCodeText(shown.code) ?? shown.code}
        </span>
      </p>
      {acquired && shown.username !== null ? (
        <p className="break-all text-fg-body" data-testid="account-outcome-user">
          {t('chat.parts.account.user', { username: shown.username })}
        </p>
      ) : null}
      {acquired && shown.vaultEntry !== null && shown.userEntry !== null ? (
        <p className="font-mono break-words text-fg-secondary" data-testid="account-outcome-vault">
          {t('chat.parts.account.vault', { entry: shown.vaultEntry, userEntry: shown.userEntry })}
        </p>
      ) : null}
      <p className="text-fg-muted" data-testid="account-outcome-resets">
        {t('chat.parts.account.resets', { used: shown.resetsUsed, max: shown.resetsMax })}
        {acquired ? ` · ${t('chat.parts.account.passwordHidden')}` : ''}
      </p>
    </div>
  );
}
