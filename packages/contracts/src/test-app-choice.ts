/**
 * Düzeltme 8 (K-391): which uploaded test app a bridged mobile run gets. The list is shared by
 * everybody, so "the newest upload" is not a rule: one person's file would end up in another
 * person's test. Pure functions; the bridge and the tools decide what to do with the answer.
 */

/** The fields of a stored test app these rules read. */
export interface AppFacts {
  id: string;
  platform: 'android' | 'ios';
  name: string;
  package: string;
  version: string;
  build: string;
}

/** Lower case, without accents; the Turkish dotless and dotted i are one letter here. */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i');
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Is `term` in `text` as a word of its own? Both already folded. */
function hasWord(text: string, term: string): boolean {
  if (term.length < 2) return false;
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1))
    if (!isWordChar(text[at - 1]) && !isWordChar(text[at + term.length])) return true;
  return false;
}

/** The words an app answers to: its name, its package, and the name without an ending like ".com". */
function termsOf(app: AppFacts): string[] {
  const name = foldText(app.name).trim();
  const short = /^(.{2,})\.[a-z]{2,6}$/.exec(name)?.[1];
  return [name, foldText(app.package).trim(), ...(short !== undefined ? [short] : [])].filter(
    (term) => term.length >= 2,
  );
}

/** The longest word of `app` that `text` (folded) carries; '': none. */
function mention(text: string, app: AppFacts): string {
  return termsOf(app)
    .filter((term) => hasWord(text, term))
    .reduce((longest, term) => (term.length > longest.length ? term : longest), '');
}

/** One entry per package: its newest version. `apps` is newest first. */
export function newestPerPackage<T extends AppFacts>(apps: readonly T[]): T[] {
  const seen = new Set<string>();
  return apps.filter((app) => {
    const key = app.platform + '\n' + app.package;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type AppPick<T> =
  /** This one is installed. */
  | { kind: 'app'; app: T; why: 'chosen' | 'named' | 'only' }
  /** Nothing is uploaded for the platform. */
  | { kind: 'none' }
  /** Several apps and none is named: nothing is installed; the list goes to the prompt. */
  | { kind: 'open'; listed: T[] };

/**
 * The app of one platform for a run, in this order: the one chosen by hand; the one whose name
 * or package the request names (the newest of its versions); the only package there is; else
 * none, and the agent is given the list. `apps`: that platform's stored apps, newest first.
 */
export function pickApp<T extends AppFacts>(
  apps: readonly T[],
  input: { chosenIds: readonly string[]; text: string },
): AppPick<T> {
  const chosen = apps.find((app) => input.chosenIds.includes(app.id));
  if (chosen !== undefined) return { kind: 'app', app: chosen, why: 'chosen' };
  const newest = newestPerPackage(apps);
  if (newest.length === 0) return { kind: 'none' };
  const text = foldText(input.text);
  const scored = newest
    .map((app) => ({ app, term: mention(text, app) }))
    .filter((entry) => entry.term !== '')
    .sort((a, b) => b.term.length - a.term.length);
  // "Notes Pro" names "Notes Pro", not "Notes": the longer name wins when it holds the shorter
  // one. Two apps named side by side ("Notes ve Takvim") name nobody.
  const top = scored[0];
  if (
    top !== undefined &&
    scored.slice(1).every((other) => other.term !== top.term && top.term.includes(other.term))
  )
    return { kind: 'app', app: top.app, why: 'named' };
  if (newest.length === 1) return { kind: 'app', app: newest[0]!, why: 'only' };
  return { kind: 'open', listed: newest.slice(0, 10) };
}

export type AppRefResult<T> =
  | { ok: true; apps: T[] }
  /** `candidates` empty: nothing answers to the word; else several different apps do. */
  | { ok: false; candidates: T[] };

/**
 * The app(s) a word stands for: an id, a package, a name, or a name with a version ("Notes
 * 1.0"). Every match of one and the same app is not a doubt: the answer is the newest of each
 * platform. Different apps under one word are a doubt: the answer is the list. `apps`: newest first.
 */
export function resolveAppRef<T extends AppFacts>(
  apps: readonly T[],
  ref: string,
): AppRefResult<T> {
  const word = foldText(ref).replace(/\s+/g, ' ').trim();
  if (word === '') return { ok: false, candidates: [] };
  const byId = apps.filter((app) => app.id === ref.trim());
  if (byId.length > 0) return { ok: true, apps: byId.slice(0, 1) };
  const name = (app: AppFacts): string => foldText(app.name).replace(/\s+/g, ' ').trim();
  const withVersion = apps.filter(
    (app) =>
      app.version !== '' &&
      (word === name(app) + ' ' + foldText(app.version) ||
        word === name(app) + ' ' + foldText(app.version) + ' (' + foldText(app.build) + ')'),
  );
  const matched =
    withVersion.length > 0
      ? withVersion
      : apps.filter((app) => word === name(app) || word === foldText(app.package));
  if (matched.length === 0) return { ok: false, candidates: [] };
  // One app: the same name everywhere it matched (an Android and an iPhone build of "Notes").
  const names = new Set(matched.map(name));
  const packagesPerPlatform = new Map<string, Set<string>>();
  for (const app of matched) {
    const known = packagesPerPlatform.get(app.platform) ?? new Set<string>();
    known.add(app.package);
    packagesPerPlatform.set(app.platform, known);
  }
  const packages = new Set(matched.map((app) => app.package));
  const oneApp =
    [...packagesPerPlatform.values()].every((known) => known.size === 1) &&
    (names.size === 1 || packages.size === 1);
  if (!oneApp) return { ok: false, candidates: newestPerPackage(matched).slice(0, 10) };
  const perPlatform = new Map<string, T>();
  for (const app of matched) if (!perPlatform.has(app.platform)) perPlatform.set(app.platform, app);
  return { ok: true, apps: [...perPlatform.values()] };
}
