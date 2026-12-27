/**
 * A cheap local test before the server is asked (`POST /api/jira/resolve`): could this text
 * name a Jira issue at all? An issue key (`PROJE-123`) alone, or inside an address
 * (`…/browse/PROJE-123`). The server decides what it really is; this only keeps ordinary
 * messages from costing a request.
 */
const KEY_LIKE = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]+-[1-9]\d{0,9}(?!\d)/;

export function mayMentionJira(text: string): boolean {
  return KEY_LIKE.test(text);
}

/** `JiraResolveRequest.text` takes at most this many characters. */
export const RESOLVE_TEXT_MAX = 4000;

/** How long the text must rest before it is looked at. */
export const RESOLVE_PAUSE_MS = 600;

/** The host of a site address, for a short label; the address itself when it cannot be read. */
export function siteHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}
