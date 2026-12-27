/**
 * Acceptance criteria and open questions (`docs/JIRA.md`, "Kriterler").
 *
 * - Source: the mapped acceptance-criteria field(s) of the issue's project (else the site-wide
 *   mapping); when none has a value, an "Acceptance criteria / Kabul kriterleri" section of the
 *   description. Nothing else is turned into an `explicit` criterion.
 * - Stable id: `AC-` + sha256(issue key, source field, normalised text)[0..10]. An unchanged
 *   criterion keeps its id across re-reads; an edited one gets a new id (shown in the diff).
 * - Open questions are found by fixed rules (no model call). The environment is never taken
 *   from the issue: only a registered environment the user names resolves it.
 */
import { createHash } from 'node:crypto';
import type {
  Environment,
  JiraCriteriaField,
  JiraCriterion,
  JiraCriterionKind,
  JiraEnvironmentMatch,
  JiraOpenQuestion,
  JiraOpenQuestionKind,
} from '@studio/contracts';

export function normalizeCriterion(text: string): string {
  return text
    .normalize('NFC')
    .toLocaleLowerCase('tr')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-*•·]+/, '')
    .replace(/[\s.;:,]+$/, '')
    .trim();
}

export function criterionId(issueKey: string, sourceField: string, text: string): string {
  const digest = createHash('sha256')
    .update(`${issueKey}\n${sourceField}\n${normalizeCriterion(text)}`, 'utf8')
    .digest('hex');
  return `AC-${digest.slice(0, 10)}`;
}

export function questionId(kind: JiraOpenQuestionKind, ...parts: string[]): string {
  const digest = createHash('sha256')
    .update([kind, ...parts].join('\n'), 'utf8')
    .digest('hex');
  return `Q-${digest.slice(0, 10)}`;
}

const HEADER =
  /^\s*(?:#{1,6}\s*|h[1-6]\.\s*|\*\s*)?(acceptance criteria|acceptance criterion|acceptance|kabul kriterleri|kabul kriteri|kabul ölçütleri|kabul ölçütü|ac)\s*[:：]?\s*\**\s*$/i;
/** A line that starts a new section (short and ending with a colon, or a markdown heading). */
const OTHER_HEADER = /^\s*(#{1,6}\s+\S.*|[^\-*•\d\s][^:]{0,60}:)\s*$/;
const BULLET = /^\s*(?:[-*•·]|\d{1,3}[.)]|\[[ xX]?\]|AC[-\s]?\d{1,3}\s*[:.)-])\s*/;
const CONTINUATION = /^(when|then|and|but|olduğunda|o zaman|ve|ama|eğer|ise)\b/i;
const GIVEN = /^(given|verildiğinde|varsayalım ki|diyelim ki)\b/i;

/** Splits a block of criteria text into items (bullets, numbered lines, Given/When/Then groups). */
export function splitCriteria(text: string): string[] {
  const items: string[] = [];
  let groupOpen = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || /^\|?[\s|:-]*\|?$/.test(line)) {
      groupOpen = false;
      continue;
    }
    const body = line.replace(BULLET, '').trim();
    if (body === '') continue;
    // "When / Then / And" lines belong to the open "Given" item.
    if (groupOpen && CONTINUATION.test(body) && items.length > 0) {
      items[items.length - 1] = `${items[items.length - 1]} ${body}`;
      continue;
    }
    items.push(body);
    groupOpen = GIVEN.test(body);
  }
  return items.slice(0, 50);
}

/** The "acceptance criteria" section of a description, or null. */
export function descriptionSection(description: string): string | null {
  const lines = description.split('\n');
  const start = lines.findIndex((line) => HEADER.test(line));
  if (start < 0) return null;
  const out: string[] = [];
  let listed = false;
  let blank = false;
  for (const line of lines.slice(start + 1)) {
    if (out.length > 0 && OTHER_HEADER.test(line) && !BULLET.test(line)) break;
    const trimmed = line.trim();
    // A list ends at the first plain paragraph after a blank line (a code block, a note).
    if (listed && blank && trimmed !== '' && !BULLET.test(line) && !CONTINUATION.test(trimmed))
      break;
    if (BULLET.test(line)) listed = true;
    blank = trimmed === '';
    out.push(line);
  }
  const section = out.join('\n').trim();
  return section === '' ? null : section;
}

export interface CriteriaSource {
  sourceField: string;
  sourceLabel: string;
  text: string;
}

