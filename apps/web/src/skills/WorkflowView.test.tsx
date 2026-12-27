import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { WorkflowView } from './WorkflowView';

const steps = [
  { index: 0, title: 'Envanter', detail: 'Öğeleri listele.', required: true },
  { index: 1, title: 'Senaryolar', detail: '', required: false },
  { index: 2, title: 'Raporlama', detail: 'Özetle.', required: false },
];

describe('WorkflowView', () => {
  it('draws the real steps as an ordered list, in order, marking required ones in words', () => {
    render(<WorkflowView steps={steps} />);
    const list = screen.getByRole('list', { name: t('skills.workflow.listLabel') });
    expect(list.tagName).toBe('OL');
    const items = within(list).getAllByTestId('workflow-step');
    expect(items.map((item) => within(item).getByRole('heading').textContent)).toEqual([
      'Envanter',
      'Senaryolar',
      'Raporlama',
    ]);
    expect(within(items[0]!).getByText(t('skills.workflow.required'))).toBeTruthy();
    expect(within(items[1]!).queryByText(t('skills.workflow.required'))).toBeNull();
    expect(within(items[0]!).getByText('Öğeleri listele.')).toBeTruthy();
  });

  it('anchors the screen-reader-only step number to its own step, not to the document', () => {
    render(<WorkflowView steps={steps} />);
    for (const item of screen.getAllByTestId('workflow-step')) {
      expect(item.querySelector('.sr-only')).not.toBeNull();
      expect(item.classList.contains('relative')).toBe(true);
    }
  });

  it('says that there are no steps instead of drawing an empty flow', () => {
    render(<WorkflowView steps={[]} />);
    expect(screen.getByTestId('workflow-empty').textContent).toContain(t('skills.workflow.empty'));
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('renders the caller’s controls for each step', () => {
    render(
      <WorkflowView
        steps={steps}
        renderActions={(step) => <button type="button">{`sil ${step.index}`}</button>}
      />,
    );
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'sil 0',
      'sil 1',
      'sil 2',
    ]);
  });
});
