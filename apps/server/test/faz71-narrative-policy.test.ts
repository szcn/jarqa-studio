import { describe, expect, it, vi } from 'vitest';
import { digestOptionsFor } from '../src/reports/narrative.ts';

/** FAZ 7.1 A-04: the narrative's content policy fails closed when it was never wired. */
describe('narrative content policy (A-04)', () => {
  const logger = { warn: vi.fn() };

  it('withholds the requirement text when no policy is wired', () => {
    expect(digestOptionsFor(undefined, 'run-1', logger)).toEqual({ withholdRequirementText: true });
  });

  it('withholds when the policy cannot be read, and logs only the run id', () => {
    const boom = () => {
      throw new Error('db gone');
    };
    expect(digestOptionsFor(boom, 'run-2', logger)).toEqual({ withholdRequirementText: true });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-2' }),
      'jira content policy could not be read',
    );
  });

  it('withholds for local_only, keeps for external_model_allowed and for a run without Jira', () => {
    expect(digestOptionsFor(() => 'local_only', 'r', logger).withholdRequirementText).toBe(true);
    expect(
      digestOptionsFor(() => 'external_model_allowed', 'r', logger).withholdRequirementText,
    ).toBe(false);
    expect(digestOptionsFor(() => null, 'r', logger).withholdRequirementText).toBe(false);
  });
});
