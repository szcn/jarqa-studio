/**
 * Comparison of two runs (`docs/REPORTS.md`, "Karşılaştırma"). Pure. Cases are matched by a
 * stable key: the source case id when one run is a rerun of the other (directly or through
 * reruns of reruns: `RerunLineage`), otherwise the normalized title plus kind and technique. Only `passed` and `failed` are comparable results.
 */
import type {
  ComparisonClass,
  ComparisonSide,
  ReportCase,
  RunComparison,
  RunReport,
} from '@studio/contracts';
import { RESULT_LABEL } from './strings.ts';
import { foldText } from './store.ts';

function side(report: RunReport, item: ReportCase): ComparisonSide {
  const failed = report.assertions
    .filter((a) => a.caseId === item.id && a.source === 'deterministic' && a.status === 'failed')
    .map((a) => a.id);
  return {
    caseId: item.id,
    index: item.index,
    title: item.title,
    kind: item.kind,
    technique: item.technique,
    result: item.result,
    resultReason: item.resultReason,
    category: item.category,
    failedAssertionIds: failed,
    evidenceIds: item.evidenceIds,
    evidence: item.evidenceIds.flatMap((id) => {
      const found = report.evidence.find((e) => e.id === id);
      return found ? [{ evidenceId: id, kind: found.type, title: found.title }] : [];
    }),
  };
}

const titleKey = (item: ReportCase): string =>
  `${foldText(item.title).trim()}|${item.kind}|${item.technique}`;

function classify(
  base: ComparisonSide | null,
  target: ComparisonSide | null,
): { classification: ComparisonClass; reason: string | null } {
  const no = (reason: string): { classification: ComparisonClass; reason: string } => ({
    classification: 'not_comparable',
    reason,
  });
  if (base === null) return no('Test yalnız ikinci koşuda var.');
  if (target === null) return no('Test yalnız ilk koşuda var.');
  for (const [which, item] of [
    ['İlk', base],
    ['İkinci', target],
  ] as const) {
    if (item.category === 'test_error')
      return no(`${which} koşuda test geri çekildi (test tanımı hatalıydı).`);
    if (item.result === null) return no(`${which} koşuda test kapanmadı.`);
    if (item.result !== 'passed' && item.result !== 'failed')
      return no(
        `${which} koşuda sonuç "${RESULT_LABEL[item.result]}": geçti/başarısız değil, karşılaştırılamaz.`,
      );
  }
  if (base.result === 'passed')
    return target.result === 'passed'
      ? { classification: 'unchanged_pass', reason: null }
      : { classification: 'new_failure', reason: null };
  return target.result === 'passed'
    ? { classification: 'fixed', reason: null }
    : { classification: 'unchanged_fail', reason: null };
}

/**
 * One run descends from the other through reruns (a rerun of a rerun of …): which is which,
 * and for each case of the descendant the case of the ancestor it repeats (null: none), found
 * by following `sourceCaseId` back through the generations in between.
 */
export interface RerunLineage {
  ancestorRunId: string;
  descendantRunId: string;
  ancestorCaseOf: ReadonlyMap<string, string | null>;
}

/**
 * `base` is the earlier reference, `target` the run compared against it. `lineage` is given
 * when one descends from the other over more than one generation; a direct rerun needs none
 * (its cases name their source case).
 */
