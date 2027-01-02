/*
 * K-443: design and document links in a Jira body (description, comment) or among an issue's web
 * links. Works on the RAW body, like the Bitrise link finder (`app-builds/links.ts`): masking can
 * break an id. Only what is parsed here leaves this file: identifiers, a title taken from the
 * address, and the kind. The text around a link never does.
 *
 * Figma: `figma.com/(design|file|proto|board)/<key>/<name>?node-id=…`, with the branch form
 * `/design/<key>/branch/<branchKey>/<name>`. Zeplin: `app.zeplin.io/project/<p>/screen/<s>`, a
 * section of a project (`/project/<p>?seid=<section>`) and the short `zpl.io/<code>`, which leads
 * to either. Google and Confluence are recognised so that the report can say they were NOT read.
 */

export type DesignLink =
  | {
      kind: 'figma';
      /** The file's key, or the branch's when the address names a branch. */
      fileKey: string;
      /** The API's node id (`12:34`, `I12:34;5:6`); null when the address names no node. */
      nodeId: string | null;
      /** The file name in the address, readable; never the key. */
      title: string | null;
    }
  | { kind: 'zeplin'; projectId: string; screenId: string }
  /** A section of screens: what Zeplin's "Copy section web link" gives. */
  | { kind: 'zeplin_section'; projectId: string; sectionId: string }
  | { kind: 'zeplin_short'; code: string }
  /** A Zeplin address that names no screen (a project, a styleguide). */
  | { kind: 'zeplin_other' }
  | { kind: 'google'; product: 'docs' | 'sheets' | 'slides' | 'drive' }
  | { kind: 'confluence'; title: string | null };

/** Same bounds as the Bitrise link finder. */
const NODES_MAX = 20_000;
const DEPTH_MAX = 40;
const TEXT_MAX = 100_000;
const URL_MAX = 2000;
/** Links kept per body; more is `truncated`. */
export const LINKS_MAX = 40;

