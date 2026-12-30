import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { ReportVerdict } from '../reports/ReportVerdict';
import { runReport } from '../test/reports';
import { runCounts, testRun } from '../test/runs';
import { AgentVerdictNote, VerdictSourceLabel } from './parts';

const NOTES = 'Skill kararı: KOŞULLU — iki senaryo geçti, biri ortam yüzünden koşulamadı.';

const agentRun = testRun('run-1', {
  state: 'completed',
  result: 'inconclusive',
  verdictSource: 'agent',
  agentVerdict: { verdict: 'partial', notes: NOTES, evidenceRefs: ['out/ACR-1/rapor.md'] },
});

const wrap = (node: React.ReactNode) => render(<TooltipProvider>{node}</TooltipProvider>);

afterEach(cleanup);

describe('#504 verdict source', () => {
  it('names an agent’s own verdict apart from a verified one', () => {
    wrap(<VerdictSourceLabel run={agentRun} />);
    const label = screen.getByTestId('verdict-source');
    expect(label.getAttribute('data-source')).toBe('agent');
    expect(label.textContent).toBe('Ajan kararı (skill)');
    cleanup();

    wrap(
      <VerdictSourceLabel run={testRun('run-2', { result: 'passed', verdictSource: 'engine' })} />,
    );
    expect(screen.getByTestId('verdict-source').textContent).toBe(t('run.verdictSource.engine'));
    cleanup();

    // An old run (no source) with a result was derived by the server; no result, no label.
    wrap(<VerdictSourceLabel run={testRun('run-3', { result: 'failed' })} />);
    expect(screen.getByTestId('verdict-source').getAttribute('data-source')).toBe('engine');
    cleanup();
    wrap(<VerdictSourceLabel run={testRun('run-4', { result: null })} />);
    expect(screen.queryByTestId('verdict-source')).toBeNull();
  });

  it('shows the agent’s verdict, its notes and the evidence it named', () => {
    wrap(<AgentVerdictNote run={agentRun} />);
    const note = screen.getByTestId('agent-verdict');
    expect(note.getAttribute('data-verdict')).toBe('partial');
    expect(note.textContent).toContain(t('run.verdictSource.value.partial'));
    expect(screen.getByTestId('agent-verdict-notes').textContent).toBe(NOTES);
    expect(screen.getByTestId('agent-verdict-refs').textContent).toBe('out/ACR-1/rapor.md');
    cleanup();
    wrap(
      <AgentVerdictNote run={testRun('run-2', { result: 'passed', verdictSource: 'engine' })} />,
    );
    expect(screen.queryByTestId('agent-verdict')).toBeNull();
  });

  it('the report says the recorded result is the agent’s claim, not the server’s derivation', () => {
    wrap(
      <ReportVerdict
        report={runReport('run-1', {
          verdict: {
            result: 'inconclusive',
            source: 'agent',
            agent: { verdict: 'partial', notes: NOTES, evidenceRefs: [] },
          },
        })}
      />,
    );
    expect(screen.getByTestId('verdict-source').getAttribute('data-source')).toBe('agent');
    expect(screen.getByTestId('agent-verdict-notes').textContent).toBe(NOTES);
    expect(screen.getByTestId('report-verdict').textContent).toContain(t('run.resultHint.agent'));
    expect(screen.getByTestId('report-verdict').textContent).not.toContain(
      t('report.verdict.derived'),
    );
    cleanup();

    wrap(<ReportVerdict report={runReport('run-1')} />);
    expect(screen.getByTestId('verdict-source').getAttribute('data-source')).toBe('engine');
    expect(screen.getByTestId('report-verdict').textContent).toContain(t('report.verdict.derived'));
  });

  it('K-390 (item 12): a partial run with nothing failed is "Kısmen geçti"; the recorded result is not written', () => {
    const partial = (counts: Parameters<typeof runCounts>[0]) =>
      runReport('run-1', {
        verdict: {
          overall: 'inconclusive',
          label: 'Kısmen geçti',
          result: 'inconclusive',
          source: 'agent',
          agent: { verdict: 'partial', notes: NOTES, evidenceRefs: [] },
        },
        counts: runCounts(counts),
      });
    wrap(<ReportVerdict report={partial({ total: 2, passed: 1, blocked: 1 })} />);
    const decision = screen.getByTestId('report-decision');
    expect(decision.getAttribute('data-verdict')).toBe('inconclusive');
    expect(screen.getByTestId('report-verdict-overall').textContent).toBe('Kısmen geçti');
    expect(decision.textContent).not.toContain(t('report.verdict.recorded'));
    expect(decision.querySelector('[data-testid="run-result"]')).toBeNull();
    // Who decided is still said, and the agent's verdict carries the same name.
    expect(screen.getByTestId('verdict-source').getAttribute('data-source')).toBe('agent');
    expect(screen.getByTestId('agent-verdict').textContent).toContain('Kısmen geçti');
    expect(decision.textContent).not.toContain(t('run.result.inconclusive'));
    expect(decision.textContent).not.toContain(t('report.verdict.overall.inconclusive'));
    cleanup();

    // A failed test: as before, with the recorded result.
    wrap(<ReportVerdict report={partial({ total: 2, passed: 1, failed: 1 })} />);
    expect(screen.getByTestId('report-verdict-overall').textContent).toBe(
      t('report.verdict.overall.inconclusive'),
    );
    expect(screen.getByTestId('report-decision').textContent).toContain(
      t('report.verdict.recorded'),
    );
    expect(screen.getByTestId('run-result').textContent).toBe(t('run.result.inconclusive'));
    expect(screen.getByTestId('agent-verdict').textContent).toContain(
      t('run.verdictSource.value.partial'),
    );
  });
});
