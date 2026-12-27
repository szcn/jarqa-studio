/**
 * Model-free execution of a case's recorded actions (`docs/EXECUTION.md`, "Hibrit strateji").
 * Used by `test.verify` (fresh sessions, nothing recorded but the outcome) and by rerun (the
 * engine records every replayed action as a step of the new run). No model is involved and
 * no code is generated: the recording is a closed set of declarative actions.
 */
import type {
  ApiAssertionSpec,
  AssertionStatus,
  BrowserAction,
  HttpRequestSpec,
  Json,
  RecordedAction,
  UiAssertionSpec,
} from '@studio/contracts';
import { ExecutionRefusal } from './engine-api.ts';
import { LocatorError } from './ports.ts';
import type { BrowserSession, CallOptions, HttpSession, RawEvidence } from './ports.ts';
import { isSensitivePath } from './recording.ts';
import { MASKED_VALUE, secretRefs, varRefs } from './secrets.ts';
import type { CompareRecord, ReplayableStep, StepReplay } from './store.ts';

export interface ReplayStep {
  /** The recorded step; null for the navigation added in front of a case that began mid-page. */
  stepId: string | null;
  title: string;
  action: RecordedAction | null;
  compare: CompareRecord | null;
  /** An OpenAPI document to load (`http.openapi`); `document: null` when it was not kept. */
  openapi: { url: string } | { document: string | null } | null;
  masked: boolean;
}

export interface ReplayOutcome {
  type: string;
  description: string;
  status: AssertionStatus;
  expected: Json;
  actual: Json;
  reason: string | null;
  screenshot?: RawEvidence | null;
}

/** `key` identifies the recorded assertion it repeats: `<recorded step id>#<position in step>`. */
export interface ReplayAssertion extends ReplayOutcome {
  key: string;
}

export interface ReplayAttempt {
  assertions: ReplayAssertion[];
  /** The replay broke before the end (locator, network, environment): why. */
  technical: string | null;
}

/** The replay could not continue for a reason that says nothing about the product. */
export class ReplayTechnicalError extends Error {
  override name = 'ReplayTechnicalError';
}

/** How replayed actions are carried out. Verify drives the ports directly; rerun records steps. */
export interface ReplayDriver {
  browser(spec: BrowserAction): Promise<void>;
  uiAssert(spec: UiAssertionSpec, description: string): Promise<ReplayOutcome[]>;
  /** `recordedStepId`: later comparisons refer to this request by the id it had when recorded. */
  http(
    recordedStepId: string | null,
    spec: HttpRequestSpec,
    assertions: ApiAssertionSpec[],
    title: string,
  ): Promise<ReplayOutcome[]>;
  compare(record: CompareRecord): Promise<ReplayOutcome[]>;
  /** Loads the document later `openapi` assertions are checked against. A read. */
  openapi(source: { url: string } | { document: string }): Promise<void>;
}

/**
 * Where an `http.openapi` step got its document. A step recorded before the source was kept
 * says it in its title (`OpenAPI: <address>`).
 */
export function openApiSource(
  step: { title: string },
  replay: StepReplay | null,
): NonNullable<ReplayStep['openapi']> {
  if (replay?.openapi) return replay.openapi;
  const fromTitle = /^OpenAPI: (\S+)$/.exec(step.title)?.[1];
  return fromTitle !== undefined ? { url: fromTitle } : { document: null };
}

/** Does the plan check against an OpenAPI document that none of its own steps loads before? */
export function usesEarlierOpenApi(plan: readonly ReplayStep[]): boolean {
  for (const step of plan) {
    if (step.openapi !== null) return false;
    if (step.action?.type === 'http' && step.action.assertions.some((a) => a.type === 'openapi'))
      return true;
  }
  return false;
}

export const assertionKey = (stepId: string, ordinal: number): string => `${stepId}#${ordinal}`;

/**
 * The replayable part of a case: its succeeded steps that carry a recorded action or a
 * comparison. A case whose first browser step is not a navigation starts at the page it
 * began on.
 */
export function planReplay(
  steps: readonly ReplayableStep[],
  startUrl: string | null,
): ReplayStep[] {
  const plan: ReplayStep[] = [];
  for (const { step, replay } of steps) {
    if (step.status !== 'succeeded') continue;
    const compare = replay?.compare ?? null;
    const openapi = step.tool === 'http.openapi' ? openApiSource(step, replay) : null;
    if (step.action === null && compare === null && openapi === null) continue;
    plan.push({
      stepId: step.id,
      title: step.title,
      action: step.action,
      compare,
      openapi,
      masked: replay?.masked === true,
    });
  }
  const usesPage = (s: ReplayStep): boolean =>
    s.compare !== null || s.action?.type === 'browser' || s.action?.type === 'ui_assert';
  const first = plan.find(usesPage);
  if (
    startUrl !== null &&
    /^https?:/i.test(startUrl) &&
    first &&
    !(first.action?.type === 'browser' && first.action.spec.action === 'goto')
  )
    plan.unshift({
      stepId: null,
      title: `Başlangıç sayfası: ${startUrl}`,
      action: { type: 'browser', spec: { action: 'goto', url: startUrl } },
      compare: null,
      openapi: null,
      masked: startUrl.includes(MASKED_VALUE),
    });
  return plan;
}

