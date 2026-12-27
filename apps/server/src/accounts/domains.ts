/**
 * K-333: the e-mail domains a test account may be acquired in. The default list below holds
 * reserved and test-only domains, compared exactly (no sub-domain) and without case. A definition may add its own; personal and throw-away mail
 * services are never allowed, whatever a file says (a real person's inbox).
 */

export const DEFAULT_EMAIL_DOMAINS: readonly string[] = [
  'acme.example',
  'test.acme.example',
  'example.com',
  'example.org',
  'example.net',
  'test.com',
  'test.org',
  'deneme.com',
  'testtest.org',
  'qatest.com',
  'testt.comm',
  'q.com',
];

export const DENIED_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'mail.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'yandex.com',
  'yandex.ru',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'privaterelay.appleid.com',
  'mailinator.com',
  'guerrillamail.com',
  '10minutemail.com',
  'temp-mail.org',
  'tempmail.com',
  'yopmail.com',
  'trashmail.com',
  'sharklasers.com',
  'getnada.com',
  'dispostable.com',
  'maildrop.cc',
  'throwawaymail.com',
  'fakeinbox.com',
]);

const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** Why a domain cannot be on the allow list ('' when it can). */
export function domainProblem(domain: string): string {
  const value = domain.trim().toLowerCase();
  if (!DOMAIN.test(value)) return "alan adı yalnız harf, rakam, '-' ve '.' içerir";
  if (DENIED_EMAIL_DOMAINS.has(value))
    return 'kişisel ya da geçici e-posta servisi izin listesine giremez';
  return '';
}

/** The effective allow list: every list's domains, once, never a denied or malformed one. */
export function allowedDomains(...lists: ReadonlyArray<readonly string[]>): string[] {
  const found = new Set<string>();
  for (const list of lists)
    for (const domain of list) {
      const value = domain.trim().toLowerCase();
      if (value !== '' && domainProblem(value) === '') found.add(value);
    }
  return [...found];
}

/** The domain of an address ('' when the name is no address). */
export function emailDomain(username: string): string {
  const name = username.trim();
  const at = name.lastIndexOf('@');
  if (at <= 0 || at === name.length - 1) return '';
  return name.slice(at + 1).toLowerCase();
}

/** Only an address whose domain is allowed (exact, without case) - never a personal one. */
export function domainAllowed(username: string, domains: readonly string[]): boolean {
  const found = emailDomain(username);
  if (found === '' || DENIED_EMAIL_DOMAINS.has(found)) return false;
  return domains.some((domain) => domain.trim().toLowerCase() === found);
}

/** The allow list as an SQL list `('a.com', 'b.org')`; every item checked, empty → `('')`. */
export function sqlDomains(domains: readonly string[]): string {
  const safe = domains.filter((domain) => domainProblem(domain) === '');
  return safe.length > 0 ? `(${safe.map((domain) => `'${domain}'`).join(', ')})` : "('')";
}
