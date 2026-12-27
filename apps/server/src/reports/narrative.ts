/**
 * Optional model narrative of a report (`docs/REPORTS.md`, "Claude anlatımı"). Separate from the
 * base report in every way: other table, other endpoint, and the report never reads it.
 *
 * The model sees only a digest of the SANITISED report, with short aliases (C1, A1, E1, R-ids)
 * in place of ids. Every statement must cite aliases; the server maps them back and drops what
 * it does not know. A statement left without a valid citation is dropped and counted. Counts and
 * the verdict are given to the model as facts; nothing it writes changes them.
 */
import type {
  JiraContentPolicy,
  NarrativeCitation,
  NarrativeStatement,
  ProviderKind,
  RunNarrative,
  RunReport,
} from '@studio/contracts';
import { isRunTerminal } from '@studio/contracts';
import { ConflictError, NotFoundError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { redact } from '../providers/redact.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { sanitizeText } from './sanitize.ts';
import { sha256Of } from './store.ts';
import type { NarrativeRow, ReportStore } from './store.ts';

const STATEMENTS_MAX = 12;
const DIGEST_CASES_MAX = 150;
const DIGEST_ASSERTIONS_MAX = 150;
const DIGEST_EVIDENCE_MAX = 150;
const GENERATION_TIMEOUT_MS = 180_000;

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'recommendations'],
  properties: Object.fromEntries(
    ['summary', 'recommendations'].map((key) => [
      key,
      {
        type: 'array',
        maxItems: STATEMENTS_MAX,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'refs'],
          properties: {
            text: { type: 'string' },
            refs: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    ]),
  ),
};

const SYSTEM_PROMPT = `Bir test koşusu raporunun kısa anlatımını yazıyorsun. Türkçe yaz.
Kurallar:
- Yalnız sana verilen rapor özetindeki bilgiyi kullan. Sayıları ve kararı DEĞİŞTİRME, yeniden hesaplama, yeni bulgu uydurma.
- Her cümle en az bir başvuru taşımalı: "refs" alanına özetteki kısa kimlikleri yaz (test: C1, doğrulama: A1, kanıt: E1, gereksinim: G1; gereksinimin plandaki kimliği "id" alanındadır, başvuru olarak "ref" yazılır). Özette olmayan kimlik yazma; başvurusuz cümle atılır.
- "summary": ne sınandı, ne bulundu (en çok 6 madde). "recommendations": somut sonraki adımlar (en çok 4 madde; gerek yoksa boş).
- Teknik arızayı (araç/ortam hatası) ürün hatası diye anlatma. Geri çekilen ya da belirsiz testi hata diye anlatma.
- Gereksinimde "textWithheld": true varsa metni yerelde tutulmuştur (Jira içerik politikası); gereksinimi yalnız kimliğiyle an, metnini tahmin etme.
- Araç kullanma; yalnız yapılandırılmış sonucu döndür.`;

interface Digest {
  text: string;
  hash: string;
  aliases: Map<string, NarrativeCitation>;
}

const clip = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export interface DigestOptions {
  /**
   * The run is linked to a Jira connection whose content policy is `local_only` (K-115, K-120):
   * requirement text (a Jira criterion's text, or a plan text that may repeat it) is left out and
   * requirements are named by id only.
   */
  withholdRequirementText?: boolean;
}