/** Mapped fields of this project first, then the site-wide ones. */
export function mappedFields(
  fields: readonly JiraCriteriaField[],
  projectKey: string,
): JiraCriteriaField[] {
  const project = fields.filter((field) => field.projectKey === projectKey);
  return project.length > 0 ? project : fields.filter((field) => field.projectKey === null);
}

export function buildCriteria(
  issueKey: string,
  sources: readonly CriteriaSource[],
): JiraCriterion[] {
  const seen = new Set<string>();
  const out: JiraCriterion[] = [];
  for (const source of sources)
    for (const text of splitCriteria(source.text)) {
      const id = criterionId(issueKey, source.sourceField, text);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        issueKey,
        kind: 'explicit',
        sourceField: source.sourceField,
        sourceLabel: source.sourceLabel,
        text: text.slice(0, 2000),
        order: out.length,
        rationale: null,
      });
    }
  return out;
}

export function proposalCriterion(
  issueKey: string,
  kind: Exclude<JiraCriterionKind, 'explicit'>,
  text: string,
  rationale: string | null,
  order: number,
): JiraCriterion {
  return {
    id: criterionId(issueKey, `agent:${kind}`, text),
    issueKey,
    kind,
    sourceField: 'agent',
    sourceLabel: kind === 'ai_suggested' ? 'Ajan önerisi (kayıtta yok)' : 'Varsayım (doğrulanmadı)',
    text: text.slice(0, 2000),
    order,
    rationale,
  };
}

/* ------------------------------------------------------------ environment */

/**
 * The environment the user named, matched against the REGISTERED environments only: by exact
 * name, then by kind (`staging` → the staging environments). Never an address from the issue.
 * Each candidate carries its registered address and write permission: Studio's own record of
 * what the user registered (and so approved), which the agent may use as is.
 */
export function matchEnvironment(
  requested: string | null,
  environments: readonly Environment[],
): JiraEnvironmentMatch {
  const candidates = environments.map((env) => ({
    id: env.id,
    name: env.name,
    kind: env.kind,
    baseUrl: env.baseUrl,
    allowWrites: env.allowWrites && env.kind !== 'production',
  }));
  if (requested === null || requested.trim() === '')
    return { status: 'not_requested', requested: null, environmentId: null, candidates };
  const wanted = requested.trim().toLocaleLowerCase('tr');
  const byName = environments.filter((env) => env.name.toLocaleLowerCase('tr') === wanted);
  const matches =
    byName.length > 0
      ? byName
      : environments.filter(
          (env) =>
            env.kind === wanted ||
            env.name
              .toLocaleLowerCase('tr')
              .split(/[\s_-]+/)
              .includes(wanted),
        );
  if (matches.length === 1)
    return { status: 'resolved', requested, environmentId: matches[0]!.id, candidates };
  return {
    status: matches.length > 1 ? 'ambiguous' : 'none',
    requested,
    environmentId: null,
    candidates:
      matches.length > 1
        ? candidates.filter((c) => matches.some((m) => m.id === c.id))
        : candidates,
  };
}

/* -------------------------------------------------------------- questions */

const ACCOUNT_HINT =
  /\b(giriş|oturum aç|login|log in|sign in|hesap|account|kullanıcı rol|role|admin|yönetici|yetki|permission|parola|şifre|password)\w*/i;
const VAGUE =
  /\b(hızlı|hızlıca|kolay|kolayca|uygun|düzgün|kullanıcı dostu|makul|yeterli|gibi|vb\.?|etc\.?|fast|quickly|easy|easily|appropriate|user[- ]friendly|reasonable|properly|should work|çalışmalı)\b/i;

function q(
  kind: JiraOpenQuestionKind,
  text: string,
  criterionId: string | null,
  quotes: JiraOpenQuestion['quotes'] = [],
): JiraOpenQuestion {
  return {
    id: questionId(kind, criterionId ?? '', kind === 'conflict' ? (quotes[1]?.ref ?? '') : ''),
    kind,
    text,
    criterionId,
    origin: 'server',
    quotes,
  };
}

