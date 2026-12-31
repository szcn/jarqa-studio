import { deviceBridgeText, parseDeviceWaitCode, type JiraErrorCode } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { useAgentRun } from '../../api/definitionQueries';
import { deviceBridgeApi } from '../../api/deviceBridge';
import { queryClient } from '../../api/queries';
import { t, type MessageKey } from '../../i18n';
import { accountCodeText } from '../parts/AccountAcquireOutcome';
import { appAcquireCodeText } from '../parts/AppAcquireOutcome';

/**
 * Machine-readable reasons a tool call failed with (`ToolCallRecord.code`, the `code` of
 * `tool.failed`), in words. The code is the tool's own (`[a-z][a-z0-9_]*`, never outside text);
 * one this build has no words for is shown as it is, beside a general text.
 */
const KNOWN_JIRA: Record<JiraErrorCode, MessageKey> = {
  jira_not_configured: 'jira.chat.toolError.jira_not_configured',
  jira_site_not_allowed: 'jira.chat.toolError.jira_site_not_allowed',
  jira_site_ambiguous: 'jira.chat.toolError.jira_site_ambiguous',
  jira_issue_not_found: 'jira.chat.toolError.jira_issue_not_found',
  jira_forbidden: 'jira.chat.toolError.jira_forbidden',
  jira_auth_invalid: 'jira.chat.toolError.jira_auth_invalid',
  jira_rate_limited: 'jira.chat.toolError.jira_rate_limited',
  jira_unavailable: 'jira.chat.toolError.jira_unavailable',
  jira_bad_response: 'jira.chat.toolError.jira_bad_response',
  jira_write_refused: 'jira.chat.toolError.jira_write_refused',
  jira_scope_missing: 'jira.chat.toolError.jira_scope_missing',
  jira_cloud_id_unresolved: 'jira.chat.toolError.jira_cloud_id_unresolved',
  jira_issue_not_read: 'jira.chat.toolError.jira_issue_not_read',
};
const KNOWN: Partial<Record<string, MessageKey>> = KNOWN_JIRA;

/** K-394: the bridge sentences that say on which computer; the others read the same anywhere. */
const NAMES_COMPUTER: ReadonlySet<string> = new Set([
  'no_android',
  'no_ios',
  'no_emulator',
  'disconnected',
  'connection_lost',
]);

export function toolErrorText(code: string): string {
  // K-333: an account acquisition's refusal code has its own words, and so has `app.acquire`'s.
  const own = accountCodeText(code) ?? appAcquireCodeText(code);
  if (own !== null) return own;
  // Düzeltme 8: a hand-over the device bridge refused says the bridge's own sentence.
  const bridge = parseDeviceWaitCode(code);
  if (bridge !== null) return deviceBridgeText(bridge.code);
  const key = KNOWN[code];
  return key === undefined ? t('jira.chat.toolError.unknown', { code }) : t(key);
}

/**
 * Why a failed tool call of a reply failed, when the tool said: read from the reply's agent
 * run, whose `toolCalls` carry the code (the message part does not). Nothing is shown for a
 * call without a code, or while the run has not been read; nor for an `app.acquire` call whose
 * card (`AppAcquireOutcome`) says the same sentence right under the line.
 */
export function ToolFailureReason({
  runId,
  toolUseId,
}: {
  runId: string | null;
  toolUseId: string;
}) {
  const { data: run } = useAgentRun(runId);
  const call = run?.toolCalls.find((entry) => entry.id === toolUseId);
  const code = call?.code;
  // K-394: the bridge's sentence names the person's computer, and only Studio knows the name.
  // While the bridge still says the same thing its own sentence is shown (the one the model
  // and MCP got); otherwise the same words without a name.
  const wait = parseDeviceWaitCode(code);
  const { data: bridge } = useQuery(
    {
      queryKey: ['device-bridge', 'sentence', wait?.platform ?? null, wait?.kind ?? null],
      queryFn: () => deviceBridgeApi.deviceBridge({ platform: wait?.platform, kind: wait?.kind }),
      enabled: wait !== null && NAMES_COMPUTER.has(wait.code),
      staleTime: 15_000,
      retry: false,
    },
    queryClient,
  );
  if (code === undefined || call?.outcome?.kind === 'app_build') return null;
  return (
    <span
      className="basis-full pb-2 pl-5 break-words whitespace-normal text-failure"
      data-testid="tool-error"
      data-code={code}
    >
      {wait !== null && bridge?.code === wait.code ? bridge.message : toolErrorText(code)}
    </span>
  );
}
