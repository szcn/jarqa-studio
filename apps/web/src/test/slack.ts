import { SlackOverview, SlackTestResponse } from '@studio/contracts';

/**
 * Test helpers only: the Slack connection as the server would return it. Every factory checks
 * its result against the contract. Names, addresses and tokens are invented.
 */
export const SLACK_WORKSPACE = 'Uydurma Takım';
export const BOT_TOKEN = ['xoxb', 'uydurma', 'bot', '7731773177'].join('-');
export const APP_TOKEN = ['xapp', 'uydurma', 'uygulama', '4402440244'].join('-');
export const MANIFEST = JSON.stringify(
  { display_information: { name: 'JARQA Studio' }, settings: { socket_mode_enabled: true } },
  null,
  2,
);

/** Default: a local installation without tokens, one person on the list. */
export function slackOverview(over: Partial<SlackOverview> = {}): SlackOverview {
  return SlackOverview.parse({
    secureStoreAvailable: true,
    botTokenStored: false,
    appTokenStored: false,
    state: 'off',
    workspace: null,
    problem: null,
    allowedEmails: ['ayse@example.test'],
    ...over,
  });
}

export const slackConnected = (over: Partial<SlackOverview> = {}): SlackOverview =>
  slackOverview({
    botTokenStored: true,
    appTokenStored: true,
    state: 'connected',
    workspace: SLACK_WORKSPACE,
    ...over,
  });

export function slackTest(over: Partial<SlackTestResponse> = {}): SlackTestResponse {
  return SlackTestResponse.parse({
    ok: true,
    workspace: SLACK_WORKSPACE,
    botName: 'jarqa_studio',
    problem: null,
    missingScopes: [],
    ...over,
  });
}
