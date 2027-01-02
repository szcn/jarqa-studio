/**
 * K-438: the app manifest somebody pastes into Slack's "From a manifest" box (Slack's "App manifest
 * reference"). Socket Mode on, so no request address anywhere; interactivity on for the buttons and
 * the answer window. The narrowest scopes that do the work:
 *
 * - `app_mentions:read`: the messages that mention the bot, and only those. No channel history
 *   scope (`channels:history` ...) is asked for: the bot never reads what was not written to it.
 * - `im:history`: direct messages to the bot.
 * - `channels:read`, `groups:read`: whom a channel is shared with (`conversations.info`), before
 *   anything is started or said there: a channel shared with another company gets neither. They
 *   read no message.
 * - `chat:write`: its own messages in the thread.
 * - `reactions:write`: the eyes on a message it took.
 * - `users:read`, `users:read.email`: the writer's e-mail address, to find who they are in Studio.
 */
import { SLACK_BOT_EVENTS, SLACK_BOT_SCOPES } from '@studio/contracts';

export const SLACK_APP_NAME = 'JARQA Studio';

export function slackManifest(): Record<string, unknown> {
  return {
    display_information: {
      name: SLACK_APP_NAME,
      description: 'Bir işi yaz, senin adına test etsin; sonucu aynı başlıkta söylesin.',
    },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: { display_name: SLACK_APP_NAME, always_online: true },
    },
    oauth_config: { scopes: { bot: [...SLACK_BOT_SCOPES] } },
    settings: {
      event_subscriptions: { bot_events: [...SLACK_BOT_EVENTS] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

export const slackManifestText = (): string => JSON.stringify(slackManifest(), null, 2);