/** Why a case cannot be replayed (`RerunBlockCode` of the contract, minus the run-level ones). */
export interface ReplayBlock {
  code: 'no_steps' | 'side_effects' | 'openapi_missing' | 'masked_value' | 'secret_missing';
  reason: string;
  /** The `{{secret:…}}` names the replay would need and does not have. */
  secretNames: string[];
}

/** Why the case cannot be replayed as it stands, or null when it can; with a code. */
export function replayBlock(
  plan: readonly ReplayStep[],
  options: { hasSideEffects: boolean; allowSideEffects: boolean; hasSecret(name: string): boolean },
): ReplayBlock | null {
  const block = (code: ReplayBlock['code'], reason: string, secretNames: string[] = []) => ({
    code,
    reason,
    secretNames,
  });
  if (plan.length === 0)
    return block('no_steps', 'Testin yeniden yürütülebilir kayıtlı adımı yok.');
  if (options.hasSideEffects && !options.allowSideEffects)
    return block(
      'side_effects',
      'Test veri değiştiren adım içeriyor; yan etkiye izin verilmeden yinelenmez.',
    );
  const lost = plan.find(
    (step) => step.openapi !== null && 'document' in step.openapi && step.openapi.document === null,
  );
  if (lost)
    return block(
      'openapi_missing',
      `"${lost.title}" adımının OpenAPI belgesi kayıtta yok (satır içi verilmiş ve saklanmamış); belge olmadan yinelenemez.`,
    );
  const masked = plan.find(
    (step) =>
      step.masked ||
      JSON.stringify(step.action ?? step.compare ?? step.openapi).includes(MASKED_VALUE),
  );
  if (masked)
    return block(
      'masked_value',
      `"${masked.title}" adımı bir kimlik bilgisi gerektiriyor; değer kayıtta maskeli, bu yüzden yinelenemez.`,
    );
  const missing = new Set<string>();
  for (const step of plan)
    for (const name of secretRefs(JSON.stringify(step.action ?? step.compare ?? step.openapi)))
      if (!options.hasSecret(name)) missing.add(name);
  if (missing.size > 0)
    return block(
      'secret_missing',
      `Gizli girdi bu koşuda yok: ${[...missing].join(', ')}. Değer olmadan yinelenemez.`,
      [...missing],
    );
  return null;
}

/** Why the case cannot be replayed as it stands, or null when it can. */
export function replayBlocker(
  plan: readonly ReplayStep[],
  options: { hasSideEffects: boolean; allowSideEffects: boolean; hasSecret(name: string): boolean },
): string | null {
  return replayBlock(plan, options)?.reason ?? null;
}

/** Does the plan read a `{{var:…}}` that none of its own requests extracts before? */
export function usesEarlierVariable(plan: readonly ReplayStep[]): boolean {
  const known = new Set<string>();
  for (const step of plan) {
    if (varRefs(JSON.stringify(step.action ?? step.compare)).some((name) => !known.has(name)))
      return true;
    if (step.action?.type === 'http')
      for (const extract of step.action.spec.extract ?? []) known.add(extract.name);
  }
  return false;
}

/** A stretch of steps a run recorded outside any case, between two cases (K-322). */
export interface LooseSegment {
  /** The id of its first step. */
  key: string;
  /** The run position of its first step. */
  at: number;
  steps: ReplayableStep[];
}

/** Groups out-of-case steps (in run order) into the stretches cases interrupt. */
export function looseSegments(
  loose: readonly ReplayableStep[],
  caseStarts: readonly number[],
): LooseSegment[] {
  const starts = [...caseStarts].sort((a, b) => a - b);
  const segments: LooseSegment[] = [];
  let current: LooseSegment | null = null;
  let boundary = -1;
  for (const entry of loose) {
    const index = entry.step.index;
    const before = starts.filter((start) => start < index).length;
    if (current === null || before !== boundary) {
      current = { key: entry.step.id, at: index, steps: [] };
      segments.push(current);
      boundary = before;
    }
    current.steps.push(entry);
  }
  return segments;
}

