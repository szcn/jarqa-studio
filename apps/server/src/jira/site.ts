/**
 * Jira site addresses: what may be registered, which URL belongs to which registered site, and
 * which issue keys a chat text mentions. Nothing here touches the network: an address that
 * does not belong to a registered site is refused BEFORE any request, so a credential can never
 * be sent to it.
 */
import { JiraIssueKey } from '@studio/contracts';
import type { JiraIssueMention, JiraRejectedUrl } from '@studio/contracts';
import { JiraError } from './errors.ts';

export interface SitePolicy {
  /**
   * Test mode (`STUDIO_JIRA_TEST_MODE=1`): `http://127.0.0.1:<port>` is accepted as a site, for
   * the local mock server. Otherwise only `https` is.
   */
  testMode: boolean;
  /**
   * `STUDIO_JIRA_WRITE=1`: guarded writes (a comment, a new issue) may go to a real `https` site.
   * Off by default: only the local mock is writable (K-122).
   */
  siteWrites?: boolean;
}

export interface NormalizedSite {
  /** Origin + context path, without a trailing slash: `https://jira.example.com/jira`. */
  baseUrl: string;
  origin: string;
  /** `''` or `/jira`. */
  basePath: string;
}

export interface KnownSite extends NormalizedSite {
  id: string;
  label: string;
}

function refuse(message: string, reason: 'scheme' | 'userinfo' | 'unknown_site'): JiraError {
  return new JiraError('jira_site_not_allowed', message, { reason });
}

/** A site address as the user typed it → its canonical form, or a refusal. */
export function normalizeSite(raw: string, policy: SitePolicy): NormalizedSite {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw refuse('Site adresi geçerli bir adres değil', 'unknown_site');
  }
  if (url.username !== '' || url.password !== '')
    throw refuse('Site adresi kullanıcı adı ya da parola içeremez', 'userinfo');
  if (url.search !== '' || url.hash !== '')
    throw refuse('Site adresi sorgu ya da parça (#) içeremez', 'unknown_site');
  const loopbackTest = policy.testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !loopbackTest)
    throw refuse(
      policy.testMode
        ? 'Site adresi https olmalı (sınama kipinde yalnız http://127.0.0.1:<port> de kabul edilir)'
        : 'Site adresi https olmalı',
      'scheme',
    );
  const basePath = url.pathname.replace(/\/+$/, '');
  if (!/^(\/[A-Za-z0-9._~-]+)*$/.test(basePath))
    throw refuse('Site adresinin yolu yalnız bağlam yolu olabilir (ör. /jira)', 'unknown_site');
  return { baseUrl: `${url.origin}${basePath}`, origin: url.origin, basePath };
}

/** The registered site a URL belongs to: same origin AND under the site's context path. */
export function siteOf<T extends NormalizedSite>(url: URL, sites: readonly T[]): T | undefined {
  return sites.find(
    (site) =>
      url.origin === site.origin &&
      (site.basePath === '' ||
        url.pathname === site.basePath ||
        url.pathname.startsWith(`${site.basePath}/`)),
  );
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
// Bounded like `JiraIssueKey` (at most 40 characters): a longer token is not a key.
const KEY_IN_TEXT = /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9_]{1,28}-[1-9]\d{0,9}(?![A-Za-z0-9_-])/g;

/** The issue keys written in a text (in an address too), in the order they are written. */
export const issueKeysIn = (text: string): string[] => text.match(KEY_IN_TEXT) ?? [];

/** The issue key a Jira URL names: `/browse/KEY` or `?selectedIssue=KEY`. */
export function issueKeyOfUrl(url: URL, basePath: string): string | null {
  const rest = url.pathname.slice(basePath.length);
  const browse = /^\/browse\/([^/?#]+)\/?$/.exec(rest);
  const candidates = [
    browse?.[1] ? safeDecode(browse[1]) : null,
    url.searchParams.get('selectedIssue'),
  ];
  for (const candidate of candidates)
    if (candidate && JiraIssueKey.safeParse(candidate).success) return candidate;
  return null;
}

/** `decodeURIComponent` that answers null for a malformed escape (`%ZZ`) instead of throwing. */
function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export interface ParsedRefs {
  mentions: JiraIssueMention[];
  rejected: JiraRejectedUrl[];
}

/**
 * Issue keys and issue URLs in a chat text. A URL on an unknown host is reported as rejected
 * (only its host name is kept); a bare key that several sites could own is `ambiguous`: the
 * user chooses, nothing is guessed.
 */
export function parseIssueRefs(
  text: string,
  sites: readonly KnownSite[],
  policy: SitePolicy,
): ParsedRefs {
  const mentions = new Map<string, JiraIssueMention>();
  const rejected: JiraRejectedUrl[] = [];
  const candidates = sites.map((site) => ({
    connectionId: site.id,
    baseUrl: site.baseUrl,
    label: site.label,
  }));

  const withoutUrls = text.replace(URL_IN_TEXT, (raw) => {
    let url: URL;
    try {
      url = new URL(raw.replace(/[.,;:!?]+$/, ''));
    } catch {
      return ' ';
    }
    const host = url.hostname.slice(0, 255);
    if (url.username !== '' || url.password !== '') {
      rejected.push({ host, reason: 'userinfo' });
      return ' ';
    }
    const site = siteOf(url, sites);
    if (!site) {
      rejected.push({ host, reason: 'unknown_site' });
      return ' ';
    }
    if (url.protocol !== 'https:' && !(policy.testMode && url.hostname === '127.0.0.1')) {
      rejected.push({ host, reason: 'insecure_scheme' });
      return ' ';
    }
    const key = issueKeyOfUrl(url, site.basePath);
    if (!key) {
      rejected.push({ host, reason: 'not_an_issue_url' });
      return ' ';
    }
    const id = `${site.id}:${key}`;
    if (!mentions.has(id))
      mentions.set(id, {
        key,
        source: 'url',
        status: 'resolved',
        connectionId: site.id,
        candidates: candidates.filter((c) => c.connectionId === site.id),
      });
    return ' ';
  });

  for (const match of withoutUrls.matchAll(KEY_IN_TEXT)) {
    const key = match[0];
    // Already named by a URL on one site: that settles which site.
    if ([...mentions.values()].some((m) => m.key === key)) continue;
    if (mentions.has(`key:${key}`)) continue;
    mentions.set(`key:${key}`, {
      key,
      source: 'key',
      status: sites.length === 0 ? 'no_site' : sites.length === 1 ? 'resolved' : 'ambiguous',
      connectionId: sites.length === 1 ? sites[0]!.id : null,
      candidates,
    });
  }
  return { mentions: [...mentions.values()].slice(0, 20), rejected: rejected.slice(0, 20) };
}

/** Hosts of the local mock Jira: the only places a write may ever go (K-122). */
const WRITE_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * K-122, the write lock: by default a write (comment, issue, attachment) may go ONLY to a
 * loopback API origin AND only in Jira test mode, i.e. to the local mock. Every other origin is
 * locked, whatever the connection's `writes` switch says. `STUDIO_JIRA_WRITE=1` (`siteWrites`)
 * opens real `https` sites; the connection's own switch, the stored token and the user's
 * approval of each write still apply. Checked at preview, approval, execution and once more by
 * the writer itself.
 */
export function siteWriteAllowed(origin: string, testMode: boolean, siteWrites = false): boolean {
  if (!testMode && !siteWrites) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  if (WRITE_HOSTS.has(url.hostname)) return testMode;
  return siteWrites && url.protocol === 'https:';
}
