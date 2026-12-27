import type { DefinitionDiff } from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { DiffView } from './DiffView';
import { textDiff } from './lineDiff';

describe('DiffView', () => {
  it('draws the server diff shape: labels, counts and one row per line with its kind in words', () => {
    // The answer of `GET /api/skills/:name/diff`, passed as it is.
    const server: DefinitionDiff = {
      from: 1,
      to: 2,
      added: 1,
      removed: 1,
      hunks: [
        {
          lines: [
            { kind: 'context', text: '## Kurallar', oldLine: 4, newLine: 4 },
            { kind: 'removed', text: '- eski', oldLine: 5, newLine: null },
            { kind: 'added', text: '- yeni', oldLine: null, newLine: 5 },
          ],
        },
      ],
    };
    render(<DiffView diff={server} beforeLabel="Revizyon 1" afterLabel="Revizyon 2" />);
    expect(screen.getByTestId('diff-counts').textContent).toContain('+1 −1');
    const rows = within(screen.getByTestId('diff-hunk')).getAllByRole('row');
    expect(rows.map((row) => row.getAttribute('data-kind'))).toEqual([
      'context',
      'removed',
      'added',
    ]);
    // Not colour alone: each row says what happened to the line.
    expect(rows[1]!.textContent).toContain(t('skills.diff.kind.removed'));
    expect(rows[2]!.textContent).toContain(t('skills.diff.kind.added'));
    expect(rows[2]!.textContent).toContain('- yeni');
    expect(screen.getByText('Revizyon 1')).toBeTruthy();
    expect(screen.getByText('Revizyon 2')).toBeTruthy();
  });

  it('says so when the two sides are equal', () => {
    render(<DiffView diff={textDiff('a\n', 'a\n')} beforeLabel="A" afterLabel="B" />);
    expect(screen.getByTestId('diff-empty').textContent).toContain(t('skills.diff.none'));
  });

  it('shows file text as text, never as markup', () => {
    render(
      <DiffView
        diff={textDiff('', '<img src=x onerror=alert(1)>\n')}
        beforeLabel="A"
        afterLabel="B"
      />,
    );
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });
});
