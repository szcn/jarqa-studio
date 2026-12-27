import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../../api/client';
import { queryClient } from '../../../api/queries';
import { TooltipProvider } from '../../../ds';
import { t } from '../../../i18n';
import { composedRule, composedSkill } from '../../../test/composition';
import { createWorkspaceStore, WorkspaceStoreContext } from '../../store';
import { CompositionView, stageCodeText } from './CompositionView';
import { RuleApplicability } from './RuleApplicability';

/* FAZ 8 fix wave (#421, #422, #394): what main 2e3161d added to the composition record. */

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

function mountView(composition = composedSkill()) {
  render(
    <TooltipProvider>
      <WorkspaceStoreContext.Provider value={createWorkspaceStore()}>
        <CompositionView composition={composition} />
      </WorkspaceStoreContext.Provider>
    </TooltipProvider>,
  );
}

describe('composition: fix wave', () => {
  it('lists mandatory rules missing from the draft text and says each stage code in words', () => {
    const base = composedSkill();
    mountView(
      composedSkill('comp-1', {
        quality: {
          ...base.quality!,
          issueCount: 1,
          mandatory: { ...base.quality!.mandatory, missingRules: ['R1'] },
        },
        stages: [
          ...base.stages,
          {
            stage: 'qa_review',
            status: 'done',
            code: 'mandatory_rule_missing',
            count: 1,
            startedAt: null,
            finishedAt: null,
          },
        ],
      }),
    );
    const missing = screen.getByTestId('composition-missing-rules');
    expect(within(missing).getByText('R1')).toBeTruthy();
    expect(missing.textContent).toContain('Favoriye ekleme sonrası liste yenilenir.');
    const stage = screen
      .getByTestId('composition-stages')
      .querySelector('[data-stage="qa_review"]') as HTMLElement;
    expect(stage.dataset.code).toBe('mandatory_rule_missing');
    expect(stage.textContent).toContain(t('composition.stages.code.mandatory_rule_missing'));
    expect(stageCodeText('yeni_kod')).toBe(
      t('composition.stages.code.unknown', { code: 'yeni_kod' }),
    );
  });

  it('shows the agent’s proposed rules and why the composition waits', () => {
    mountView(
      composedSkill('comp-1', {
        proposed: {
          proposalId: 'prop-1',
          targetName: 'favoriler-gorev-skill',
          rules: [composedRule('R9', { text: 'Önerilen yeni kural.' })],
          conflicts: [],
          candidates: [],
        },
      }),
    );
    const proposed = screen.getByTestId('composition-proposed');
    expect(proposed.dataset.proposalId).toBe('prop-1');
    expect(proposed.textContent).toContain('Önerilen yeni kural.');
    expect(screen.getByTestId('composition-proposed-waiting').textContent).toBe(
      t('composition.proposed.waiting'),
    );
  });

  it('a mandatory rule is marked not applicable only with a reason; a refusal is said', async () => {
    const composition = composedSkill();
    const rule = composition.rules.find((item) => item.mandatory)!;
    const customize = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiClientError('api', 'R1 zorunlu bir kural', {
          status: 409,
          code: 'mandatory_rule_protected',
        }),
      )
      .mockResolvedValueOnce(composition);
    render(
      <TooltipProvider>
        <RuleApplicability composition={composition} rule={rule} api={{ customize }} />
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('rule-mark-not-applicable'));
    const form = screen.getByTestId('rule-not-applicable-form');
    expect(form.textContent).toContain(t('composition.notApplicable.reasonRequired'));
    await user.click(
      within(form).getByRole('button', { name: t('composition.notApplicable.submit') }),
    );
    expect(customize).not.toHaveBeenCalled();
    // I-UX #433: the form says it in Turkish, not the browser's validation bubble.
    expect((form as HTMLFormElement).noValidate).toBe(true);
    expect(screen.getByTestId('rule-customize-error').textContent).toBe(
      t('composition.notApplicable.needReason'),
    );

    await user.type(
      within(form).getByLabelText(t('composition.notApplicable.reason')),
      'Bu ortamda yok',
    );
    await user.click(
      within(form).getByRole('button', { name: t('composition.notApplicable.submit') }),
    );
    expect((await screen.findByTestId('rule-customize-error')).textContent).toContain(
      t('composition.notApplicable.protected'),
    );
    expect(customize).toHaveBeenCalledWith('comp-1', {
      ops: [{ op: 'mark_not_applicable', ruleId: rule.id, code: 'other', detail: '' }],
      reason: 'Bu ortamda yok',
      baseRevision: composition.revision,
    });
    await user.click(
      within(form).getByRole('button', { name: t('composition.notApplicable.submit') }),
    );
    await waitFor(() => expect(screen.queryByTestId('rule-not-applicable-form')).toBeNull());
  });
});