/** The model's whole view of the run. `report` must already be sanitised. */
export function narrativeDigest(report: RunReport, options: DigestOptions = {}): Digest {
  const withhold = options.withholdRequirementText === true;
  const aliases = new Map<string, NarrativeCitation>();
  const caseAlias = new Map<string, string>();
  const cases = report.cases.slice(0, DIGEST_CASES_MAX).map((item, index) => {
    const alias = `C${index + 1}`;
    caseAlias.set(item.id, alias);
    aliases.set(alias, { kind: 'case', id: item.id, label: item.title });
    return {
      ref: alias,
      title: item.title,
      kind: item.kind,
      result: item.result,
      category: item.category,
      reason: item.resultReason === null ? null : clip(item.resultReason, 300),
      expected: clip(item.expected, 300),
      requirementIds: item.requirementIds,
      scenarioId: item.scenarioId,
      attempts: item.verification
        ? { count: item.verification.attempts, failures: item.verification.failures }
        : null,
    };
  });
  // Failed and unmeasured checks first: they are what a narrative talks about.
  const ordered = [
    ...report.assertions.filter((a) => a.source === 'deterministic' && a.status !== 'passed'),
    ...report.assertions.filter((a) => a.source === 'deterministic' && a.status === 'passed'),
  ].slice(0, DIGEST_ASSERTIONS_MAX);
  const assertions = ordered.map((a, index) => {
    const alias = `A${index + 1}`;
    aliases.set(alias, { kind: 'assertion', id: a.id, label: a.description });
    return {
      ref: alias,
      case: caseAlias.get(a.caseId) ?? null,
      description: clip(a.description, 200),
      status: a.status,
      ...(a.status === 'passed'
        ? {}
        : {
            expected: clip(a.expected, 200),
            actual: clip(a.actual, 200),
            reason: a.failureReason === null ? null : clip(a.failureReason, 300),
          }),
    };
  });
  const evidence = report.evidence
    .filter((item) => !item.sensitive)
    .slice(0, DIGEST_EVIDENCE_MAX)
    .map((item, index) => {
      const alias = `E${index + 1}`;
      aliases.set(alias, { kind: 'evidence', id: item.id, label: item.title });
      return {
        ref: alias,
        case: item.caseId === null ? null : (caseAlias.get(item.caseId) ?? null),
        type: item.type,
        title: clip(item.title, 160),
        missing: item.missing,
      };
    });
  // Requirement ids come from the plan (any text, "C1" included): they get their own aliases
  // (`G1`, `G2` …), so they can never take the place of a case, assertion or evidence alias.
  const requirements = report.traceability.requirements.map((req, index) => {
    const alias = `G${index + 1}`;
    aliases.set(alias, {
      kind: 'requirement',
      id: req.id,
      label: withhold ? clip(req.id, 160) : clip(req.text, 160),
    });
    return {
      ref: alias,
      id: clip(req.id, 40),
      ...(withhold ? { textWithheld: true } : { text: clip(req.text, 300) }),
      status: req.status,
      cases: req.caseIds.flatMap((id) => caseAlias.get(id) ?? []),
    };
  });
  const body = {
    run: { title: report.run.title, kind: report.run.kind, task: clip(report.snapshot.task, 2000) },
    technical: { state: report.technical.state, reason: report.technical.reason },
    verdict: {
      overall: report.verdict.overall,
      label: report.verdict.label,
      reasons: report.verdict.reasons.map((reason) => reason.message),
    },
    counts: report.counts,
    coverage: report.traceability.coverage,
    warnings: report.warnings.slice(0, 30).map((warning) => warning.message),
    cases,
    assertions,
    evidence,
    requirements,
  };
  const text = JSON.stringify(body, null, 1);
  return { text, hash: sha256Of(text), aliases };
}

/** Maps what the model returned onto the report; unknown references and empty statements go. */
export function validateNarrative(
  value: unknown,
  aliases: ReadonlyMap<string, NarrativeCitation>,
): { summary: NarrativeStatement[]; recommendations: NarrativeStatement[]; dropped: number } {
  let dropped = 0;
  const section = (raw: unknown): NarrativeStatement[] => {
    if (!Array.isArray(raw)) return [];
    const out: NarrativeStatement[] = [];
    for (const entry of raw.slice(0, STATEMENTS_MAX * 2)) {
      const item = entry as { text?: unknown; refs?: unknown } | null;
      const text = typeof item?.text === 'string' ? sanitizeText(item.text.trim()) : '';
      const refs = Array.isArray(item?.refs)
        ? item.refs.filter((ref): ref is string => typeof ref === 'string')
        : [];
      const seen = new Set<string>();
      const citations: NarrativeCitation[] = [];
      let unknown = 0;
      for (const ref of refs) {
        const found = aliases.get(ref.trim());
        if (!found) unknown += 1;
        else if (!seen.has(`${found.kind}:${found.id}`)) {
          seen.add(`${found.kind}:${found.id}`);
          citations.push(found);
        }
      }
      if (text === '' || citations.length === 0 || out.length >= STATEMENTS_MAX) {
        dropped += 1;
        continue;
      }
      out.push({ text: text.slice(0, 1200), citations, droppedCitations: unknown });
    }
    return out;
  };
  const object = (value ?? {}) as { summary?: unknown; recommendations?: unknown };
  return {
    summary: section(object.summary),
    recommendations: section(object.recommendations),
    dropped,
  };
}

