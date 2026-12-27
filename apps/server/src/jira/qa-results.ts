/**
 * K-330b (S15-2): in skill mode the executor decides on its own, like the S14 skill did: the
 * human QA result comments of the issue (a team's earlier test report) are left out of what it
 * reads, with the same markers S14's `jira-oku` used. Only counted, never shown.
 */
export const QA_RESULT_MARKERS = [
  'TEST RAPORU',
  'Test Sonucu',
  'QA sonucu',
  'QA Sonucu',
  'QA test raporu',
  'Test tamamlandı',
  'RE - Test Sonucu',
] as const;

/** A comment that carries a human QA result (case-insensitive, Turkish casing). */
export function isQaResultComment(body: string): boolean {
  const low = body.toLocaleLowerCase('tr');
  return QA_RESULT_MARKERS.some(
    (marker) => body.includes(marker) || low.includes(marker.toLocaleLowerCase('tr')),
  );
}

/** The comments without the human QA results, and how many were left out. */
export function withoutQaResults<T extends { body: string }>(
  comments: readonly T[],
): { comments: T[]; hidden: number } {
  const kept = comments.filter((comment) => !isQaResultComment(comment.body));
  return { comments: kept, hidden: comments.length - kept.length };
}
