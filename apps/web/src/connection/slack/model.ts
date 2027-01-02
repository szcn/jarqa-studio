import {
  SaveSlackAllowedRequest,
  type SaveSlackTokensRequest,
  SLACK_ALLOWED_MAX,
  SlackAppToken,
  SlackBotToken,
  type SlackOverview,
} from '@studio/contracts';
import { readFailureText } from '../../api/readFailure';
import type { Tone } from '../../ds';
import { t } from '../../i18n';
import { withoutSecret } from '../jira/model';

export interface SlackFailure {
  title: string;
  text: { summary: string; detail: string };
}

/** A failed request in words. `secrets`: what the request carried, masked if the answer repeats it. */
export function slackFailure(title: string, cause: unknown, secrets: string[] = []): SlackFailure {
  const { summary, detail } = readFailureText(cause);
  const clean = (text: string) => secrets.reduce(withoutSecret, text);
  return { title, text: { summary: clean(summary), detail: clean(detail ?? '') } };
}

/** The two tokens as they are sent (trimmed), or which of them the contract refuses. */
export function parseTokens(
  bot: string,
  app: string,
): { ok: true; tokens: SaveSlackTokensRequest } | { ok: false; bot: boolean; app: boolean } {
  const botToken = SlackBotToken.safeParse(bot);
  const appToken = SlackAppToken.safeParse(app);
  return botToken.success && appToken.success
    ? { ok: true, tokens: { botToken: botToken.data, appToken: appToken.data } }
    : { ok: false, bot: !botToken.success, app: !appToken.success };
}

/**
 * The "who may use it" field as a list: one address per line; commas, semicolons and spaces
 * separate too. `invalid` names the first entry that is not an address.
 */
export function parseAllowed(typed: string):
  | { ok: true; emails: string[] }
  | { ok: false; reason: 'invalid'; entry: string }
  | {
      ok: false;
      reason: 'tooMany';
    } {
  const entries = typed
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.length > SLACK_ALLOWED_MAX) return { ok: false, reason: 'tooMany' };
  const emails: string[] = [];
  for (const entry of entries) {
    const parsed = SaveSlackAllowedRequest.safeParse({ emails: [entry] });
    if (!parsed.success) return { ok: false, reason: 'invalid', entry };
    const [email] = parsed.data.emails;
    if (email !== undefined && !emails.includes(email)) emails.push(email);
  }
  return { ok: true, emails };
}

export const STATE_TONE: Record<SlackOverview['state'], Tone> = {
  off: 'neutral',
  connecting: 'running',
  connected: 'success',
  problem: 'warning',
};

/** The pill: the state in two words, with the workspace's name when it is known. */
export function stateLabel({ state, workspace }: SlackOverview): string {
  return state === 'connected' && workspace !== null
    ? t('slack.state.connectedTo', { workspace })
    : t(`slack.state.${state}`);
}

/** The sentence under the pill. A problem has one sentence (the test says the same): K-469. */
export function stateBody(overview: SlackOverview): string {
  if (overview.state === 'problem' && overview.problem !== null)
    return t(`slack.problem.${overview.problem}`);
  if (overview.state === 'off' && (overview.botTokenStored || overview.appTokenStored))
    return t('slack.body.half');
  return t(`slack.body.${overview.state}`);
}
