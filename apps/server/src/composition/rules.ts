/**
 * FAZ 8 §7 (K-247, K-253): the server's part of a composition, pure functions.
 *
 *  - Sources: the model names a rule's source (`RuleSourceInput`); the server resolves it into a
 *    `RuleProvenance` against what really exists (the skill at its current revision and workflow
 *    step, a knowledge label given in this conversation, a criterion of the focused Jira read).
 *    An unresolvable source is refused, never invented.
 *  - Duplicates: rules whose normalised text is the same are merged (`mergedFrom`, union of the
 *    sources, mandatory if any was).
 *  - Conflicts: the model's (checked) plus a deterministic safety net (same subject, different
 *    number; same subject, one negated). The suggested rule follows source priority; the user
 *    decides.
 *  - Quality: mandatory steps of the source skills kept, every rule sourced, conflicts resolved.
 */
import { roleOfInfo } from '../knowledge/roles.ts';
import type { KnowledgeRoleMeta } from '../knowledge/roles.ts';
import {
  knowledgeRolePriority,
  type CompositionKnowledgeRef,
  type CompositionQualityCheck,
  type ComposedRule,
  type KnowledgeSourceRole,
  type RuleConflict,
  type RuleProvenance,
  type RuleSourceInput,
} from '@studio/contracts';

/* ----------------------------------------------------------------- text */

