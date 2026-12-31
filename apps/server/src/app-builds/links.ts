import { BITRISE_ID_PATTERN } from '@studio/contracts';
import { issueKeyOfUrl, siteOf } from '../jira/site.ts';
import type { NormalizedSite } from '../jira/site.ts';
import type { BitriseRef } from './types.ts';

/*
 * Bitrise links in a Jira body (`docs/APP-BUILDS.md`). Works on the RAW body,
 * because the masking of Jira text can break an id, and gives identifiers only: neither the text
 * nor the secret part of an install address leaves this file.
 *
 * The ids are not in the visible text. A link's address is its mark (`href`) or a card (`url`);
 * the Jira key of the branch name is an inline card after `feature/`.
 */

type LinkIds = Pick<BitriseRef, 'appSlug' | 'buildSlug' | 'artifactSlug'>;
export type BitriseLink = LinkIds & Pick<BitriseRef, 'kind' | 'branchKey'>;

/** Same bounds as the text conversion of a Jira body (`jira/text.ts`). */
const NODES_MAX = 20_000;
const DEPTH_MAX = 40;
const TEXT_MAX = 100_000;
const URL_MAX = 2000;
const CELL_MAX = 200;

const BITRISE_HOST = 'app.bitrise.io';
const LINK_PATH = /^\/app\/([^/]+)\/(build|installable-artifacts)\/([^/]+)(?:\/|$)/;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'’|()[\]{}]+/gi;
/** A whole table cell that is a branch name with a Jira key in it: `feature/KLM-7008`. */
const BRANCH_CELL = /^[\w.-]+\/(?:[\w.-]+\/)*([A-Z][A-Z0-9_]{1,28}-[1-9]\d{0,9})(?![A-Za-z0-9])/;
const BRANCH_CHARS = /^[\w./-]+$/;
const CARDS = new Set(['inlineCard', 'blockCard', 'embedCard']);

/** The ids in a Bitrise build or install address; null for any other address. */
export function parseBitriseUrl(raw: string): LinkIds | null {
  if (raw.length > URL_MAX || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== BITRISE_HOST ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  )
    return null;
  const [, appSlug, page, id] = LINK_PATH.exec(url.pathname) ?? [];
  if (appSlug === undefined || id === undefined) return null;
  if (!BITRISE_ID_PATTERN.test(appSlug) || !BITRISE_ID_PATTERN.test(id)) return null;
  return {
    appSlug,
    buildSlug: page === 'build' ? id : null,
    artifactSlug: page === 'build' ? null : id,
  };
}

/** Punctuation after an address, and the wiki marks around it (`*bold*`, `_italic_`). */
const AFTER_URL = new Set('.,;:!?…*_+~');

/** A loop: the pattern `[…]+$` takes quadratic time on a long run of dots. */
function trimmedUrl(url: string): string {
  let end = url.length;
  while (end > 0 && AFTER_URL.has(url[end - 1]!)) end--;
  return url.slice(0, end);
}

/** Whole addresses in unmarked text. An address inside another one (a QR query) is not one. */
const urlsIn = (text: string): string[] =>
  (text.match(URL_IN_TEXT) ?? []).filter((url) => url.length <= URL_MAX).map(trimmedUrl);

function branchKeyOf(cell: string): string | null {
  const name = cell.trim();
  if (name.length > CELL_MAX || !BRANCH_CHARS.test(name)) return null;
  return BRANCH_CELL.exec(name)?.[1] ?? null;
}

interface AdfNode {
  type?: unknown;
  text?: unknown;
  marks?: unknown;
  attrs?: { url?: unknown } | null;
  content?: unknown;
}

function hrefsOf(marks: unknown): string[] {
  if (!Array.isArray(marks)) return [];
  return (marks as Array<{ type?: unknown; attrs?: { href?: unknown } } | null>)
    .filter((mark) => mark?.type === 'link')
    .map((mark) => mark?.attrs?.href)
    .filter((href) => typeof href === 'string');
}

/**
 * The Bitrise links of one comment or description, each once, in reading order.
 *
 * `template` is decided here by structure, never by the wording: an install link in a table plus
 * exactly one build link of the same app. Bitrise's automatic comment looks like this, and only
 * there is it known which build the installable file belongs to. Every other link is `manual` and
 * stands alone. The author is not seen here: the caller checks who wrote the body
 * (`AppBuildDefinitionFile.automaticCommentAuthors`) and gives `allowTemplate` accordingly.
 */
