/**
 * Deterministic test scope and risk of one Jira read (`docs/JIRA.md` "Kural tabanlı analiz",
 * K-121). Pure: no model, no network, no clock; the same read and context give the same answer.
 * Works on the sanitised read only, so it never sees more than the user can.
 */
import type {
  JiraCriterion,
  JiraIssueAnalysis,
  JiraIssueRead,
  JiraOpenQuestion,
  JiraOpenQuestionKind,
  JiraRiskAssessment,
  JiraRiskFactorCode,
  JiraRiskLevel,
  JiraScopeSource,
  JiraTestScope,
  JiraTestScopeItem,
} from '@studio/contracts';

export interface AnalysisContext {
  /** The agent's stored suggestions and assumptions for this issue in the conversation. */
  proposals?: readonly JiraCriterion[] | undefined;
  /** Every open question known for the focus: the read's, the agent's, comment conflicts. */
  questions?: readonly JiraOpenQuestion[] | undefined;
}

const SCOPE_ITEMS_MAX = 200;
const BASIS_MAX = 50;
const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;
const fold = (text: string): string => text.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();

/* ------------------------------------------------------------- out of scope */

/**
 * "Kapsam dışı", "kapsamı dışında", "kapsamının dışındadır", "kapsamda değil", "kapsama dahil
 * değil", "out of scope", "not in scope", "scope exclusion(s)".
 */
const OUT_OF_SCOPE =
  /(kapsam(?:ı|ının)?\s+dışı(?:nda(?:dır)?)?|kapsamda\s+değil(?:dir)?|kapsama\s+dahil\s+değil(?:dir)?|out[\s-]+of[\s-]+scope|not\s+in\s+scope|scope\s+exclusions?)/iu;
/** "… kapsam dışında değil": the negation says it IS in scope. */
const NEGATED = /dışı\S{0,6}\s+değil/iu;
/** A line that is only the heading of an out-of-scope section (an optional colon). */
const OUT_OF_SCOPE_HEADING = new RegExp(
  `^\\s*(?:#{1,6}\\s*)?(?:${OUT_OF_SCOPE.source})(?:\\s+(?:kalanlar|items))?\\s*:?\\s*$`,
  'iu',
);

/** Does the text say that something is out of scope (and not "not out of scope")? */
export function saysOutOfScope(text: string): boolean {
  return OUT_OF_SCOPE.test(text) && !NEGATED.test(text);
}
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,3}[.)])\s+(.+)$/u;

/**
 * Out-of-scope statements of the description: the items of a section headed "Kapsam dışı" /
 * "Out of scope" (until a blank line or a non-list line), and any other line that says it (the
 * part after a colon if there is one, else the line).
 */
export function outOfScopeStatements(description: string): string[] {
  const out: string[] = [];
  const lines = description.split('\n').slice(0, 2000);
  let inSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (OUT_OF_SCOPE_HEADING.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      const item = LIST_ITEM.exec(line);
      if (item) {
        out.push(item[1]!.trim());
        continue;
      }
      inSection = false;
    }
    if (line === '' || !saysOutOfScope(line)) continue;
    const withoutMarker = (LIST_ITEM.exec(line)?.[1] ?? line).trim();
    const colon = withoutMarker.search(/:\s*\S/);
    const statement =
      colon >= 0 && OUT_OF_SCOPE.test(withoutMarker.slice(0, colon))
        ? withoutMarker.slice(colon + 1).trim()
        : withoutMarker;
    if (statement !== '') out.push(statement);
  }
  return [...new Set(out)].slice(0, SCOPE_ITEMS_MAX);
}

/* -------------------------------------------------------------------- scope */

