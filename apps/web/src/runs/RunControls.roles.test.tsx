import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testRunsApi } from '../api/testRuns';
import { t } from '../i18n';
import { asRole, resetRole, type RoleKind } from '../test/roles';
import { testRun } from '../test/runs';
import { RunControls } from './RunControls';

const OWNER = { id: 'u-ayse', name: 'ayse' };
const others = (over = {}) => testRun('run-1', { owner: OWNER, ...over });

const drawn = () =>
  ['run-resume', 'run-pause', 'run-stop'].filter((id) => screen.queryByTestId(id) !== null);

function mount(kind: RoleKind, run: ReturnType<typeof testRun>) {
  asRole(kind);
  render(<RunControls run={run} online />);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: the controls of a run by role', () => {
  it('an administrator on somebody else’s run has "Durdur" and nothing else, and it stops the run', async () => {
    const stop = vi.spyOn(testRunsApi, 'stop').mockResolvedValue({ run: others() });
    mount('admin', others());
    expect(drawn()).toEqual(['run-stop']);
    const button = screen.getByTestId('run-stop');
    expect(button.textContent).toBe(t('run.controls.stop'));
    expect(button.textContent).toBe('Durdur');
    expect(screen.getByTestId('run-controls').getAttribute('data-stop-only')).toBe('true');
    const user = userEvent.setup();
    await user.click(button);
    await user.click(await screen.findByTestId('run-stop-confirm-accept'));
    expect(stop).toHaveBeenCalledExactlyOnceWith('run-1');
  });

  it('an administrator on somebody else’s paused run is not offered to continue it', () => {
    mount('admin', others({ state: 'paused' }));
    expect(drawn()).toEqual(['run-stop']);
    expect(screen.queryByTestId('run-pause-reason')).toBeNull();
  });

  it('an administrator on their own run has every control', () => {
    mount('admin', testRun());
    expect(drawn()).toEqual(['run-pause', 'run-stop']);
    expect(screen.getByTestId('run-controls').getAttribute('data-stop-only')).toBeNull();
  });

  it('a Test mühendisi on their own run has every control (a run is theirs to start and stop)', () => {
    mount('tester', testRun());
    expect(drawn()).toEqual(['run-pause', 'run-stop']);
  });

  it.each(['tester', 'none'] as const)(
    '%s: a run that carries an owner is drawn as before (the role decides, not the owner)',
    (kind) => {
      mount(kind, others());
      expect(drawn()).toEqual(['run-pause', 'run-stop']);
      expect(screen.getByTestId('run-controls').getAttribute('data-stop-only')).toBeNull();
    },
  );

  it('without roles a paused run is continued, as before', () => {
    mount('none', others({ state: 'paused' }));
    expect(drawn()).toEqual(['run-resume', 'run-stop']);
  });
});
