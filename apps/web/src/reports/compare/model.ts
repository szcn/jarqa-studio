import type {
  ComparisonClass,
  RunComparison,
  RunSnapshot,
  SnapshotDefinition,
} from '@studio/contracts';
import type { Tone } from '../../ds';

/**
 * Display helpers of the comparison screen. Nothing here classifies a test: the class of every
 * item and the count of every class are the server's (`RunComparison`). The snapshot rows only
 * put the two runs' RECORDED values side by side and mark where the two texts differ.
 */

/** The order the groups are shown in: what needs attention first. */
export const CLASS_ORDER = [
  'new_failure',
  'fixed',
  'unchanged_fail',
  'unchanged_pass',
  'not_comparable',
] as const satisfies readonly ComparisonClass[];

export const CLASS_TONE: Record<ComparisonClass, Tone> = {
  new_failure: 'failure',
  fixed: 'success',
  unchanged_fail: 'failure',
  unchanged_pass: 'neutral',
  not_comparable: 'warning',
};

export type ComparisonItem = RunComparison['items'][number];

/** The server's items, grouped by the class the server gave each; the order inside is kept. */
export function groupItems(
  items: readonly ComparisonItem[],
): { classification: ComparisonClass; items: ComparisonItem[] }[] {
  return CLASS_ORDER.map((classification) => ({
    classification,
    items: items.filter((item) => item.classification === classification),
  }));
}

export interface DefinitionPair {
  key: string;
  kind: SnapshotDefinition['kind'];
  name: string;
  base: SnapshotDefinition | null;
  target: SnapshotDefinition | null;
  /** The two recorded entries are not the same text (or one run does not have the entry). */
  differs: boolean;
}

/**
 * Same content digest when both were recorded; otherwise the recorded version and revision
 * are what can be put side by side.
 */
function sameDefinition(a: SnapshotDefinition, b: SnapshotDefinition): boolean {
  if (a.sha256 !== null && b.sha256 !== null) return a.sha256 === b.sha256;
  return a.version === b.version && a.revision === b.revision;
}

/** Agents first, then skills, each in the base run's order; entries only the target has follow. */
export function definitionPairs(base: RunSnapshot, target: RunSnapshot): DefinitionPair[] {
  const pairs: DefinitionPair[] = [];
  const key = (definition: SnapshotDefinition) => `${definition.kind}:${definition.name}`;
  for (const list of ['agents', 'skills'] as const) {
    const others = new Map(target[list].map((definition) => [key(definition), definition]));
    for (const definition of base[list]) {
      const other = others.get(key(definition)) ?? null;
      others.delete(key(definition));
      pairs.push({
        key: key(definition),
        kind: definition.kind,
        name: definition.name,
        base: definition,
        target: other,
        differs: other === null || !sameDefinition(definition, other),
      });
    }
    for (const definition of others.values())
      pairs.push({
        key: key(definition),
        kind: definition.kind,
        name: definition.name,
        base: null,
        target: definition,
        differs: true,
      });
  }
  return pairs;
}

export const shortDigest = (sha256: string | null) =>
  sha256 === null ? null : sha256.slice(0, 12);
