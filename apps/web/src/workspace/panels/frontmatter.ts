/**
 * Reads the YAML front matter of a definition file (`SKILL.md`, `AGENT.md`) far enough to SHOW
 * it: each key with the text of its value, nested keys as a dotted path. It is not a YAML
 * parser and decides nothing: validation is the server's (`WorkspaceDraft.issues`), and a file
 * it cannot split is shown as source only.
 */

export interface FrontmatterField {
  /** Dotted path: `name`, `studio.title`, `metadata.studio-version`. */
  key: string;
  /** The value as written; block lists and folded text keep their lines. */
  raw: string;
  /** 1-based line of the key in the file. */
  line: number;
}

export interface SplitDefinition {
  fields: FrontmatterField[];
  /** Everything after the closing `---`. The whole text when there is no front matter. */
  body: string;
  /** 1-based line where the body starts. */
  bodyLine: number;
  hasFrontmatter: boolean;
}

const KEY_LINE = /^(\s*)([A-Za-z0-9_][\w.-]*):(?:\s+(.*)|\s*)$/;

export function splitDefinition(markdown: string): SplitDefinition {
  const lines = markdown.split('\n');
  const none: SplitDefinition = { fields: [], body: markdown, bodyLine: 1, hasFrontmatter: false };
  if (lines[0]?.trimEnd() !== '---') return none;
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (end === -1) return none;

  const fields: FrontmatterField[] = [];
  /** Keys that own the lines indented below them. */
  const parents: { indent: number; key: string }[] = [];
  let last: FrontmatterField | null = null;
  let lastIndent = 0;

  for (let index = 1; index < end; index += 1) {
    const line = lines[index]!;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const match = KEY_LINE.exec(line);
    const indent = match ? match[1]!.length : line.length - line.trimStart().length;
    // A list item or a continuation line belongs to the key above it.
    if (!match || (last !== null && indent > lastIndent && last.raw !== '')) {
      if (last !== null) last.raw = last.raw === '' ? line.trim() : `${last.raw}\n${line.trim()}`;
      continue;
    }
    while (parents.length > 0 && parents.at(-1)!.indent >= indent) parents.pop();
    const name = match[2]!;
    const key = parents.length > 0 ? `${parents.at(-1)!.key}.${name}` : name;
    last = { key, raw: (match[3] ?? '').trim(), line: index + 1 };
    lastIndent = indent;
    fields.push(last);
    if (last.raw === '') parents.push({ indent, key });
  }

  // A key with nested keys is a heading for them, not a field of its own.
  const shown = fields.filter(
    (field) => field.raw !== '' || !fields.some((other) => other.key.startsWith(`${field.key}.`)),
  );
  return {
    fields: shown,
    body: lines
      .slice(end + 1)
      .join('\n')
      .replace(/^\n+/, ''),
    bodyLine: end + 2,
    hasFrontmatter: true,
  };
}

const unquote = (text: string) => text.replace(/^(['"])(.*)\1$/, '$2');

/**
 * The items of a value for display: a flow list (`[a, b]`) or a block list (`- a`) gives its
 * items, anything else is one item. Nested or quoted-comma lists are left as written.
 */
export function fieldItems(raw: string): string[] {
  const text = raw.trim();
  // YAML's own "no value" (`null`, `~`) is an empty field, not the word "null".
  if (text === '' || text === '[]' || text === 'null' || text === '~') return [];
  const flow = /^\[(.*)\]$/s.exec(text);
  if (flow && !/[[\]{}'"]/.test(flow[1]!)) {
    return flow[1]!
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  }
  const rows = text.split('\n');
  if (rows.every((row) => row.startsWith('- '))) return rows.map((row) => unquote(row.slice(2)));
  return [unquote(text)];
}

export type FieldChange = 'added' | 'changed';

/** Which fields of `current` are new or have another value than in `previous`. */
export function changedFields(
  previous: readonly FrontmatterField[],
  current: readonly FrontmatterField[],
): Record<string, FieldChange> {
  const before = new Map(previous.map((field) => [field.key, field.raw]));
  const changes: Record<string, FieldChange> = {};
  for (const field of current) {
    const old = before.get(field.key);
    if (old === undefined) changes[field.key] = 'added';
    else if (old !== field.raw) changes[field.key] = 'changed';
  }
  return changes;
}

/** Keys that were in `previous` and are gone from `current`. */
export function removedFields(
  previous: readonly FrontmatterField[],
  current: readonly FrontmatterField[],
): string[] {
  const now = new Set(current.map((field) => field.key));
  return previous.filter((field) => !now.has(field.key)).map((field) => field.key);
}
