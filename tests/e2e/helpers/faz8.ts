import type { PageIssues } from './fixtures.ts';

/**
 * FAZ 8 specs: the page issues left once the refusals a spec provokes on purpose (and the reads
 * an event drops on its way) are taken out. The browser also logs every 4xx response as a
 * console error without its address; such a line is let through only while there are no more
 * of them than expected responses with that status, so an unexpected 404 still fails the test.
 */
export function unexpectedIssues(issues: PageIssues, expected: readonly RegExp[]): string[] {
  const allowed = new Map<string, number>();
  const kept: string[] = [];
  for (const issue of issues.all()) {
    if (expected.some((pattern) => pattern.test(issue))) {
      const status = /-> (\d{3})$/.exec(issue)?.[1];
      if (status !== undefined) allowed.set(status, (allowed.get(status) ?? 0) + 1);
      continue;
    }
    kept.push(issue);
  }
  return kept.filter((issue) => {
    const status = /status of (\d{3}) /.exec(issue)?.[1];
    if (!issue.startsWith('console.error: Failed to load resource') || status === undefined)
      return true;
    const left = allowed.get(status) ?? 0;
    if (left === 0) return true;
    allowed.set(status, left - 1);
    return false;
  });
}