const URL_IN_TEXT = /https?:\/\/[^\s<>"'’|()[\]{}]+/gi;
const CARDS = new Set(['inlineCard', 'blockCard', 'embedCard']);
const AFTER_URL = new Set('.,;:!?…*_+~');

const FIGMA_KEY = /^[A-Za-z0-9]{8,64}$/;
const FIGMA_PAGES = new Set(['design', 'file', 'proto', 'board']);
/** `12:34`, an instance's inner node `I12:34;5:6`. */
const FIGMA_NODE = /^I?\d{1,10}:\d{1,10}(?:;\d{1,10}:\d{1,10}){0,10}$/;
const ZEPLIN_ID = /^[0-9a-f]{24}$/;
const ZEPLIN_SHORT = /^[A-Za-z0-9_-]{1,40}$/;

/** A loop: the pattern `[…]+$` takes quadratic time on a long run of dots. */
function trimmedUrl(url: string): string {
  let end = url.length;
  while (end > 0 && AFTER_URL.has(url[end - 1]!)) end--;
  return url.slice(0, end);
}

const urlsIn = (text: string): string[] =>
  (text.match(URL_IN_TEXT) ?? []).filter((url) => url.length <= URL_MAX).map(trimmedUrl);

/** A path segment as a title: decoded, dashes and pluses as spaces, bounded. Null when empty. */
function titleOf(segment: string | undefined): string | null {
  if (segment === undefined || segment === '') return null;
  let text: string;
  try {
    text = decodeURIComponent(segment);
  } catch {
    text = segment;
  }
  text = text
    .replace(/[-+_]+/g, ' ')
    .replace(/\p{C}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text === '' ? null : text.slice(0, 120);
}

/**
 * The node id of a Figma address in the API's form. The address writes `12-34`, the API `12:34`;
 * an encoded colon arrives here already decoded.
 */
export function figmaNodeId(raw: string | null): string | null {
  if (raw === null || raw.length > 200) return null;
  const id = raw.trim().replace(/-/g, ':');
  return FIGMA_NODE.test(id) ? id : null;
}

/** What an address points to; null when it is none of the kinds above. */
export function parseDesignUrl(raw: string): DesignLink | null {
  if (raw.length > URL_MAX || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '' || url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter((part) => part !== '');

  if (host === 'figma.com' || host === 'www.figma.com') {
    const [page, key, third, branchKey] = parts;
    if (page === undefined || !FIGMA_PAGES.has(page) || key === undefined) return null;
    const branch = third === 'branch' && branchKey !== undefined;
    const fileKey = branch ? branchKey : key;
    if (!FIGMA_KEY.test(fileKey)) return null;
    return {
      kind: 'figma',
      fileKey,
      nodeId: figmaNodeId(url.searchParams.get('node-id')),
      title: titleOf(branch ? parts[4] : third),
    };
  }

  if (host === 'app.zeplin.io') {
    const [first, projectId, second, screenId] = parts;
    if (
      first === 'project' &&
      second === 'screen' &&
      projectId !== undefined &&
      screenId !== undefined &&
      ZEPLIN_ID.test(projectId) &&
      ZEPLIN_ID.test(screenId)
    )
      return { kind: 'zeplin', projectId, screenId };
    const sectionId = url.searchParams.get('seid');
    if (
      first === 'project' &&
      second === undefined &&
      projectId !== undefined &&
      sectionId !== null &&
      ZEPLIN_ID.test(projectId) &&
      ZEPLIN_ID.test(sectionId)
    )
      return { kind: 'zeplin_section', projectId, sectionId };
    return first === 'project' || first === 'styleguide' ? { kind: 'zeplin_other' } : null;
  }
  if (host === 'zpl.io') {
    const [code, ...rest] = parts;
    return code !== undefined && rest.length === 0 && ZEPLIN_SHORT.test(code)
      ? { kind: 'zeplin_short', code }
      : null;
  }

  if (host === 'docs.google.com') {
    const product = ({ document: 'docs', spreadsheets: 'sheets', presentation: 'slides' } as const)[
      parts[0] as 'document'
    ];
    return product === undefined ? null : { kind: 'google', product };
  }
  if (host === 'drive.google.com')
    return parts.length === 0 ? null : { kind: 'google', product: 'drive' };

  // Confluence Cloud lives under `/wiki` of an Atlassian site; a Data Center one names itself.
  const cloudWiki = host.endsWith('.atlassian.net') && parts[0] === 'wiki';
  if (cloudWiki || host.startsWith('confluence.') || host.startsWith('wiki.')) {
    if (parts.length <= (cloudWiki ? 1 : 0)) return null;
    const at = parts.indexOf('pages');
    // `/pages/<id>/<Title>`; the display form is `/display/<SPACE>/<Title>`.
    const title =
      at >= 0 && /^\d+$/.test(parts[at + 1] ?? '')
        ? titleOf(parts[at + 2])
        : parts.includes('display')
          ? titleOf(parts[parts.indexOf('display') + 2])
          : null;
    return { kind: 'confluence', title };
  }
  return null;
}

/** The same thing named twice is one link. */
export function designLinkKey(link: DesignLink): string {
  switch (link.kind) {
    case 'figma':
      return `figma ${link.fileKey} ${link.nodeId ?? ''}`;
    case 'zeplin':
      return `zeplin ${link.projectId} ${link.screenId}`;
    case 'zeplin_section':
      return `zeplin-section ${link.projectId} ${link.sectionId}`;
    case 'zeplin_short':
      return `zpl ${link.code}`;
    case 'zeplin_other':
      return 'zeplin-other';
    case 'google':
      return `google ${link.product}`;
    case 'confluence':
      return `confluence ${link.title ?? ''}`;
  }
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
 * The design and document links of one body (ADF, or wiki / plain text), each once, in reading
 * order. A Google or Confluence address without a title of its own is one entry per product, so
 * ten sheet links do not fill the report.
 */
export function designLinksOf(body: unknown): { links: DesignLink[]; truncated: boolean } {
  const found = new Map<string, DesignLink>();
  let truncated = false;
  const add = (raw: string): void => {
    const link = parseDesignUrl(raw);
    if (!link) return;
    const key = designLinkKey(link);
    if (found.has(key)) return;
    if (found.size >= LINKS_MAX) truncated = true;
    else found.set(key, link);
  };

  if (typeof body === 'string') {
    let end = Math.min(body.length, TEXT_MAX);
    truncated = end < body.length;
    // A cut address would still parse, with a shortened id.
    if (truncated) while (end > 0 && !/\s/.test(body[end - 1]!)) end--;
    for (const url of urlsIn(body.slice(0, end))) add(url);
  } else {
    let budget = NODES_MAX;
    const walk = (value: unknown, depth: number): void => {
      if (value === null || typeof value !== 'object') return;
      if (--budget < 0 || depth > DEPTH_MAX) {
        truncated = true;
        return;
      }
      const node = value as AdfNode;
      if (node.type === 'text' && typeof node.text === 'string') {
        const hrefs = hrefsOf(node.marks);
        for (const url of hrefs.length > 0 ? hrefs : urlsIn(node.text)) add(url);
      } else if (CARDS.has(String(node.type)) && typeof node.attrs?.url === 'string')
        add(node.attrs.url);
      if (!Array.isArray(node.content)) return;
      for (const child of node.content as unknown[]) {
        if (budget < 0) break;
        walk(child, depth + 1);
      }
    };
    walk(body, 0);
  }
  return { links: [...found.values()], truncated };
}