/** A write request among replayable steps recorded outside a case (no case flag records it). */
export function looseSideEffects(plan: readonly ReplayStep[]): boolean {
  return plan.some(
    (step) =>
      step.action?.type === 'http' &&
      !['GET', 'HEAD', 'OPTIONS'].includes(step.action.spec.method.toUpperCase()),
  );
}

/** The text a case blocked by the run's out-of-case steps gets (rerun). */
export const looseSetupProblemText = (reason: string): string =>
  `Bu test, koşunun test dışında yaptığı adımların (açılış, giriş, gezinme) bıraktığı oturumda başlıyor; o adımlar kurulum olarak yinelenemedi: ${reason}`;

/** The text a case blocked by its setup gets (rerun). */
export const setupProblemText = (title: string, reason: string): string =>
  `Bu test önceki bir testin bıraktığı oturumda başlıyor; "${title}" kurulum olarak yinelenemedi: ${reason}`;

/** Why a recorded OpenAPI load cannot be repeated before running it; null: it can be tried. */
export function openApiLoadProblem(load: ReplayableStep): string | null {
  const source = openApiSource(load.step, load.replay);
  if ('document' in source && source.document === null)
    return openApiLoadText(load.step.title, 'belge satır içi verilmiş ve kayıtta saklanmamış.');
  if (load.replay?.masked === true || JSON.stringify(source).includes(MASKED_VALUE))
    return openApiLoadText(
      load.step.title,
      'adres bir kimlik bilgisi içeriyordu; değer kayıtta maskeli.',
    );
  return null;
}
export const openApiLoadText = (title: string, reason: string): string =>
  `Testin doğrulandığı OpenAPI belgesi yeniden yüklenemedi ("${title}"): ${reason}`;
export const NO_OPENAPI_LOAD =
  'Test yanıtı bir OpenAPI belgesine göre doğruluyor; kaynak koşuda bu testten önce yüklenmiş belge kaydı yok.';

function abortError(): Error {
  const err = new Error('İşlem iptal edildi');
  err.name = 'AbortError';
  return err;
}

/** Runs the plan in order and stops at the first technical break. */
export async function replayCase(
  plan: readonly ReplayStep[],
  driver: ReplayDriver,
  signal: AbortSignal,
): Promise<ReplayAttempt> {
  const assertions: ReplayAssertion[] = [];
  for (const step of plan) {
    if (signal.aborted) throw abortError();
    let outcomes: ReplayOutcome[] = [];
    try {
      if (step.openapi !== null) {
        if ('document' in step.openapi && step.openapi.document === null)
          throw new ReplayTechnicalError('OpenAPI belgesi kayıtta yok.');
        await driver.openapi(step.openapi as { url: string } | { document: string });
      } else if (step.compare !== null) outcomes = await driver.compare(step.compare);
      else if (step.action?.type === 'browser') await driver.browser(step.action.spec);
      else if (step.action?.type === 'ui_assert')
        outcomes = await driver.uiAssert(step.action.spec, step.action.description);
      else if (step.action?.type === 'http')
        outcomes = await driver.http(
          step.stepId,
          step.action.spec,
          step.action.assertions,
          step.title,
        );
    } catch (err) {
      if (signal.aborted) throw abortError();
      if (err instanceof ReplayTechnicalError || err instanceof LocatorError)
        return { assertions, technical: `${step.title}: ${err.message}` };
      if (err instanceof ExecutionRefusal && err.code !== 'run_not_active')
        return { assertions, technical: `${step.title}: ${err.message}` };
      throw err;
    }
    outcomes.forEach((outcome, ordinal) =>
      assertions.push({ ...outcome, key: assertionKey(step.stepId ?? 'start', ordinal) }),
    );
  }
  return { assertions, technical: null };
}

/* ------------------------------ comparison ------------------------------ */

/**
 * Reads `a.b[0].c` (an optional leading `$.` is ignored). A trailing `.length` on an array is
 * its item count, so a count read from the page can be compared with a list in the response.
 */
export function readPath(value: Json | undefined, path: string): { found: boolean; value: Json } {
  const tokens = path
    .replace(/^\$\.?/, '')
    .split(/\.|\[(\d+)\]/)
    .filter((token) => token !== undefined && token !== '');
  let current: Json | undefined = value;
  for (const [index, token] of tokens.entries()) {
    if (Array.isArray(current) && /^\d+$/.test(token)) current = current[Number(token)];
    else if (Array.isArray(current) && token === 'length' && index === tokens.length - 1)
      current = current.length;
    else if (typeof current === 'object' && current !== null && !Array.isArray(current))
      current = Object.hasOwn(current, token) ? current[token] : undefined;
    else current = undefined;
    if (current === undefined) return { found: false, value: null };
  }
  return current === undefined ? { found: false, value: null } : { found: true, value: current };
}