export interface NarrativeDeps {
  store: ReportStore;
  registry: ProviderRegistry;
  logger: Logger;
  /** `report.narrative.updated` on every stored change; absent in unit tests that need none. */
  bus?: Pick<EventBus, 'publish'>;
  /** The sanitised report; undefined when the run does not exist. */
  report(runId: string): Promise<RunReport | undefined>;
  /** Does the run exist (no report is built). */
  runExists(runId: string): boolean;
  /**
   * The content policy of the Jira connection the run is linked to (null: not linked). Wired
   * after construction (`useContentPolicy`): the Jira module exists later than the reports.
   */
  contentPolicy?: ((runId: string) => JiraContentPolicy | null) | undefined;
}

const NONE = (runId: string): RunNarrative => ({
  runId,
  status: 'none',
  providerKind: null,
  model: null,
  generatedAt: null,
  summary: [],
  recommendations: [],
  droppedStatements: 0,
  stale: false,
  error: null,
  references: [],
});

/** The evidence the statements cite, once each, in the order they are first cited. */
export function evidenceReferences(
  statements: readonly NarrativeStatement[],
): { evidenceId: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const statement of statements)
    for (const citation of statement.citations)
      if (citation.kind === 'evidence' && !seen.has(citation.id))
        seen.set(citation.id, citation.label);
  return [...seen].map(([evidenceId, label]) => ({ evidenceId, label }));
}

/**
 * Fails closed: a policy that was never wired (A-04) or cannot be read withholds the
 * requirement text. A wired policy that answers `null` (the run has no Jira source) does not.
 */
export function digestOptionsFor(
  policyOf: ((runId: string) => JiraContentPolicy | null) | undefined,
  runId: string,
  logger: Pick<Logger, 'warn'>,
): DigestOptions {
  if (!policyOf) return { withholdRequirementText: true };
  let policy: JiraContentPolicy | null;
  try {
    policy = policyOf(runId);
  } catch (err) {
    logger.warn({ err, runId }, 'jira content policy could not be read');
    return { withholdRequirementText: true };
  }
  return { withholdRequirementText: policy !== null && policy !== 'external_model_allowed' };
}

export class NarrativeService {
  readonly #d: NarrativeDeps;
  readonly #live = new Map<string, AbortController>();
  /** Taken synchronously on entry to `generate`: two requests at once start one generation. */
  readonly #reserved = new Set<string>();
  readonly #done = new Map<string, Promise<void>>();

  constructor(deps: NarrativeDeps) {
    this.#d = deps;
  }

  useContentPolicy(policy: ((runId: string) => JiraContentPolicy | null) | null): void {
    this.#d.contentPolicy = policy ?? undefined;
  }

  #digestOptions(runId: string): DigestOptions {
    return digestOptionsFor(this.#d.contentPolicy, runId, this.#d.logger);
  }

