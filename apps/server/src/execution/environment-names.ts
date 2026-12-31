/**
 * Which registered environment a text is about (#508, #514, K-428). A text never gives an
 * address: it only picks among the environments the user registered, and never a production one.
 */
import type { Environment } from '@studio/contracts';

/** #508: the hosts of an environment's base, extra and sign-in origins. */
export function environmentHosts(
  environment: Pick<Environment, 'baseUrl' | 'extraOrigins' | 'authOrigins'>,
): string[] {
  const hosts = new Set<string>();
  for (const url of [
    environment.baseUrl,
    ...environment.extraOrigins,
    ...(environment.authOrigins ?? []),
  ]) {
    try {
      hosts.add(new URL(url).hostname.toLowerCase());
    } catch {
      // not a URL
    }
  }
  return [...hosts];
}

/** #514: the hosts an issue about this environment targets (its base and extra origins). */
export function targetHosts(environment: Pick<Environment, 'baseUrl' | 'extraOrigins'>): string[] {
  return environmentHosts({ ...environment, authOrigins: [] });
}

/** Labels that mark a non-production host (`test.x.com`, `test-x.x.com`, `x-qa.x.com`). */
const STAGE_LABEL = 'test|qa|uat|stage|staging|preprod|dev|sandbox';

/**
 * #514: the production host(s) a test host stands for: `test.example.com` → `example.com` and
 * `www.example.com`; `test-crm.example.com` / `crm-test.example.com` → `crm.example.com`. An issue
 * names the live address; the skill (and the tester) maps it to the test one.
 */
export function productionForms(host: string): string[] {
  const labels = host.toLowerCase().split('.');
  if (labels.length < 3) return [];
  const [first, ...rest] = labels;
  const tail = rest.join('.');
  if (new RegExp(`^(${STAGE_LABEL})$`).test(first!)) return [tail, `www.${tail}`];
  const prefixed = new RegExp(`^(?:${STAGE_LABEL})-(.+)$`).exec(first!);
  if (prefixed) return [`${prefixed[1]}.${tail}`];
  const suffixed = new RegExp(`^(.+)-(?:${STAGE_LABEL})$`).exec(first!);
  if (suffixed) return [`${suffixed[1]}.${tail}`];
  return [];
}

/** Words of an environment name that say nothing about which product it is. */
const GENERIC_NAME_WORDS = new Set([
  'test',
  'testi',
  'ortam',
  'ortamı',
  'ortami',
  'ortamlar',
  'staging',
  'stage',
  'qa',
  'uat',
  'dev',
  'local',
  'yerel',
  'prod',
  'production',
  'canlı',
  'canli',
  'preprod',
  'sandbox',
  'env',
  'environment',
  'web',
  'site',
  'sitesi',
  'api',
  'mobil',
  'mobile',
  'app',
  'uygulama',
  'sunucu',
  'www',
  'yeni',
  'eski',
  'ana',
  // An environment named by its address: the word every address has names none of them.
  'com',
  'net',
  'org',
  'http',
  'https',
]);

/** #514: the distinctive words of an environment's name ("Portal test" → `portal`). */
export function nameWords(name: string): string[] {
  return [
    ...new Set(
      name
        .toLocaleLowerCase('tr')
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 3 && !GENERIC_NAME_WORDS.has(word)),
    ),
  ];
}

/** #514: `text` holds `word` as a whole word (any case; `Portal'da`, `x-portal/` count). */
export function namesWord(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(
    text.toLocaleLowerCase('tr'),
  );
}

/** #508: `text` names `host` as a whole host (`test.x.com`, not inside `pre-test.x.com`). */
export function namesHost(text: string, host: string): boolean {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9.-])${escaped}(?![a-z0-9-]|\\.[a-z0-9])`, 'i').test(text);
}

/** `text` names some web address, registered or not. */
export function namesSomeHost(text: string): boolean {
  return /https?:\/\/|(?<![\p{L}\p{N}@._-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?![\p{L}\p{N}])/iu.test(text);
}

/** Those words of each environment's name that no other environment's name has. */
export function ownNameWords(environments: readonly Pick<Environment, 'name'>[]): string[][] {
  const words = environments.map((environment) => nameWords(environment.name));
  return words.map((own, index) =>
    own.filter((word) => !words.some((other, at) => at !== index && other.includes(word))),
  );
}

type Named = Pick<Environment, 'name' | 'kind' | 'baseUrl' | 'extraOrigins'>;

/** The non-production environments whose host the text names, itself or its production form. */
export function environmentsByHost<T extends Named>(text: string, environments: readonly T[]): T[] {
  return environments.filter(
    (environment) =>
      environment.kind !== 'production' &&
      targetHosts(environment).some(
        (host) =>
          namesHost(text, host) || productionForms(host).some((form) => namesHost(text, form)),
      ),
  );
}

/** By host, else by a distinctive word of the environment's name ("Portal test" ↔ "portal"). */
export function environmentsNamedIn<T extends Named>(
  text: string,
  environments: readonly T[],
): T[] {
  const byHost = environmentsByHost(text, environments);
  if (byHost.length > 0) return byHost;
  return environments.filter(
    (environment) =>
      environment.kind !== 'production' &&
      nameWords(environment.name).some((word) => namesWord(text, word)),
  );
}