function testScope(read: JiraIssueRead, context: AnalysisContext): JiraTestScope {
  const inScope: JiraTestScopeItem[] = [];
  const outOfScope: JiraTestScopeItem[] = [];
  const basis: JiraTestScope['basis'] = [];
  const fact = (source: JiraScopeSource, detail: string): void => {
    if (basis.length < BASIS_MAX) basis.push({ source, detail: clip(detail, 300) });
  };
  const proposals = (context.proposals ?? []).filter((c) => c.kind !== 'explicit');
  const criteria = [...read.criteria, ...proposals];
  // A criterion that itself says "out of scope" is a scope boundary, not something to test.
  for (const criterion of criteria) {
    const item: JiraTestScopeItem = {
      source: 'criterion',
      ref: criterion.id,
      text: clip(criterion.text, 500),
      criterionIds: [criterion.id],
    };
    (saysOutOfScope(criterion.text) ? outOfScope : inScope).push(item);
  }
  for (const component of read.issue.components) {
    const name = fold(component);
    inScope.push({
      source: 'component',
      ref: clip(component, 255),
      text: clip(component, 500),
      criterionIds:
        name.length >= 3
          ? read.criteria.filter((c) => fold(c.text).includes(name)).map((c) => c.id)
          : [],
    });
  }
  for (const statement of outOfScopeStatements(read.issue.description))
    outOfScope.push({
      source: 'description',
      ref: 'description',
      text: clip(statement, 500),
      criterionIds: [],
    });

  const explicit = read.criteria.length;
  fact(
    'criterion',
    explicit > 0
      ? `${explicit} açık kabul kriteri (${[...new Set(read.criteria.map((c) => c.sourceLabel))].join(', ')}).`
      : 'Kayıtta açık kabul kriteri yok.',
  );
  if (proposals.length > 0)
    fact('criterion', `${proposals.length} ajan çıkarımı / varsayım (açık kriter değil).`);
  if (read.issue.components.length > 0)
    fact('component', `Bileşenler: ${read.issue.components.join(', ')}.`);
  if (read.issue.issueType !== null) fact('issue_type', `Tür: ${read.issue.issueType}.`);
  if (read.issue.priority !== null) fact('priority', `Öncelik: ${read.issue.priority}.`);
  if (read.issue.labels.length > 0) fact('label', `Etiketler: ${read.issue.labels.join(', ')}.`);
  if (read.issue.fixVersions.length > 0)
    fact('fix_version', `Hedef sürüm: ${read.issue.fixVersions.join(', ')}.`);
  if (read.issue.counts.subtasks > 0)
    fact('subtask', `${read.issue.counts.subtasks} alt iş (içerikleri okunmadı).`);
  if (read.issue.counts.links > 0)
    fact('link', `${read.issue.counts.links} bağlı kayıt (içerikleri okunmadı).`);
  if (read.issue.counts.attachments > 0)
    fact('attachment', `${read.issue.counts.attachments} ek (yalnız üst veri).`);
  const questions = context.questions ?? read.questions;
  if (questions.length > 0)
    fact(
      'question',
      `${questions.length} açık soru (${[...new Set(questions.map((q) => q.kind))].join(', ')}).`,
    );
  const fromDescription = outOfScope.filter((item) => item.source === 'description').length;
  if (fromDescription > 0)
    fact('description', `Açıklamada ${fromDescription} kapsam dışı ifadesi.`);
  return {
    inScope: inScope.slice(0, SCOPE_ITEMS_MAX),
    outOfScope: outOfScope.slice(0, SCOPE_ITEMS_MAX),
    basis,
  };
}

/* --------------------------------------------------------------------- risk */

/** Risk level thresholds on the summed weights (capped at 100). */
export const RISK_THRESHOLDS = { medium: 25, high: 50 } as const;

const PRIORITY_TOP =
  /^(highest|blocker|critical|urgent|p0|p1|en yüksek|engelleyici|kritik|acil|çok yüksek)$/iu;
const PRIORITY_HIGH = /^(high|major|p2|yüksek|önemli)$/iu;
const BUG_TYPE = /^(bug|defect|incident|hata|kusur|olay|arıza)$/iu;