const asText = (value: Json): string =>
  typeof value === 'string' ? value.trim() : JSON.stringify(value);

/** The UI value against the API value: the API response is the expectation. */
export function evaluateCompare(
  record: CompareRecord,
  ui: Json,
  api: { found: boolean; value: Json },
): ReplayOutcome {
  // A credential read by name (`data.token`) is compared, never recorded.
  const hidden = isSensitivePath(record.api.path);
  const base = {
    type: `compare.${record.match}`,
    description: record.description,
    actual: hidden ? MASKED_VALUE : ui,
  };
  if (!api.found)
    return {
      ...base,
      expected: null,
      status: 'error',
      reason: `API yanıtında "${record.api.path}" alanı yok.`,
    };
  const left = asText(ui);
  const right = asText(api.value);
  const matches = record.match === 'contains' ? left.includes(right) : left === right;
  return {
    ...base,
    expected: hidden ? MASKED_VALUE : api.value,
    status: matches ? 'passed' : 'failed',
    reason: matches
      ? null
      : hidden
        ? 'Arayüzdeki değer API değeriyle örtüşmüyor (değerler maskeli).'
        : `Arayüzdeki değer (${left.slice(0, 200)}) API değeriyle (${right.slice(0, 200)}) ${record.match === 'contains' ? 'örtüşmüyor' : 'aynı değil'}.`,
  };
}

/* ------------------------------ direct driver ------------------------------ */

export interface SessionDriverOptions {
  /** Created on first use: a case that never touches the page opens no browser. */
  browser(): Promise<BrowserSession>;
  http(): HttpSession;
  /**
   * The browser session whose cookies a `useBrowserSession` request sends, if there is one.
   * Asked per address (the resolved one, then every redirect hop).
   */
  cookieBrowser(): Promise<BrowserSession | null>;
  /**
   * K-325: the `Authorization` source of a `useBrowserSession` request (the bearer the page sent
   * to that origin), asked per address like the cookies. Absent: none is sent.
   */
  authorization?: (url: string) => Promise<string | null>;
  options: CallOptions;
}

/** Drives the ports directly; nothing is recorded. Used by `test.verify`. */
export function createSessionDriver(deps: SessionDriverOptions): ReplayDriver {
  const responses = new Map<string, Json | undefined>();
  const technical = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (deps.options.signal.aborted || err instanceof ExecutionRefusal) throw err;
      throw new ReplayTechnicalError(err instanceof Error ? err.message : 'Bilinmeyen hata');
    }
  };
  return {
    async browser(spec) {
      const session = await technical(deps.browser);
      await technical(() =>
        spec.action === 'goto'
          ? session.open(spec.url, deps.options)
          : session.act(spec, deps.options),
      );
    },
    async uiAssert(spec, description) {
      const session = await technical(deps.browser);
      const outcome = await technical(() => session.assert(spec, deps.options));
      return [
        {
          type: `ui.${spec.type}`,
          description,
          status: outcome.status,
          expected: outcome.expected,
          actual: outcome.actual,
          reason: outcome.reason,
          screenshot: outcome.screenshot,
        },
      ];
    },
    async http(recordedStepId, spec, assertions) {
      const http = deps.http();
      const cookieHeader = spec.useBrowserSession
        ? async (url: string): Promise<string | null> => {
            const browser = await deps.cookieBrowser();
            return browser && !browser.closed ? browser.cookieHeader(url) : null;
          }
        : null;
      const authorizationHeader = spec.useBrowserSession ? (deps.authorization ?? null) : null;
      const exchange = await technical(() =>
        http.request(spec, { ...deps.options, cookieHeader, authorizationHeader }),
      );
      if (exchange.failure !== null) throw new ReplayTechnicalError(exchange.failure.message);
      if (recordedStepId !== null) responses.set(recordedStepId, exchange.response?.json);
      return http.check(exchange, assertions).map((outcome) => ({
        type: outcome.type,
        description: outcome.description,
        status: outcome.status,
        expected: outcome.expected,
        actual: outcome.actual,
        reason: outcome.reason,
      }));
    },
    async openapi(source) {
      const http = deps.http();
      await technical(() => http.loadOpenApi(source, deps.options));
    },
    async compare(record) {
      if (!responses.has(record.api.stepId))
        throw new ReplayTechnicalError('Karşılaştırılan HTTP yanıtı bu yinelemede yok.');
      const session = await technical(deps.browser);
      const ui = await technical(() =>
        session.read(record.ui.target, record.ui.read, record.ui.name, deps.options),
      );
      return [
        evaluateCompare(record, ui, readPath(responses.get(record.api.stepId), record.api.path)),
      ];
    },
  };
}