export function serverQuestions(input: {
  summary: string;
  description: string;
  criteria: readonly JiraCriterion[];
  environment: JiraEnvironmentMatch;
  mappedFieldNames: readonly string[];
}): JiraOpenQuestion[] {
  const out: JiraOpenQuestion[] = [];
  const env = input.environment;
  if (env.status !== 'resolved') {
    const names = env.candidates.map((c) => `${c.name} (${c.kind})`).join(', ');
    out.push(
      q(
        'environment',
        env.status === 'not_requested'
          ? `Test hangi kayıtlı ortamda koşulsun? Kayıttaki adresler kullanılmaz. Kayıtlı ortamlar: ${names || 'yok — önce Ortamlar ekranından eklenmeli'}.`
          : env.status === 'ambiguous'
            ? `"${env.requested}" birden çok kayıtlı ortama uyuyor: ${names}. Hangisi?`
            : `"${env.requested}" adında kayıtlı bir ortam yok. Kayıtlı ortamlar: ${names || 'yok'}. Ortam Ortamlar ekranından eklenmeli ya da onaylanmalı.`,
        null,
      ),
    );
  }
  if (input.criteria.length === 0)
    out.push(
      q(
        'expected_behaviour',
        `Kayıtta kabul kriteri bulunamadı (${input.mappedFieldNames.length > 0 ? `eşlenen alan: ${input.mappedFieldNames.join(', ')}; ` : ''}açıklamada "Kabul kriterleri" bölümü yok). Beklenen davranış nedir?`,
        null,
      ),
    );
  const corpus = [input.summary, input.description, ...input.criteria.map((c) => c.text)].join(
    '\n',
  );
  if (ACCOUNT_HINT.test(corpus))
    out.push(
      q(
        'account',
        'Testte hangi test hesabı / rol kullanılacak? Parola sohbete yazılmaz; koşu sırasında gizli girdi olarak istenir.',
        null,
      ),
    );
  for (const criterion of input.criteria.slice(0, 50)) {
    if (out.filter((item) => item.kind === 'ambiguity').length >= 5) break;
    const vague = VAGUE.exec(criterion.text);
    if (vague)
      out.push(
        q(
          'ambiguity',
          `Kriter ölçülebilir değil ("${vague[0]}"): gözlemlenebilir beklenen sonuç ve eşik nedir?`,
          criterion.id,
          [{ source: 'criterion', ref: criterion.id, excerpt: criterion.text.slice(0, 600) }],
        ),
      );
  }
  return out;
}

/* -------------------------------------------------------------- conflicts */

const STOP = new Set(
  'the and for with that this from are was will should must not can bir ile için olan olarak gibi daha veya ama çok her olmalı olmalıdır gerekir kullanıcı user'.split(
    ' ',
  ),
);
const CHANGE =
  /\b(artık|yerine|değil|değişti|değiştirildi|güncellendi|güncelleme|iptal|kaldırıldı|vazgeçildi|no longer|instead|should not|shouldn't|must not|not required|changed|updated|removed|replaced)\b/i;

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLocaleLowerCase('tr')
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 3 && !STOP.has(word) && !/^\d+$/.test(word)),
  );
}

function numbers(text: string): Set<string> {
  return new Set(text.match(/\d+(?:[.,]\d+)?/g) ?? []);
}

/**
 * A comment that talks about the same thing as a criterion (≥ half of the criterion's words) and
 * either changes a number of it or says it changed. A rule, not a judgement: the question asks
 * the user which one holds.
 */
export function findConflicts(
  criteria: readonly JiraCriterion[],
  comments: readonly { id: string; body: string }[],
): JiraOpenQuestion[] {
  const out: JiraOpenQuestion[] = [];
  for (const comment of comments) {
    const commentWords = tokens(comment.body);
    const commentNumbers = numbers(comment.body);
    for (const criterion of criteria) {
      const words = tokens(criterion.text);
      if (words.size === 0) continue;
      let shared = 0;
      for (const word of words) if (commentWords.has(word)) shared += 1;
      if (shared / words.size < 0.5) continue;
      const critNumbers = numbers(criterion.text);
      const numberChanged =
        critNumbers.size > 0 &&
        commentNumbers.size > 0 &&
        [...commentNumbers].some((n) => !critNumbers.has(n));
      if (!numberChanged && !CHANGE.test(comment.body)) continue;
      out.push(
        q(
          'conflict',
          'Bir yorum bu kriterle çelişiyor olabilir. Hangisi geçerli: kriter mi, yorum mu?',
          criterion.id,
          [
            { source: 'criterion', ref: criterion.id, excerpt: criterion.text.slice(0, 600) },
            {
              source: 'comment',
              ref: `comment:${comment.id}`,
              excerpt: comment.body.slice(0, 600),
            },
          ],
        ),
      );
      if (out.length >= 10) return out;
    }
  }
  return out;
}
