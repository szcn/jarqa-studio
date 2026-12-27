import { startJiraMock } from '../../../tests/fixtures/jira-mock/server.ts';
import type { JiraMock } from '../../../tests/fixtures/jira-mock/server.ts';

export * from '../../../tests/fixtures/jira-mock/server.ts';

/**
 * One mock per test file, on its own allowed port (test files run in parallel; the whole map is
 * in `docs/TESTING.md` "Sunucu testlerinin portları"): 8902 (`jira-client`), 8903
 * (`jira-service`), 8905 (source fields, `jira-source`), 8906 (Cloud gateway, `jira-gateway`),
 * 8919 (`jira-privacy`). 8909 is `jira-faz7d`'s (it starts its own mock). 8904 is left for the UI
 * session's E2E.
 */
export async function mockOn(port: 8902 | 8903 | 8905 | 8906 | 8919): Promise<JiraMock> {
  return startJiraMock({ port });
}

/** Fast client tuning for tests: short timeouts, quick retries (Retry-After is still honoured). */
export const FAST_CLIENT = { timeoutMs: 1500, maxRetries: 2, baseDelayMs: 20, maxDelayMs: 3000 };
