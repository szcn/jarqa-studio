/**
 * Acceptance criteria and open questions (`docs/JIRA.md`, "Kriterler").
 *
 * - Source: the mapped acceptance-criteria field(s) of the issue's project (else the site-wide
 *   mapping); when none has a value, an "Acceptance criteria / Kabul kriterleri" section of the
 *   description. Nothing else is turned into an `explicit` criterion.
 * - Stable id: `AC-` + sha256(issue key, source field, normalised text)[0..10]. An unchanged
 *   criterion keeps its id across re-reads; an edited one gets a new id (shown in the diff).
 * - Open questions are found by fixed rules (no model call). K-428: only what nobody but the user
 *   knows is a question. Missing criteria, a vague threshold, the account and the choice among
 *   registered environments are the agent's work, not the user's.
 * - The environment is never an address from the issue: only a registered one, by the name the user
 *   gave, by its own address in the issue, or because it is the only one; never production.
 */
import { createHash } from 'node:crypto';
import type {
  Environment,
  JiraCriteriaField,
  JiraCriterion,
  JiraCriterionKind,
  JiraEnvironmentMatch,
  JiraIssue,
  JiraOpenQuestion,
  JiraOpenQuestionKind,
} from '@studio/contracts';
import {
  environmentHosts,
  environmentsByHost,
  namesHost,
  nameWords,
  ownNameWords,
} from '../execution/environment-names.ts';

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
    sourceLabel:
      kind === 'ai_suggested' ? 'Ajan çıkarımı (kayıtta yok)' : 'Varsayım (doğrulanmadı)',
    text: text.slice(0, 2000),
    order,
    rationale,
  };
}

/* ------------------------------------------------------------ environment */

/** What the user said names only a kind of environment ("test ortamı"), not one of them. */
const KIND_WORDS: readonly [RegExp, Environment['kind']][] = [
  [/(?<!\p{L})(staging|stage|preprod|uat)(?!\p{L})/u, 'staging'],
  [/(?<!\p{L})(local|yerel)(?!\p{L})/u, 'local'],
  [/(?<!\p{L})(production|prod|canlı|canli)(?!\p{L})/u, 'production'],
  [/(?<!\p{L})(test|qa)\p{L}*/u, 'test'],
];

