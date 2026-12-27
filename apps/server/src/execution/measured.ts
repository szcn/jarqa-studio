/**
 * K-340 (skill mode): a measurement the agent took with Playwright MCP, judged by the server.
 *
 * In skill mode the agent measures with `browser_evaluate` and `browser_network_requests`. The
 * tool's result reaches Studio on the provider's stream and is stored as the step's evidence;
 * the agent cannot write it. `run.case` (`action: 'check'`) compares THAT recorded output with
 * an expectation and records a deterministic assertion. Pure functions: no store, no clock.
 */
import type { AssertionStatus, Json } from '@studio/contracts';

export const MEASURE_TOOLS = {
  evaluate: 'playwright:browser_evaluate',
  network: 'playwright:browser_network_requests',
} as const;
export type MeasureSource = keyof typeof MEASURE_TOOLS;

export function measureSourceOf(tool: string): MeasureSource | null {
  if (tool === MEASURE_TOOLS.evaluate) return 'evaluate';
  if (tool === MEASURE_TOOLS.network) return 'network';
  return null;
}

export type MeasureExpect =
  { equals: string | number | boolean | null } | { contains: string } | { notContains: string };

export interface MeasuredOutcome {
  type: string;
  status: AssertionStatus;
  expected: Json;
  actual: Json;
  reason: string | null;
}

/** One `### Title` section of a Playwright MCP result, without its heading; null when absent. */
export function mcpSection(output: string, title: string): string | null {
  const lines = output.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `### ${title}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('### '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

const clip = (text: string, max = 400): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/**
 * The verdict of one check. `error` (never `passed` or `failed`) when the measurement itself
 * did not produce a value: the tool failed, reported an error, or returned nothing to compare.
 */
export function judgeMeasurement(
  source: MeasureSource,
  measurement: { succeeded: boolean; output: string },
  expect: MeasureExpect,
): MeasuredOutcome {
  const type = `mcp.${source}.${'equals' in expect ? 'equals' : 'contains' in expect ? 'contains' : 'not_contains'}`;
  const expected: Json =
    'equals' in expect
      ? expect.equals
      : 'contains' in expect
        ? { contains: expect.contains }
        : { notContains: expect.notContains };
  const unmeasured = (reason: string): MeasuredOutcome => ({
    type,
    status: 'error',
    expected,
    actual: null,
    reason,
  });
  if (!measurement.succeeded) return unmeasured('Ölçüm aracı hatayla bitti; değer yok.');
  const error = mcpSection(measurement.output, 'Error');
  if (error !== null && error !== '') return unmeasured(`Ölçüm hata verdi: ${clip(error, 300)}`);
  const result = mcpSection(measurement.output, 'Result');

  if ('equals' in expect) {
    if (source !== 'evaluate')
      return unmeasured('`equals` yalnız `browser_evaluate` ölçümüyle kullanılır.');
    if (result === null || result === '')
      return unmeasured('Ölçümün çıktısında "Result" bölümü yok; değer okunamadı.');
    let value: unknown;
    if (result === 'undefined') value = undefined;
    else
      try {
        value = JSON.parse(result);
      } catch {
        return unmeasured('Ölçümün döndürdüğü değer JSON olarak okunamadı.');
      }
    const primitive =
      value === null || ['string', 'number', 'boolean'].includes(typeof value) ? value : undefined;
    if (primitive === undefined)
      return {
        type,
        status: 'failed',
        expected,
        actual: clip(result),
        reason:
          'Ölçüm tek bir değer (boolean, sayı, metin, null) döndürmedi; `equals` nesne ya da dizi ile karşılaştırmaz.',
      };
    const same = primitive === expect.equals;
    return {
      type,
      status: same ? 'passed' : 'failed',
      expected,
      actual: primitive as Json,
      reason: same ? null : 'Ölçülen değer beklenenden farklı.',
    };
  }

  const haystack = result ?? measurement.output;
  if (haystack.trim() === '') return unmeasured('Ölçümün çıktısı boş.');
  if ('contains' in expect) {
    const found = haystack.includes(expect.contains);
    return {
      type,
      status: found ? 'passed' : 'failed',
      expected,
      actual: { found },
      reason: found ? null : 'Beklenen metin ölçümün çıktısında yok.',
    };
  }
  const found = haystack.includes(expect.notContains);
  return {
    type,
    status: found ? 'failed' : 'passed',
    expected,
    actual: { found },
    reason: found ? 'Olmaması gereken metin ölçümün çıktısında var.' : null,
  };
}