export function compareReports(
  base: RunReport,
  target: RunReport,
  lineage?: RerunLineage,
): RunComparison {
  const chained =
    lineage !== undefined &&
    ((lineage.ancestorRunId === base.run.id && lineage.descendantRunId === target.run.id) ||
      (lineage.ancestorRunId === target.run.id && lineage.descendantRunId === base.run.id));
  const targetIsRerun =
    target.run.rerunOf === base.run.id || (chained && lineage.descendantRunId === target.run.id);
  const baseIsRerun =
    base.run.rerunOf === target.run.id || (chained && lineage.descendantRunId === base.run.id);
  const related = targetIsRerun || baseIsRerun;
  const items: RunComparison['items'] = [];

  if (related) {
    // The rerun's cases name the source case they repeat (across generations: the lineage).
    const [source, rerun] = targetIsRerun ? [base, target] : [target, base];
    const sourceOf = (item: ReportCase): string | null =>
      chained && rerun.run.rerunOf !== source.run.id
        ? (lineage.ancestorCaseOf.get(item.id) ?? null)
        : item.sourceCaseId;
    const repeated = new Map<string, ReportCase>();
    const extra: ReportCase[] = [];
    for (const item of rerun.cases) {
      const from = sourceOf(item);
      if (from !== null && !repeated.has(from)) repeated.set(from, item);
      else extra.push(item);
    }
    for (const original of source.cases) {
      const again = repeated.get(original.id) ?? null;
      const sourceSide = side(source, original);
      const rerunSide = again ? side(rerun, again) : null;
      const baseSide = targetIsRerun ? sourceSide : rerunSide;
      const targetSide = targetIsRerun ? rerunSide : sourceSide;
      const verdict =
        again === null
          ? {
              classification: 'not_comparable' as const,
              reason: 'Test yeniden koşuya alınmadı.',
            }
          : classify(baseSide, targetSide);
      items.push({ key: original.id, ...verdict, base: baseSide, target: targetSide });
    }
    for (const item of extra) {
      const rerunSide = side(rerun, item);
      items.push({
        key: item.id,
        classification: 'not_comparable',
        reason: 'Testin kaynak koşuda karşılığı yok.',
        base: targetIsRerun ? null : rerunSide,
        target: targetIsRerun ? rerunSide : null,
      });
    }
  } else {
    const count = (report: RunReport): Map<string, number> => {
      const map = new Map<string, number>();
      for (const item of report.cases) map.set(titleKey(item), (map.get(titleKey(item)) ?? 0) + 1);
      return map;
    };
    const baseCount = count(base);
    const targetCount = count(target);
    const targetByKey = new Map(target.cases.map((item) => [titleKey(item), item]));
    const seen = new Set<string>();
    for (const item of base.cases) {
      const key = titleKey(item);
      const ambiguous = (baseCount.get(key) ?? 0) > 1 || (targetCount.get(key) ?? 0) > 1;
      const other = ambiguous ? undefined : targetByKey.get(key);
      if (other) seen.add(other.id);
      const baseSide = side(base, item);
      const targetSide = other ? side(target, other) : null;
      items.push({
        key: ambiguous ? `${key}#${item.id}` : key,
        ...(ambiguous
          ? {
              classification: 'not_comparable' as const,
              reason: 'Aynı ad ve teknikle birden çok test var; eşleştirilemedi.',
            }
          : classify(baseSide, targetSide)),
        base: baseSide,
        target: targetSide,
      });
    }
    for (const item of target.cases) {
      if (seen.has(item.id)) continue;
      const key = titleKey(item);
      const ambiguous = (baseCount.get(key) ?? 0) > 1 || (targetCount.get(key) ?? 0) > 1;
      items.push({
        key: ambiguous ? `${key}#${item.id}` : key,
        classification: 'not_comparable',
        reason: ambiguous
          ? 'Aynı ad ve teknikle birden çok test var; eşleştirilemedi.'
          : 'Test yalnız ikinci koşuda var.',
        base: null,
        target: side(target, item),
      });
    }
  }

  const counts = {
    new_failure: 0,
    fixed: 0,
    unchanged_pass: 0,
    unchanged_fail: 0,
    not_comparable: 0,
  };
  for (const item of items) counts[item.classification] += 1;
  const head = (report: RunReport): RunComparison['base'] => ({
    runId: report.run.id,
    title: report.run.title,
    createdAt: report.run.createdAt,
    state: report.technical.state,
    verdict: report.verdict.overall,
    counts: report.counts,
  });
  return {
    base: head(base),
    target: head(target),
    relation: related ? 'rerun' : 'unrelated',
    matchedBy: related ? 'source_case' : 'title_technique',
    items,
    counts,
  };
}