/** The registered environments a name the user gave can mean, the closest reading first. */
function namedBy(wanted: string, environments: readonly Environment[]): Environment[] {
  const fold = (text: string) => text.toLocaleLowerCase('tr');
  const words = nameWords(wanted);
  const own = ownNameWords(environments);
  const readings: ((env: Environment, index: number) => boolean)[] = [
    (env) => fold(env.name) === wanted,
    // "mağaza test ortamı" is "mağaza test", not every environment with "mağaza" in its name.
    (env) => {
      const named = nameWords(env.name);
      return (
        words.length > 0 &&
        named.length === words.length &&
        named.every((word) => words.includes(word))
      );
    },
    (env) =>
      env.kind === wanted ||
      fold(env.name)
        .split(/[\s_-]+/)
        .includes(wanted),
    (env) => environmentHosts(env).some((host) => namesHost(wanted, host)),
    (env) => environmentsByHost(wanted, [env]).length > 0,
  ];
  if (words.length > 0)
    readings.push(
      (env) => words.every((word) => nameWords(env.name).includes(word)),
      // "yönetim paneli" fits the one environment that has "yönetim" in its name.
      (_env, index) => own[index]!.some((word) => words.includes(word)),
    );
  else {
    const kind = KIND_WORDS.find(([pattern]) => pattern.test(wanted))?.[1];
    if (kind !== undefined) readings.push((env) => env.kind === kind);
  }
  for (const reading of readings) {
    const found = environments.filter(reading);
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * The registered environment the test runs on. The name the user gave decides; when it fits
 * several, or none was given, the environment whose own address (or its live form) the issue
 * names, then the only one that is not production. Never an address from the issue, never
 * production unless the user named it. What stays open is the agent's choice among `candidates`
 * (K-428), each with its registered address and write permission: Studio's own record of what
 * the user registered (and so approved).
 */
export function matchEnvironment(
  requested: string | null,
  environments: readonly Environment[],
  issueText = '',
): JiraEnvironmentMatch {
  const candidatesOf = (list: readonly Environment[]) =>
    list.map((env) => ({
      id: env.id,
      name: env.name,
      kind: env.kind,
      baseUrl: env.baseUrl,
      allowWrites: env.allowWrites && env.kind !== 'production',
    }));
  const wanted = requested?.trim().toLocaleLowerCase('tr') ?? '';
  const asked = wanted === '' ? null : requested;
  const matches = asked === null ? [...environments] : namedBy(wanted, environments);
  const resolved = (
    env: Environment,
    basis: NonNullable<JiraEnvironmentMatch['basis']>,
  ): JiraEnvironmentMatch => ({
    status: 'resolved',
    requested: asked,
    basis,
    environmentId: env.id,
    candidates: candidatesOf(environments),
  });
  if (asked !== null && matches.length === 1) return resolved(matches[0]!, 'named');
  const inIssue = issueText === '' ? [] : environmentsByHost(issueText, matches);
  if (inIssue.length === 1) return resolved(inIssue[0]!, 'issue');
  const usable = matches.filter((env) => env.kind !== 'production');
  if (usable.length === 1) return resolved(usable[0]!, 'only');
  return {
    status: asked === null ? 'not_requested' : matches.length > 1 ? 'ambiguous' : 'none',
    requested: asked,
    environmentId: null,
    candidates: candidatesOf(matches.length > 0 ? matches : environments),
  };
}

/* -------------------------------------------------------------- questions */

// `\b` knows only ASCII letters: with it "hızlı", "çalışmalı" and "şifre" never matched.
const ACCOUNT_HINT =
  /(?<!\p{L})(giriş|oturum aç|login|log in|sign in|hesap|account|kullanıcı rol|role|admin|yönetici|yetki|permission|parola|şifre|password)/iu;
const VAGUE =
  /(?<!\p{L})(hızlı|hızlıca|kolay|kolayca|uygun|düzgün|kullanıcı dostu|makul|yeterli|gibi|vb\.?|etc\.?|fast|quickly|easy|easily|appropriate|user[- ]friendly|reasonable|properly|should work|çalışmalı)(?!\p{L})/iu;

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

/** Nothing in the issue says what should happen: a title of a word or two and nothing else. */
export function nothingToDerive(
  issue: Pick<JiraIssue, 'summary' | 'description' | 'counts' | 'parent' | 'customFields'>,
): boolean {
  const words = issue.summary.match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  return (
    words.length < 3 &&
    issue.description.trim() === '' &&
    issue.counts.attachments + issue.counts.subtasks + issue.counts.links === 0 &&
    issue.parent === null &&
    issue.customFields.length === 0
  );
}

/** Criteria whose expected result cannot be measured as written; the agent sets the threshold. */
export function vagueCriteria(criteria: readonly JiraCriterion[]): { id: string; word: string }[] {
  const out: { id: string; word: string }[] = [];
  for (const criterion of criteria.slice(0, 50)) {
    const vague = VAGUE.exec(criterion.text);
    if (vague) out.push({ id: criterion.id, word: vague[0] });
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * What only the user can answer (K-428): the owner's rule is that a gap the system can close is
 * closed, not asked.
 * - environment: the user named one that is not registered, or none but production is;
 * - expected behaviour: the issue holds nothing to derive a criterion from;
 * - account: the test needs one and the chosen environment's vault is empty.
 * `withheld` (`local_only`): the agent does not see the issue, so it can neither choose nor
 * derive; there every gap stays a question.
 */
export function serverQuestions(input: {
  issue: Pick<JiraIssue, 'summary' | 'description' | 'counts' | 'parent' | 'customFields'>;
  criteria: readonly JiraCriterion[];
  environment: JiraEnvironmentMatch;
  mappedFieldNames: readonly string[];
  /** Names in the chosen environment's vault; null: no environment is chosen yet. */
  vaultNames: readonly string[] | null;
  withheld: boolean;
}): JiraOpenQuestion[] {
  const { issue, withheld } = input;
  const out: JiraOpenQuestion[] = [];
  const env = input.environment;
  const choosable = env.candidates.some((candidate) => candidate.kind !== 'production');
  if (env.status !== 'resolved' && (withheld || env.status === 'none' || !choosable)) {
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
  if (input.criteria.length === 0 && (withheld || nothingToDerive(issue)))
    out.push(
      q(
        'expected_behaviour',
        withheld
          ? `Kayıtta kabul kriteri bulunamadı (${input.mappedFieldNames.length > 0 ? `eşlenen alan: ${input.mappedFieldNames.join(', ')}; ` : ''}açıklamada "Kabul kriterleri" bölümü yok). Beklenen davranış nedir?`
          : 'Kayıtta kısa bir başlıktan başka bilgi yok: açıklama, ek, alt iş ya da bağlı kayıt bulunamadı. Beklenen davranış nedir?',
        null,
      ),
    );
  const corpus = [issue.summary, issue.description, ...input.criteria.map((c) => c.text)].join(
    '\n',
  );
  if (input.vaultNames?.length === 0 && ACCOUNT_HINT.test(corpus))
    out.push(
      q(
        'account',
        'Seçilen ortamın kasasında test hesabı yok. Testte hangi hesap / rol kullanılacak? Parola sohbete yazılmaz; koşu sırasında gizli girdi olarak istenir.',
        null,
      ),
    );
  if (withheld)
    for (const { id, word } of vagueCriteria(input.criteria))
      out.push(
        q(
          'ambiguity',
          `Kriter ölçülebilir değil ("${word}"): gözlemlenebilir beklenen sonuç ve eşik nedir?`,
          id,
          [
            {
              source: 'criterion',
              ref: id,
              excerpt: input.criteria.find((c) => c.id === id)!.text.slice(0, 600),
            },
          ],
        ),
      );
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
 * either changes a number of it or says it changed. A rule, not a judgement. K-428: the agent
 * does not ask which one holds: it measures what the application does and the report shows both
 * sources. The user may still decide.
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
          'Bir yorum bu kriterle çelişiyor olabilir. Test uygulamanın ne yaptığını ölçer ve farkı raporda gösterir. Hangisinin geçerli olduğunu biliyorsan yaz.',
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

/**
 * K-428: the criteria with their ids, for `bin/jira-oku`. The ids are Studio's own: an expert
 * that does not see them cannot say which criterion a test covers, and the report then shows
 * every criterion as untested.
 */
export function criteriaSection(
  explicit: readonly JiraCriterion[],
  derived: readonly JiraCriterion[],
): string[] {
  if (explicit.length === 0 && derived.length === 0) return [];
  const list = (title: string, items: readonly JiraCriterion[]): string[] =>
    items.length === 0
      ? []
      : ['', title, ...items.map((c) => `- ${c.id}: ${c.text.replace(/\s+/g, ' ').trim()}`)];
  return [
    '## Kriter kimlikleri',
    'Kapsadığı kriterin kimliğini teste yaz (`run.case` `requirementIds` ya da `sonuc.json` senaryosunda `kriterler`): rapor kriteri teste böyle bağlar. Bu liste kapsamı daraltmaz.',
    ...list('Kayıttaki kabul kriterleri:', explicit),
    ...list('Ajan çıkarımı (kayıtta yazmıyor):', derived),
    '',
  ];
}
