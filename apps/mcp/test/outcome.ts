import type { Json } from '../src/findings.js';

const OVER = new Set(['completed', 'cancelled', 'failed', 'error', 'interrupted']);

/**
 * Sahte Studio'nun `GET /api/conversations/:id/outcome` yanıtı (K-453). Kuralı Studio uygular ve
 * kendi testlerinde sınanır (`k453-request-outcome.test.ts`); burada yalnız yanıtın biçimi vardır.
 * `runs` yeniden eskiye; `verdict` alanı olmayan koşunun kararı `result` sayılır.
 */
export function outcome(runs: Json[], over: Json = {}): Json {
  const items = runs.map((run) => {
    const done = OVER.has(String(run.state));
    return {
      ...run,
      verdict: done ? (run.verdict ?? run.result ?? 'no_tests') : 'in_progress',
      verdictLabel: run.verdictLabel ?? (done ? 'Ad' : 'Koşu sürüyor'),
      verdictReason: run.verdictReason ?? null,
    };
  });
  const settled = over.settled ?? items.every((run) => run.verdict !== 'in_progress');
  const deciding = settled
    ? (items.find((run) => run.verdict === 'failed') ?? items[0])
    : undefined;
  const counts: Json = {};
  for (const run of items)
    for (const [key, n] of Object.entries((run as Json).counts ?? {}))
      counts[key] = Number(counts[key] ?? 0) + Number(n);
  return {
    runs: items,
    otherRunIds: [],
    settled,
    verdict: deciding?.verdict ?? null,
    verdictLabel: deciding?.verdictLabel ?? null,
    verdictReason: deciding?.verdictReason ?? null,
    decidingRunId: (deciding as Json | undefined)?.id ?? null,
    counts,
    queue: null,
    ...over,
  };
}
