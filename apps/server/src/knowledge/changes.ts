/**
 * Jira ↔ code link without a model (K-215). The read commit's history (`git log`, hardened,
 * read-only; `gitread.ts`) is scanned for Jira issue keys in commit messages; every key becomes
 * one document `git/<repository>/changes/<KEY>.md`:
 *
 * - the commits (short id, date, subject with secrets masked; never the author, never the body),
 * - the files touched, grouped by service (the repository's build-manifest directories) or else
 *   by top-level module, with their line counts,
 * - the diffstat and the services involved.
 *
 * No code and no diff body: `git log --numstat` gives names and counts only. Files the Git
 * adapter never reads (`.env*`, keys, `node_modules`, build output …) are counted, not named.
 *
 * Which commits give the files: a key's non-merge commits; only when it has none, its merge
 * commits' changes against their first parent (a pull request merged under the key's name).
 */
import path from 'node:path';
import { sha256 } from './adapter.ts';
import { domainOf, maskCodeSecrets, provenanceBlock, provenanceMetadata } from './codegen.ts';
import type { Provenance, Service } from './codegen.ts';
import type { LogCommit } from './gitread.ts';

export const CHANGES_PREFIX = 'changes';
/** Most change documents per source: the keys with the most recent commits win (K-215). */
export const CHANGE_DOCS_MAX = 1000;
/** Most commits read from the history per enumeration; past it the enumeration is incomplete. */
export const CHANGE_COMMITS_MAX = 20_000;
/** Per document: commits and files listed (the counts stay exact). */
const COMMITS_LISTED_MAX = 100;
const FILES_LISTED_MAX = 300;
const SUBJECT_MAX = 200;
export const CHANGE_RENDER_VERSION = '1';

export const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-[1-9]\d{0,9}$/;

const escape = (key: string): string => key.replace(/[^A-Z0-9_]/g, '');

/** The matcher of keys in a message: any `[A-Z][A-Z0-9]+-N`, or only the configured projects. */
export function keyPattern(projects: readonly string[] | undefined): {
  /** JS, global. */
  match: RegExp;
  /** POSIX ERE for `git log --grep` (a superset; the JS one decides). */
  grep: string;
} {
  if (projects && projects.length > 0) {
    const list = [...new Set(projects.map(escape))].filter((k) => k !== '').sort();
    return {
      match: new RegExp(
        `(?<![A-Za-z0-9_])(?:${list.join('|')})-[1-9]\\d{0,9}(?![A-Za-z0-9_])`,
        'g',
      ),
      grep: `(${list.join('|')})-[1-9]`,
    };
  }
  return {
    match: /(?<![A-Za-z0-9_])[A-Z][A-Z0-9]+-[1-9]\d{0,9}(?![A-Za-z0-9_])/g,
    grep: '[A-Z][A-Z0-9]+-[1-9]',
  };
}

export function keysOf(message: string, match: RegExp): string[] {
  return [...new Set(message.match(new RegExp(match.source, 'g')) ?? [])].filter((k) =>
    ISSUE_KEY.test(k),
  );
}

export interface ChangeSet {
  key: string;
  /** Newest first, as `git log` gives them. */
  commits: LogCommit[];
}

/** Commits by key; the `CHANGE_DOCS_MAX` keys with the most recent commit, newest first. */
export function groupByKey(commits: readonly LogCommit[], match: RegExp): ChangeSet[] {
  const byKey = new Map<string, LogCommit[]>();
  for (const commit of commits)
    for (const key of keysOf(commit.message, match)) {
      const list = byKey.get(key) ?? [];
      list.push(commit);
      byKey.set(key, list);
    }
  return [...byKey.entries()]
    .map(([key, list]) => ({ key, commits: list }))
    .sort(
      (a, b) =>
        (b.commits[0]?.at ?? '').localeCompare(a.commits[0]?.at ?? '') ||
        a.key.localeCompare(b.key),
    )
    .slice(0, CHANGE_DOCS_MAX);
}

/** Stable while the key's commit set is the same (the incremental check). */
export const changeHash = (set: ChangeSet): string =>
  sha256(
    `chg${CHANGE_RENDER_VERSION}\n${set.key}\n${set.commits
      .map((c) => c.commit)
      .sort()
      .join('\n')}`,
  );

