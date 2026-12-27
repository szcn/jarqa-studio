import { Id, type WorkspacePanel } from '@studio/contracts';

/**
 * The identifiers a report's evidence link carries, from the report to the preview, to the run
 * screen and to a rerun (FAZ 6 kabul 6). All of them are the SERVER's ids, never made up here.
 */
export interface ReportEvidenceTarget {
  runId: string;
  evidenceId: string;
  /** The test the evidence belongs to; null when the record is not tied to a test. */
  caseId: string | null;
  /** The step that produced it; null when the record is not tied to a step. */
  stepId: string | null;
}

/** The workspace target of the run screen's evidence viewer (FAZ 4/5) for these ids. */
export function evidencePanelTarget(target: ReportEvidenceTarget): WorkspacePanel['target'] {
  const out: WorkspacePanel['target'] = { runId: target.runId, evidenceId: target.evidenceId };
  if (target.caseId !== null) out.caseId = target.caseId;
  if (target.stepId !== null) out.stepId = target.stepId;
  return out;
}

/**
 * The ids as the fragment of the run screen's address (`/runs/<run>#evidence=…&case=…&step=…`):
 * the address a user lands on, copies or records names the evidence, the test and the step.
 */
export function evidenceHash(target: ReportEvidenceTarget): string {
  const params = new URLSearchParams({ evidence: target.evidenceId });
  if (target.caseId !== null) params.set('case', target.caseId);
  if (target.stepId !== null) params.set('step', target.stepId);
  return params.toString();
}

/** The reverse of `evidenceHash` (with or without the leading `#`); null without an evidence id. */
export function parseEvidenceHash(hash: string, runId: string): ReportEvidenceTarget | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  // The fragment is typed by anyone: only values that can be ids (contract `Id`) are taken.
  const id = (name: string) => {
    const value = params.get(name);
    return value !== null && Id.safeParse(value).success ? value : null;
  };
  const evidenceId = id('evidence');
  if (evidenceId === null) return null;
  return { runId, evidenceId, caseId: id('case'), stepId: id('step') };
}