export function bitriseLinksOf(
  body: unknown,
  options: {
    /** The site the body came from; only its own `/browse/KEY` cards name a branch. */
    site: Pick<NormalizedSite, 'origin' | 'basePath'>;
    /** False where a person wrote it, whatever it looks like: the description, for one. */
    allowTemplate: boolean;
  },
): { links: BitriseLink[]; truncated: boolean } {
  const found = new Map<string, { ids: LinkIds; inTable: boolean }>();
  let branchKey: string | null = null;
  let truncated = false;

  const add = (raw: string, inTable: boolean): void => {
    const ids = parseBitriseUrl(raw);
    if (!ids) return;
    const key = `${ids.appSlug} ${ids.buildSlug ?? ''} ${ids.artifactSlug ?? ''}`;
    const known = found.get(key);
    if (known) known.inTable ||= inTable;
    else found.set(key, { ids, inTable });
  };

  if (typeof body === 'string') {
    let end = Math.min(body.length, TEXT_MAX);
    truncated = end < body.length;
    // A cut address would still parse, with a shortened id.
    if (truncated) while (end > 0 && !/\s/.test(body[end - 1]!)) end--;
    for (const line of body.slice(0, end).split('\n')) {
      const inTable = line.trimStart().startsWith('|');
      for (const url of urlsIn(line)) add(url, inTable);
      if (inTable) for (const cell of line.split('|')) branchKey ??= branchKeyOf(cell);
    }
  } else {
    const siteKey = (raw: string): string | null => {
      if (raw.length > URL_MAX || !URL.canParse(raw)) return null;
      const url = new URL(raw);
      const site = { baseUrl: '', ...options.site };
      return siteOf(url, [site]) ? issueKeyOfUrl(url, site.basePath) : null;
    };
    let budget = NODES_MAX;
    const walk = (value: unknown, depth: number, inTable: boolean, cell: string[] | null) => {
      if (value === null || typeof value !== 'object') return;
      if (--budget < 0 || depth > DEPTH_MAX) {
        truncated = true;
        return;
      }
      const node = value as AdfNode;
      if (node.type === 'text' && typeof node.text === 'string') {
        const hrefs = hrefsOf(node.marks);
        for (const url of hrefs.length > 0 ? hrefs : urlsIn(node.text)) add(url, inTable);
        cell?.push(node.text);
      } else if (CARDS.has(String(node.type)) && typeof node.attrs?.url === 'string') {
        add(node.attrs.url, inTable);
        // A card that is not an issue of this site must not complete a branch name.
        cell?.push(siteKey(node.attrs.url) ?? ' ? ');
      } else if (node.type === 'hardBreak') cell?.push('\n');
      if (!Array.isArray(node.content)) return;
      const isCell = node.type === 'tableCell' || node.type === 'tableHeader';
      const own = isCell ? [] : cell;
      for (const child of node.content as unknown[]) {
        if (budget < 0) break;
        walk(child, depth + 1, inTable || node.type === 'table', own);
      }
      if (isCell) branchKey ??= branchKeyOf(own!.join(''));
    };
    walk(body, 0, false, null);
  }

  const all = [...found.values()];
  /** App → its build links. */
  const builds = new Map<string, string[]>();
  for (const { ids } of all)
    if (ids.buildSlug !== null)
      builds.set(ids.appSlug, [...(builds.get(ids.appSlug) ?? []).slice(0, 1), ids.buildSlug]);
  /** App → the file and the build of its automatic comment. */
  const pairs = new Map<string, { artifactSlug: string; buildSlug: string }>();
  if (options.allowTemplate)
    for (const { ids, inTable } of all) {
      if (!inTable || ids.artifactSlug === null || pairs.has(ids.appSlug)) continue;
      const [buildSlug, second] = builds.get(ids.appSlug) ?? [];
      if (buildSlug !== undefined && second === undefined)
        pairs.set(ids.appSlug, { artifactSlug: ids.artifactSlug, buildSlug });
    }

  const links: BitriseLink[] = [];
  for (const { ids } of all) {
    const pair = pairs.get(ids.appSlug);
    if (pair && ids.artifactSlug === pair.artifactSlug)
      links.push({ appSlug: ids.appSlug, ...pair, kind: 'template', branchKey });
    else if (!pair || ids.buildSlug === null)
      links.push({ ...ids, kind: 'manual', branchKey: null });
  }
  return { links, truncated };
}