interface FileStat {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

/** The service (deepest manifest directory) or top-level module a path belongs to. */
export function groupOf(file: string, services: readonly Service[]): string {
  let best: Service | null = null;
  for (const s of services)
    if (s.dir !== '' && file.startsWith(`${s.dir}/`) && (!best || s.dir.length > best.dir.length))
      best = s;
  if (best) return best.name;
  const slash = file.indexOf('/');
  return slash < 0 ? '(kök)' : file.slice(0, slash);
}

const shortId = (commit: string): string => commit.slice(0, 10);
const dateOf = (iso: string): string => iso.slice(0, 10);
const plural = (n: number, word: string): string => `${n} ${word}`;

export interface RenderedChange {
  title: string;
  markdown: string;
  provenance: Provenance;
  services: string[];
  commitRange: string;
  updatedAt: string | null;
}

/**
 * The document of one key. `excluded(path)` says whether the Git adapter would never read the
 * file (named nowhere, only counted).
 */
export function renderChange(input: {
  set: ChangeSet;
  repository: string;
  services: readonly Service[];
  excluded: (file: string) => boolean;
}): RenderedChange {
  const { set, repository } = input;
  const nonMerge = set.commits.filter((c) => !c.merge);
  const fileSource = nonMerge.length > 0 ? nonMerge : set.commits;
  const stats = new Map<string, FileStat>();
  let hidden = 0;
  const hiddenSeen = new Set<string>();
  for (const commit of fileSource)
    for (const f of commit.files) {
      if (input.excluded(f.path)) {
        if (!hiddenSeen.has(f.path)) {
          hiddenSeen.add(f.path);
          hidden += 1;
        }
        continue;
      }
      const s = stats.get(f.path) ?? { path: f.path, added: 0, deleted: 0, binary: false };
      if (f.added === null || f.deleted === null) s.binary = true;
      else {
        s.added += f.added;
        s.deleted += f.deleted;
      }
      stats.set(f.path, s);
    }
  const groups = new Map<string, FileStat[]>();
  for (const s of [...stats.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const g = groupOf(s.path, input.services);
    groups.set(g, [...(groups.get(g) ?? []), s]);
  }
  const sum = (list: FileStat[], k: 'added' | 'deleted'): number =>
    list.reduce((n, s) => n + s[k], 0);
  const all = [...stats.values()];
  const ordered = [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  const services = ordered.map(([g]) => g);
  const newest = set.commits[0]!;
  const oldest = set.commits[set.commits.length - 1]!;
  const commitRange =
    newest.commit === oldest.commit
      ? newest.commit
      : `${oldest.commit.slice(0, 12)}..${newest.commit.slice(0, 12)}`;
  const title = `${set.key} · kod değişiklikleri`;

  const lines: string[] = [
    `# ${title} (${repository})`,
    '',
    `> Jira kaydı ${set.key} için commit geçmişinden derlendi: commitler, dokunulan dosyalar ve satır sayıları. Kod ve fark gövdesi yok.`,
    '',
  ];
  const provenance: Provenance = {
    repository,
    commit: commitRange,
    sourceFiles: all.map((s) => s.path).sort(),
    sourceRefs: set.commits.map((c) => shortId(c.commit)),
    domain: services[0] ? domainOf(services[0]) : domainOf(repository),
    generatedAt: newest.at,
    generator: null,
    verification: 'source',
  };
  lines.push(provenanceBlock(provenance), '');
  lines.push(
    '## Özet',
    '',
    `- Jira kaydı: ${set.key}`,
    `- Commit: ${set.commits.length} (${nonMerge.length} doğrudan, ${set.commits.length - nonMerge.length} birleştirme); ${dateOf(oldest.at)} – ${dateOf(newest.at)}`,
    `- Dosya: ${all.length}; satır +${sum(all, 'added')} −${sum(all, 'deleted')}${all.some((s) => s.binary) ? `; ikili ${all.filter((s) => s.binary).length}` : ''}`,
    `- Servis / modül: ${services.length === 0 ? '—' : services.join(', ')}`,
    ...(hidden > 0 ? [`- Kuralla dışarıda bırakılan dosya (adı yazılmadı): ${hidden}`] : []),
    ...(nonMerge.length === 0 && set.commits.length > 0
      ? ['- Dosyalar birleştirme commit’lerinin ilk ebeveynine göre farkından.']
      : []),
    '',
    '## Commitler',
    '',
  );
  for (const c of set.commits.slice(0, COMMITS_LISTED_MAX)) {
    const subject = maskCodeSecrets(c.message.split('\n')[0]!.trim()).slice(0, SUBJECT_MAX);
    const files = c.files.length;
    lines.push(
      `- \`${shortId(c.commit)}\` ${dateOf(c.at)}${c.merge ? ' (birleştirme)' : ''} — ${subject} (${plural(files, 'dosya')})`,
    );
  }
  if (set.commits.length > COMMITS_LISTED_MAX)
    lines.push(`- … (+${set.commits.length - COMMITS_LISTED_MAX} commit)`);
  lines.push('', '## Servisler ve dosyalar', '');
  if (ordered.length === 0) lines.push('Okunabilir dosya değişikliği yok.');
  let listed = 0;
  for (const [group, files] of ordered) {
    lines.push(
      `### ${group}`,
      '',
      `${plural(files.length, 'dosya')}, +${sum(files, 'added')} −${sum(files, 'deleted')}`,
      '',
    );
    for (const f of files) {
      if (listed >= FILES_LISTED_MAX) break;
      listed += 1;
      lines.push(`- ${f.path} ${f.binary ? '(ikili)' : `(+${f.added} −${f.deleted})`}`);
    }
    lines.push('');
  }
  if (all.length > FILES_LISTED_MAX) lines.push(`… (+${all.length - FILES_LISTED_MAX} dosya)`, '');
  return {
    title,
    markdown: lines.join('\n').trimEnd(),
    provenance,
    services,
    commitRange,
    updatedAt: newest.at,
  };
}

/** Hindsight metadata of a change document (`FetchedMeta.extra`). */
export function changeMetadata(rendered: RenderedChange, key: string): Record<string, string> {
  return {
    ...provenanceMetadata(rendered.provenance),
    jira_key: key,
    services: rendered.services.slice(0, 40).join(', '),
    commit_count: String(rendered.provenance.sourceRefs.length),
  };
}

export const changeDocumentPath = (key: string): string =>
  path.posix.join(CHANGES_PREFIX, `${key}.md`);