/** Weight of an open question by kind; a conflict weighs most (two sources disagree). */
const QUESTION_WEIGHT: Record<JiraOpenQuestionKind, number> = {
  conflict: 10,
  expected_behaviour: 5,
  environment: 5,
  ambiguity: 5,
  account: 3,
  other: 3,
};
const QUESTIONS_CAP = 25;

function countWeight(n: number): number {
  if (n >= 6) return 15;
  if (n >= 3) return 10;
  return n >= 1 ? 5 : 0;
}

function levelOf(total: number): JiraRiskLevel {
  if (total >= RISK_THRESHOLDS.high) return 'high';
  return total >= RISK_THRESHOLDS.medium ? 'medium' : 'low';
}

function riskOf(read: JiraIssueRead, context: AnalysisContext): JiraRiskAssessment {
  const factors: JiraRiskAssessment['factors'] = [];
  const add = (code: JiraRiskFactorCode, weight: number, detail: string): void => {
    if (weight > 0) factors.push({ code, weight, detail: clip(detail, 300) });
  };
  const explicit = read.criteria.length;
  add(
    'missing_criteria',
    explicit === 0 ? 30 : 0,
    'Açık kabul kriteri yok: beklenen davranış kayıttan çıkmıyor.',
  );
  add(
    'criteria_count',
    explicit >= 15 ? 15 : explicit >= 8 ? 10 : 0,
    `${explicit} açık kabul kriteri: geniş kapsam.`,
  );
  const priority = read.issue.priority?.trim() ?? '';
  add(
    'priority',
    PRIORITY_TOP.test(priority) ? 20 : PRIORITY_HIGH.test(priority) ? 10 : 0,
    `Öncelik: ${priority}.`,
  );
  const type = read.issue.issueType?.trim() ?? '';
  add('issue_type', BUG_TYPE.test(type) ? 10 : 0, `Tür: ${type} (hata düzeltmesi).`);
  const components = read.issue.components.length;
  add('components', components >= 3 ? 10 : 0, `${components} bileşene dokunuyor.`);
  add(
    'linked_issues',
    countWeight(read.issue.counts.links),
    `${read.issue.counts.links} bağlı kayıt.`,
  );
  add('subtasks', countWeight(read.issue.counts.subtasks), `${read.issue.counts.subtasks} alt iş.`);
  const questions = (context.questions ?? read.questions).filter(
    // "No criteria → what is expected?" is already the missing_criteria factor.
    (q) => !(explicit === 0 && q.kind === 'expected_behaviour' && q.criterionId === null),
  );
  const byKind = new Map<JiraOpenQuestionKind, number>();
  for (const q of questions) byKind.set(q.kind, (byKind.get(q.kind) ?? 0) + 1);
  const questionWeight = Math.min(
    QUESTIONS_CAP,
    [...byKind].reduce((sum, [kind, n]) => sum + QUESTION_WEIGHT[kind] * n, 0),
  );
  add(
    'open_questions',
    questionWeight,
    `${questions.length} açık soru: ${[...byKind].map(([kind, n]) => `${kind} ${n}`).join(', ')}.`,
  );
  factors.sort((a, b) => b.weight - a.weight || a.code.localeCompare(b.code));
  const total = Math.min(
    100,
    factors.reduce((sum, factor) => sum + factor.weight, 0),
  );
  return { level: levelOf(total), factors };
}

/** Sum of the factor weights (capped at 100): the number the level comes from. */
export function riskScore(risk: JiraRiskAssessment): number {
  return Math.min(
    100,
    risk.factors.reduce((sum, factor) => sum + factor.weight, 0),
  );
}

export function analyzeIssue(
  read: JiraIssueRead,
  context: AnalysisContext = {},
): JiraIssueAnalysis {
  return { readId: read.id, scope: testScope(read, context), risk: riskOf(read, context) };
}
