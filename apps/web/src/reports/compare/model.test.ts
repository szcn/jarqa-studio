import { describe, expect, it } from 'vitest';
import { comparisonSide, runSnapshot, snapshotDefinition } from '../../test/rerun';
import {
  CLASS_ORDER,
  definitionPairs,
  groupItems,
  shortDigest,
  type ComparisonItem,
} from './model';

const item = (key: string, classification: ComparisonItem['classification']): ComparisonItem => ({
  key,
  classification,
  reason: classification === 'not_comparable' ? 'Yalnız bir koşuda var.' : null,
  base: comparisonSide(`${key}-a`),
  target: classification === 'not_comparable' ? null : comparisonSide(`${key}-b`),
});

describe('comparison model', () => {
  it('groups items by the class the server gave, attention first, order kept', () => {
    const groups = groupItems([
      item('k1', 'unchanged_pass'),
      item('k2', 'fixed'),
      item('k3', 'not_comparable'),
      item('k4', 'new_failure'),
      item('k5', 'unchanged_pass'),
    ]);
    expect(groups.map((group) => group.classification)).toEqual([...CLASS_ORDER]);
    expect(groups.map((group) => group.items.map((entry) => entry.key))).toEqual([
      ['k4'],
      ['k2'],
      [],
      ['k1', 'k5'],
      ['k3'],
    ]);
  });

  it('pairs recorded definitions and marks the ones whose recorded content differs', () => {
    const base = runSnapshot('run-1', {
      skills: [snapshotDefinition(), snapshotDefinition({ name: 'eski-skill' })],
    });
    const target = runSnapshot('run-2', {
      skills: [
        snapshotDefinition({ sha256: 'd'.repeat(64), revision: 2 }),
        snapshotDefinition({ name: 'yeni-skill' }),
      ],
    });
    expect(
      definitionPairs(base, target).map((pair) => [
        pair.key,
        pair.base !== null,
        pair.target !== null,
        pair.differs,
      ]),
    ).toEqual([
      ['agent:ornek-ui-ajani', true, true, false],
      ['skill:ornek-skill', true, true, true],
      ['skill:eski-skill', true, false, true],
      ['skill:yeni-skill', false, true, true],
    ]);
  });

  it('falls back to version and revision when a digest was not recorded', () => {
    const old = snapshotDefinition({ sha256: null, source: 'current' });
    const pairs = (other: Parameters<typeof snapshotDefinition>[0]) =>
      definitionPairs(
        runSnapshot('run-1', { agents: [], skills: [old] }),
        runSnapshot('run-2', { agents: [], skills: [snapshotDefinition(other)] }),
      );
    expect(pairs({})[0]!.differs).toBe(false);
    expect(pairs({ revision: 3 })[0]!.differs).toBe(true);
    expect(shortDigest(null)).toBeNull();
    expect(shortDigest('ab'.repeat(32))).toBe('abababababab');
  });
});
