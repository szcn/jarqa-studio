import type {
  ReportAssertion,
  ReportCase,
  ReportEvidence,
  ReportStep,
  RunReport,
} from '@studio/contracts';
import { createContext, useContext } from 'react';

/**
 * The report's records by id. The server sends cases, steps, assertions and evidence as flat
 * lists and everything else (traceability, sections, failures, attempts, warnings) refers to
 * them by id; this resolves those references. It resolves, it does not decide: an id that is
 * not among the report's records stays unresolved (`undefined`) and is shown as such.
 */
export interface ReportLookup {
  runId: string;
  case(id: string | null): ReportCase | undefined;
  step(id: string | null): ReportStep | undefined;
  assertion(id: string | null): ReportAssertion | undefined;
  evidence(id: string | null): ReportEvidence | undefined;
}

const byId = <T extends { id: string }>(items: readonly T[]) => {
  const map = new Map(items.map((item) => [item.id, item]));
  return (id: string | null) => (id === null ? undefined : map.get(id));
};

export function reportLookup(report: RunReport): ReportLookup {
  return {
    runId: report.run.id,
    case: byId(report.cases),
    step: byId(report.steps),
    assertion: byId(report.assertions),
    evidence: byId(report.evidence),
  };
}

/** Every id resolved, in the given order; the ones without a record are left out. */
export const resolved = <T>(ids: readonly string[], find: (id: string) => T | undefined): T[] =>
  ids.map(find).filter((item): item is T => item !== undefined);

export const ReportLookupContext = createContext<ReportLookup | null>(null);

/** The lookup of the report being shown. Only for components below the report page. */
export function useReportLookup(): ReportLookup {
  const lookup = useContext(ReportLookupContext);
  if (lookup === null) throw new Error('useReportLookup outside a report');
  return lookup;
}