  /** Stores the row and says so on the event bus (the client stops polling). */
  #put(row: NarrativeRow, conversationId: string | null): void {
    this.#d.store.putNarrative(row);
    try {
      this.#d.bus?.publish({
        type: 'report.narrative.updated',
        sessionId: conversationId,
        testRunId: row.runId,
        payload: {
          testRunId: row.runId,
          status: row.status,
          generatedAt: row.status === 'ready' ? row.finishedAt : null,
          model: row.model,
        },
      });
    } catch (err) {
      this.#d.logger.warn({ err, runId: row.runId }, 'narrative event could not be published');
    }
  }

  /** Is the default provider usable now (a short-lived cached look, no model call)? */
  async #usable(): Promise<boolean> {
    try {
      const status = await this.#d.registry.current(this.#d.registry.defaultKind);
      return status.state === 'connected' || status.state === 'rate_limited';
    } catch {
      return false;
    }
  }

  #view(row: NarrativeRow | undefined, runId: string, currentHash: string | null): RunNarrative {
    if (!row) return NONE(runId);
    let content: { summary: NarrativeStatement[]; recommendations: NarrativeStatement[] } = {
      summary: [],
      recommendations: [],
    };
    // `generating` over an earlier narrative keeps showing it until the new one is ready.
    const shown =
      row.contentJson !== null && (row.status === 'ready' || row.status === 'generating');
    if (shown && row.contentJson !== null)
      try {
        content = JSON.parse(row.contentJson) as typeof content;
      } catch {
        content = { summary: [], recommendations: [] };
      }
    return {
      runId,
      status: row.status,
      providerKind: row.providerKind,
      model: row.model,
      generatedAt: shown ? row.finishedAt : null,
      summary: content.summary,
      recommendations: content.recommendations,
      droppedStatements: row.droppedStatements,
      stale:
        row.status === 'ready' && currentHash !== null && row.basisHash !== null
          ? row.basisHash !== currentHash
          : false,
      error: row.error,
      references: evidenceReferences([...content.summary, ...content.recommendations]),
    };
  }

  async get(runId: string): Promise<RunNarrative> {
    // A cheap existence check: the report is built only when staleness must be judged.
    if (!this.#d.runExists(runId)) throw new NotFoundError('Koşu bulunamadı');
    const row = this.#d.store.getNarrative(runId);
    // "Provider unavailable" was true when it was asked; once the provider is back the user
    // can generate again, so the stored state reads as "none" (the row is left as it was).
    if (row?.status === 'provider_unavailable' && (await this.#usable())) return NONE(runId);
    if (row?.status !== 'ready') return this.#view(row, runId, null);
    const report = await this.#d.report(runId);
    if (!report) throw new NotFoundError('Koşu bulunamadı');
    return this.#view(row, runId, narrativeDigest(report, this.#digestOptions(runId)).hash);
  }

  /** The answer to a request that finds a generation already starting or running. */
  #busy(runId: string): RunNarrative {
    return { ...this.#view(this.#d.store.getNarrative(runId), runId, null), status: 'generating' };
  }

  /**
   * Starts a generation and answers at once (`generating`). When the provider cannot be used
   * the answer is `provider_unavailable`: a state, not an error, and nothing else is affected.
   */
  async generate(runId: string, model: string | null): Promise<RunNarrative> {
    // Before the first await, so a second request cannot slip in between the checks.
    if (this.#live.has(runId) || this.#reserved.has(runId)) return this.#busy(runId);
    this.#reserved.add(runId);
    try {
      return await this.#generate(runId, model);
    } finally {
      this.#reserved.delete(runId);
    }
  }

  async #generate(runId: string, model: string | null): Promise<RunNarrative> {
    const report = await this.#d.report(runId);
    if (!report) throw new NotFoundError('Koşu bulunamadı');
    if (!isRunTerminal(report.technical.state))
      throw new ConflictError('Koşu bitmeden anlatım üretilemez');
    const existing = this.#d.store.getNarrative(runId);
    const digest = narrativeDigest(report, this.#digestOptions(runId));
    /** The last finished narrative: it stays until a new one is ready. */
    const previous =
      existing?.status === 'ready' && existing.contentJson !== null ? existing : null;

    const kind: ProviderKind = this.#d.registry.defaultKind;
    const provider = this.#d.registry.get(kind);
    const now = new Date().toISOString();
    let reason: string | null = null;
    if (!provider) reason = 'Model sağlayıcısı yapılandırılmamış.';
    else
      try {
        // A fresh look, not the cached state: a sign-out since the last call must show here as
        // "provider unavailable", not as a generation that fails half-way.
        const status = await this.#d.registry.check(kind);
        if (status.state !== 'connected' && status.state !== 'rate_limited')
          reason = redact(status.detail ?? 'Model sağlayıcısına ulaşılamıyor.', 400);
      } catch (err) {
        this.#d.logger.warn({ err }, 'provider status could not be read for the narrative');
        reason = 'Model sağlayıcısının durumu okunamadı.';
      }
    if (reason !== null || !provider) {
      const unavailable: NarrativeRow = {
        runId,
        status: 'provider_unavailable',
        providerKind: kind,
        model: null,
        contentJson: null,
        droppedStatements: 0,
        basisHash: null,
        error: reason,
        startedAt: now,
        finishedAt: now,
      };
      // An earlier finished narrative is kept; only the answer says the provider is away.
      if (existing?.status !== 'ready') this.#put(unavailable, report.run.conversationId);
      return this.#view(unavailable, runId, null);
    }

    const row: NarrativeRow = previous
      ? { ...previous, status: 'generating', error: null, startedAt: now }
      : {
          runId,
          status: 'generating',
          providerKind: kind,
          model,
          contentJson: null,
          droppedStatements: 0,
          basisHash: null,
          error: null,
          startedAt: now,
          finishedAt: null,
        };
    /** A failed attempt: the earlier narrative stands, with what went wrong this time. */
    const failed = (fields: Partial<NarrativeRow>, error: string | null): NarrativeRow =>
      previous
        ? {
            ...previous,
            error: `Yeni anlatım üretilemedi; önceki anlatım duruyor. ${error ?? ''}`.trim(),
          }
        : { ...row, ...fields, status: 'failed', error };
    this.#put(row, report.run.conversationId);
    const controller = new AbortController();
    this.#live.set(runId, controller);
    const timer = setTimeout(() => controller.abort(), GENERATION_TIMEOUT_MS);
    timer.unref();
    const work = (async () => {
      let structured: unknown;
      let text = '';
      let usedModel = model;
      let error: string | null = null;
      try {
        for await (const event of provider.stream({
          conversationId: `report-${runId}`,
          prompt: `Rapor özeti (JSON):\n${digest.text}`,
          model,
          session: { id: null, resumeAt: null },
          history: [],
          profile: {
            systemPrompt: SYSTEM_PROMPT,
            tools: [],
            maxTurns: 2,
            outputSchema: OUTPUT_SCHEMA,
          },
          ephemeral: true,
          signal: controller.signal,
        })) {
          if (event.type === 'structured') structured = event.value;
          else if (event.type === 'text') text += event.text;
          else if (event.type === 'model') usedModel = event.model;
          else if (event.type === 'error') error = redact(event.error.message, 400);
        }
      } catch (err) {
        this.#d.logger.warn({ err, runId }, 'narrative generation broke');
        error = 'Anlatım üretimi beklenmedik bir hatayla kesildi.';
      }
      if (controller.signal.aborted && error === null && structured === undefined)
        error = 'Anlatım üretimi zaman aşımına uğradı ya da durduruldu.';
      if (structured === undefined && error === null)
        try {
          structured = JSON.parse(text);
        } catch {
          error = 'Model yapılandırılmış bir sonuç döndürmedi.';
        }
      const finishedAt = new Date().toISOString();
      if (error !== null || structured === undefined) {
        this.#put(failed({ model: usedModel, finishedAt }, error), report.run.conversationId);
        return;
      }
      const checked = validateNarrative(structured, digest.aliases);
      if (checked.summary.length === 0) {
        this.#put(
          failed(
            { model: usedModel, droppedStatements: checked.dropped, finishedAt },
            'Modelin yazdığı cümlelerin hiçbiri rapordaki bir kayda dayanmıyordu; anlatım atıldı.',
          ),
          report.run.conversationId,
        );
        return;
      }
      this.#put(
        {
          ...row,
          model: usedModel,
          status: 'ready',
          error: null,
          basisHash: digest.hash,
          contentJson: JSON.stringify({
            summary: checked.summary,
            recommendations: checked.recommendations,
          }),
          droppedStatements: checked.dropped,
          finishedAt,
        },
        report.run.conversationId,
      );
    })()
      .catch((err: unknown) => {
        this.#d.logger.error({ err, runId }, 'narrative could not be stored');
      })
      .finally(() => {
        clearTimeout(timer);
        this.#live.delete(runId);
        this.#done.delete(runId);
      });
    this.#done.set(runId, work);
    return this.#view(row, runId, null);
  }

  /** Resolves when the generation in flight for the run (if any) has ended. Tests and scripts. */
  async settled(runId: string): Promise<void> {
    await this.#done.get(runId);
  }

  /** Startup: a generation the previous process left running can never finish. */
  recover(): number {
    return this.#d.store.failStaleNarratives(
      'Sunucu yeniden başladı; anlatım üretimi yarıda kaldı.',
      new Date().toISOString(),
    );
  }

  /** A-02: aborts every generation and waits for them at most `timeoutMs`. */
  async shutdown(timeoutMs = 3000): Promise<void> {
    for (const controller of this.#live.values()) controller.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.#done.values()]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }
}