/** Case, Turkish dotless i, markdown emphasis, punctuation and spacing folded. */
export function normalizeRule(text: string): string {
  return text
    .toLocaleLowerCase('tr')
    .replaceAll('ı', 'i')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[`*_>#]/g, ' ')
    .replace(/[^\p{L}\p{N}%.,<>=-]+/gu, ' ')
    .replace(/[.,]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NEGATION_WORDS = new Set([
  'degil',
  'yok',
  'asla',
  'hicbir',
  'hic',
  'olmaz',
  'not',
  'never',
  'no',
  'cannot',
  'without',
]);
/** Turkish negated verb endings: eklenmemeli, yapılmaz, gösterilmez, edilmemelidir … */
const NEGATED_SUFFIX = /(mamal|memel|mamas|memes|mayac|meyec|maz|mez|mamak|memek)[a-z]*$/;
const STOP = new Set([
  've',
  'ile',
  'icin',
  'bir',
  'bu',
  'su',
  'the',
  'and',
  'for',
  'with',
  'veya',
  'ya',
  'da',
  'de',
]);

interface Shape {
  stems: Set<string>;
  numbers: string[];
  negated: boolean;
}

function shapeOf(text: string): Shape {
  const words = normalizeRule(text).split(' ').filter(Boolean);
  const stems = new Set<string>();
  const numbers: string[] = [];
  let negated = false;
  for (const word of words) {
    if (/^\d+(?:[.,]\d+)?%?$/.test(word)) {
      numbers.push(word.replace(',', '.'));
      continue;
    }
    if (NEGATION_WORDS.has(word)) {
      negated = true;
      continue;
    }
    if (word.length >= 5 && NEGATED_SUFFIX.test(word)) negated = true;
    if (word.length < 3 || STOP.has(word)) continue;
    stems.add(word.slice(0, 5));
  }
  return { stems, numbers: numbers.sort(), negated };
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const item of a) if (b.has(item)) both += 1;
  return both / (a.size + b.size - both);
}

/** Two rules that talk about the same thing (stem overlap). */
export const SAME_SUBJECT = 0.6;

/**
 * #422 (K-289): whether `next` only rewords `rule`: the same subject (stem overlap), the same
 * numbers and the same polarity. A mandatory rule may be reworded, never turned into another rule
 * or relaxed ("en az 2" → "en az 1", "doğrulanır" → "doğrulanmaz").
 */
export function isRewording(rule: string, next: string): boolean {
  const x = shapeOf(rule);
  const y = shapeOf(next);
  return (
    jaccard(x.stems, y.stems) >= SAME_SUBJECT &&
    x.numbers.join(' ') === y.numbers.join(' ') &&
    x.negated === y.negated
  );
}

/**
 * The deterministic conflict check of two rule texts: null, or the kind. Only a safety net
 * under the model's own conflict list: the same subject with a different number is a
 * `value_mismatch`; the same subject where exactly one is negated is a `contradiction`.
 */
export function textConflict(a: string, b: string): 'value_mismatch' | 'contradiction' | null {
  const x = shapeOf(a);
  const y = shapeOf(b);
  if (jaccard(x.stems, y.stems) < SAME_SUBJECT) return null;
  if (x.numbers.length > 0 && y.numbers.length > 0 && x.numbers.join(' ') !== y.numbers.join(' '))
    return 'value_mismatch';
  if (x.negated !== y.negated) return 'contradiction';
  return null;
}

/* ---------------------------------------------------------------- sources */

/** What resolving a source can see. */
export interface SourceWorld {
  skill(name: string): {
    name: string;
    revision: number;
    steps: ReadonlyArray<{ index: number; required: boolean }>;
    workflowSectionId: string | null;
  } | null;
  /** A knowledge label given in this conversation (its role and verification). */
  knowledge(label: string): CompositionKnowledgeRef | null;
  /** The focused Jira read and its criterion ids; null without a focus. */
  jira(): { readId: string; criterionIds: readonly string[] } | null;
  agentId: string | null;
}

export function resolveSource(
  source: RuleSourceInput,
  world: SourceWorld,
): { ok: true; value: RuleProvenance } | { ok: false; reason: string } {
  switch (source.kind) {
    case 'skill': {
      const skill = world.skill(source.name);
      if (!skill) return { ok: false, reason: `"${source.name}" adında kullanılabilir skill yok` };
      const step =
        source.stepIndex === null
          ? null
          : (skill.steps.find((s) => s.index === source.stepIndex) ?? undefined);
      if (step === undefined)
        return {
          ok: false,
          reason: `"${source.name}" skill'inde ${source.stepIndex ?? '?'} numaralı iş akışı adımı yok (adımlar 0'dan sayılır)`,
        };
      return {
        ok: true,
        value: {
          kind: 'skill',
          name: skill.name,
          revision: skill.revision,
          stepIndex: step === null ? null : step.index,
          sectionId: step === null ? null : skill.workflowSectionId,
          required: step?.required ?? false,
        },
      };
    }
    case 'knowledge': {
      const ref = world.knowledge(source.label);
      if (!ref)
        return {
          ok: false,
          reason: `${source.label} bu konuşmada verilmiş bir bilgi kaynağı değil`,
        };
      return {
        ok: true,
        value: {
          kind: 'knowledge',
          label: ref.label,
          documentId: ref.documentId,
          role: ref.role,
          verification: ref.verification,
        },
      };
    }
    case 'jira': {
      const focus = world.jira();
      if (!focus) return { ok: false, reason: 'konuşmanın odak Jira kaydı yok' };
      if (!focus.criterionIds.includes(source.criterionId))
        return { ok: false, reason: `odak Jira okumasında "${source.criterionId}" kriteri yok` };
      return {
        ok: true,
        value: { kind: 'jira', readId: focus.readId, criterionId: source.criterionId },
      };
    }
    case 'user':
      return { ok: true, value: { kind: 'user', messageId: null } };
    case 'agent':
      return world.agentId === null
        ? { ok: false, reason: 'ajan kaynağı yalnız bir ajan çalıştırmasında verilebilir' }
        : { ok: true, value: { kind: 'agent', agentId: world.agentId } };
  }
}

/* ---------------------------------------------------------------- roles */

/**
 * A recalled document's role (§9, K-255): the role package D's gateway wrote, else D's rules
 * (`knowledgeRoleOf`) over the same fields, never the model's word. One reading for the
 * composition, the recall tools and the graph briefing (#358).
 */
export function roleOfDocument(
  doc: KnowledgeRoleMeta & { role?: KnowledgeSourceRole | undefined },
): KnowledgeSourceRole {
  return roleOfInfo(doc);
}

/**
 * K-253: one source scale over all kinds, on the §9 role order (smaller is stronger). A Jira
 * criterion is a current acceptance criterion; the user's own instruction ranks as an approved
 * rule; a library skill as a verified technical document; the model's own idea is an AI
 * suggestion.
 */
export function provenanceRank(source: RuleProvenance): number {
  switch (source.kind) {
    case 'jira':
      return knowledgeRolePriority('acceptance_criteria');
    case 'knowledge':
      return knowledgeRolePriority(source.role);
    case 'user':
      return knowledgeRolePriority('business_rule');
    case 'skill':
      return knowledgeRolePriority('technical_doc');
    case 'agent':
      return knowledgeRolePriority('ai_suggestion');
  }
}

export function ruleRank(rule: Pick<ComposedRule, 'provenance'>): number {
  return Math.min(...rule.provenance.map(provenanceRank));
}

/** The strongest rule of a conflict; null on a tie (the user decides without a hint). */
export function suggestedRule(rules: readonly ComposedRule[]): string | null {
  const ranked = rules.map((rule) => ({ id: rule.id, rank: ruleRank(rule) }));
  const best = Math.min(...ranked.map((r) => r.rank));
  const top = ranked.filter((r) => r.rank === best);
  return top.length === 1 ? top[0]!.id : null;
}

/* ---------------------------------------------------------------- merging */

const provenanceKey = (p: RuleProvenance): string => JSON.stringify(p);

/**
 * Merges rules whose normalised text is the same into the first of them. Returns the rules and
 * where each removed id went (conflicts and marks are re-pointed).
 */
export function mergeDuplicates(rules: readonly ComposedRule[]): {
  rules: ComposedRule[];
  movedTo: Map<string, string>;
} {
  const byText = new Map<string, ComposedRule>();
  const out: ComposedRule[] = [];
  const movedTo = new Map<string, string>();
  for (const rule of rules) {
    const key = normalizeRule(rule.text);
    const kept = byText.get(key);
    if (!kept) {
      const copy = { ...rule, provenance: [...rule.provenance], mergedFrom: [...rule.mergedFrom] };
      byText.set(key, copy);
      out.push(copy);
      continue;
    }
    const seen = new Set(kept.provenance.map(provenanceKey));
    for (const source of rule.provenance)
      if (!seen.has(provenanceKey(source)) && kept.provenance.length < 20) {
        kept.provenance.push(source);
        seen.add(provenanceKey(source));
      }
    kept.mandatory ||= rule.mandatory;
    kept.mergedFrom = [...new Set([...kept.mergedFrom, rule.id, ...rule.mergedFrom])].slice(0, 20);
    movedTo.set(rule.id, kept.id);
  }
  return { rules: out, movedTo };
}

/* -------------------------------------------------------------- conflicts */

export interface ConflictInput {
  id?: string | undefined;
  ruleIds: readonly string[];
  kind: RuleConflict['kind'];
  summary: string;
}

/**
 * The composition's conflicts: the model's (re-pointed through merges, at least two distinct
 * existing rules) and the deterministic ones it did not list. Ids are `C1…` in order.
 */
export function buildConflicts(
  rules: readonly ComposedRule[],
  declared: readonly ConflictInput[],
  movedTo: ReadonlyMap<string, string>,
): { conflicts: RuleConflict[]; dropped: number } {
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const conflicts: RuleConflict[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  const add = (ruleIds: string[], kind: RuleConflict['kind'], summary: string): void => {
    const ids = [...new Set(ruleIds.map((id) => movedTo.get(id) ?? id))].filter((id) =>
      byId.has(id),
    );
    if (ids.length < 2) {
      dropped += 1;
      return;
    }
    const key = [...ids].sort().join(',');
    if (seen.has(key)) return;
    seen.add(key);
    conflicts.push({
      id: `C${conflicts.length + 1}`,
      ruleIds: ids.slice(0, 10),
      kind,
      summary: summary.slice(0, 400),
      suggestedRuleId: suggestedRule(ids.map((id) => byId.get(id)!)),
      resolution: { status: 'unresolved' },
    });
  };
  for (const conflict of declared) add([...conflict.ruleIds], conflict.kind, conflict.summary);
  const covered = (a: string, b: string): boolean =>
    conflicts.some((c) => c.ruleIds.includes(a) && c.ruleIds.includes(b));
  for (let i = 0; i < rules.length; i += 1)
    for (let j = i + 1; j < rules.length; j += 1) {
      const a = rules[i]!;
      const b = rules[j]!;
      if (covered(a.id, b.id) || conflicts.length >= 100) continue;
      const kind = textConflict(a.text, b.text);
      if (kind)
        add(
          [a.id, b.id],
          kind,
          kind === 'value_mismatch'
            ? `${a.id} ve ${b.id} aynı konuda farklı değer veriyor (sunucunun metin denetimi).`
            : `${a.id} ve ${b.id} aynı konuda biri olumlu, biri olumsuz (sunucunun metin denetimi).`,
        );
    }
  return { conflicts, dropped };
}

/** Rule ids of each conflict written back on the rules (`conflictIds`). */
export function linkConflicts(
  rules: ComposedRule[],
  conflicts: readonly RuleConflict[],
): ComposedRule[] {
  return rules.map((rule) => ({
    ...rule,
    conflictIds: conflicts
      .filter((c) => c.ruleIds.includes(rule.id))
      .map((c) => c.id)
      .slice(0, 20),
  }));
}

/* ---------------------------------------------------------------- quality */

export interface MandatorySource {
  name: string;
  revision: number;
  steps: ReadonlyArray<{ index: number; title: string; required: boolean }>;
}

/**
 * §7.9 the deterministic QA review, always against the draft's ACTUAL text (#422, K-289). A
 * required step of a source skill is preserved when a MANDATORY rule cites it (skill name + step
 * index) AND that rule's text is in the SKILL.md: a line deleted by hand (a direct draft `PUT`)
 * is a missing step, never a preserved one. `textMissing`: rules whose text the SKILL.md does not
 * carry (the model paraphrased or the user removed it by hand); `mandatory.missingRules` the
 * mandatory ones among them.
 */
export function qualityCheck(input: {
  rules: readonly ComposedRule[];
  conflicts: readonly RuleConflict[];
  sources: readonly MandatorySource[];
  draftValid: boolean;
  markdown: string;
}): { check: CompositionQualityCheck; textMissing: string[] } {
  const missing: CompositionQualityCheck['mandatory']['missing'] = [];
  const body = normalizeRule(input.markdown);
  const present = (rule: ComposedRule): boolean => body.includes(normalizeRule(rule.text));
  let total = 0;
  let lost = 0;
  for (const source of input.sources)
    for (const step of source.steps) {
      if (!step.required) continue;
      total += 1;
      const kept = input.rules.some(
        (rule) =>
          rule.mandatory &&
          present(rule) &&
          rule.provenance.some(
            (p) => p.kind === 'skill' && p.name === source.name && p.stepIndex === step.index,
          ),
      );
      if (kept) continue;
      lost += 1;
      if (missing.length < 50)
        missing.push({
          name: source.name,
          revision: source.revision,
          stepIndex: step.index,
          title: step.title.slice(0, 200),
        });
    }
  const textMissing = input.rules.filter((rule) => !present(rule)).map((rule) => rule.id);
  const missingRules = input.rules
    .filter((rule) => rule.mandatory && !present(rule))
    .map((rule) => rule.id)
    .slice(0, 200);
  const unsourced = input.rules.filter((rule) => rule.provenance.length === 0).length;
  const unresolved = input.conflicts.filter((c) => c.resolution.status === 'unresolved').length;
  return {
    check: {
      draftValid: input.draftValid,
      issueCount: lost + unsourced + unresolved + textMissing.length + (input.draftValid ? 0 : 1),
      mandatory: { total, preserved: total - lost, missing, missingRules },
      unsourcedRules: unsourced,
      unresolvedConflicts: unresolved,
      notApplicable: input.rules.filter((rule) => rule.applicability.status === 'not_applicable')
        .length,
    },
    textMissing,
  };
}
