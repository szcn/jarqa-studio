import type { ReportCase, ReportEvidence, ReportStep } from '@studio/contracts';
import { createContext, useContext, type ReactNode } from 'react';
import type { ReportEvidenceTarget } from './target';

export type CaseName = Pick<ReportCase, 'id' | 'index' | 'title'>;
export type StepName = Pick<ReportStep, 'id' | 'index' | 'title'>;

export interface ReportEvidenceContextValue {
  runId: string;
  record(evidenceId: string): ReportEvidence | undefined;
  caseOf(caseId: string | null): CaseName | undefined;
  stepOf(stepId: string | null): StepName | undefined;
  /** The preview that is open, or null. */
  current: ReportEvidenceTarget | null;
  open(target: ReportEvidenceTarget): void;
  close(): void;
  actions: ((target: ReportEvidenceTarget) => ReactNode) | undefined;
}

export const ReportEvidenceContext = createContext<ReportEvidenceContextValue | null>(null);

/** The report's evidence preview, or null outside a `ReportEvidenceProvider`. */
export const useReportEvidence = (): ReportEvidenceContextValue | null =>
  useContext(ReportEvidenceContext);
