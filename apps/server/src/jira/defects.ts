/**
 * Local defect drafts and the guarded external write (`docs/JIRA.md`, "Hata taslağı ve yazma
 * koruması").
 *
 * A draft is created only from a FAILED case with at least one failed deterministic assertion
 * that has evidence. It lives in Studio's database, can be edited and cancelled, and is never
 * sent anywhere on its own.
 *
 * An external write (comment on an issue, or a new issue) needs ALL of:
 *  1. the connection's writes switched on by the user (default off);
 *  2. a per-write approval binding the exact site origin, operation, target and the sha256 of the
 *     exact request (origin + path + body) the user was shown;
 *  3. at execution, the recomputed request still hashing to the approved value.
 * Any edit of the draft invalidates its approvals. An unclear outcome (timeout, connection lost,
 * 5xx) marks the approval `ambiguous`; the next attempt first looks the write up in Jira by its
 * idempotency marker, so a retry never creates a second comment or issue.
 */
import { createHash, randomUUID } from 'node:crypto';
import { JiraApprovalRefusalReason } from '@studio/contracts';
import type {
  CreateJiraWriteApprovalRequest,
  JiraDefectDraft,
  TestRun,
  JiraWriteApproval,
  JiraWriteBlocker,
  JiraWritePreview,
  JiraWriteResult,
  JiraWriteTarget,
  UpdateJiraDefectDraftRequest,
} from '@studio/contracts';
import { ConflictError, NotFoundError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import { planReplay, usesEarlierVariable } from '../execution/replay.ts';
import { secretRefs } from '../execution/secrets.ts';
import type { RunStore } from '../execution/store.ts';
import type { Logger } from '../logger.ts';
import type { FetchLike } from './client.ts';
import { isJiraError, JiraError } from './errors.ts';
import type { JiraService } from './service.ts';
import { siteWriteAllowed } from './site.ts';
import type { JiraStore } from './store.ts';
import { sanitizeJiraText } from './text.ts';
import { JiraWriter, writeHash } from './writer.ts';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export interface DefectServiceOptions {
  store: JiraStore;
  jira: JiraService;
  runs: RunStore;
  bus: EventBus;
  logger: Logger;
  fetch?: FetchLike | undefined;
  writeTimeoutMs?: number | undefined;
  /**
   * After an unclear create, how long a lookup miss is NOT trusted (Jira search is eventually
   * consistent): re-sending is refused until this has passed since the approval became ambiguous.
   * Default 120 s. Comments are read directly, not searched, so this applies to `create_issue`.
   */
  settleMs?: number | undefined;
}

type Content = Pick<
  JiraDefectDraft,
  | 'title'
  | 'environment'
  | 'preconditions'
  | 'steps'
  | 'expected'
  | 'actual'
  | 'reproduction'
  | 'evidence'
>;

function contentHashOf(content: Content): string {
  return sha256(
    JSON.stringify([
      content.title,
      content.environment,
      content.steps,
      content.expected,
      content.actual,
      content.reproduction,
      content.evidence.map((e) => [e.evidenceId, e.sha256]),
      // Last, so a draft without preconditions keeps the order of the other parts.
      content.preconditions,
    ]),
  );
}

const clean = (text: string, max: number): string => sanitizeJiraText(text, max).text;

/**
 * Most specific first: the order of `JiraApprovalRefusalReason` (contracts), i.e. what the user
 * has to resolve first. An unsettled write outranks everything (nothing else can proceed until
 * it is looked up), a closed draft is final, a stale hash means the user saw an outdated
 * request (a fresh preview shows the rest), and the connection's switches come last.
 */
const byPrecedence = (a: JiraApprovalRefusalReason, b: JiraApprovalRefusalReason): number =>
  JiraApprovalRefusalReason.options.indexOf(a) - JiraApprovalRefusalReason.options.indexOf(b);

const LOCKED_TEXT =
  "Gerçek Jira'ya yazma ve yorum kapalı (K-122, varsayılan). Açmak için sunucu STUDIO_JIRA_WRITE=1 ile başlatılır; o zamana dek yalnız sınama kipindeki yerel sahte Jira'ya yazılır.";

const STALE_TEXT =
  'Onaylanan içerik güncel değil (taslak ya da hedef değişti). Önizlemeyi yenileyip yeniden onaylayın.';

function jsonText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export class DefectService {
  readonly #o: DefectServiceOptions;
  readonly #writer: JiraWriter;

  constructor(options: DefectServiceOptions) {
    this.#o = options;
    this.#writer = new JiraWriter({
      verify: (approvalId, contentHash) => {
        const approval = options.store.getApproval(approvalId);
        return approval?.status === 'executing' && approval.contentHash === contentHash;
      },
      allowOrigin: (origin) =>
        siteWriteAllowed(origin, options.jira.testMode, options.jira.siteWrites),
      fetch: options.fetch,
      timeoutMs: options.writeTimeoutMs,
    });
  }

  /** The writer, exposed for the refusal test only (it refuses without an executing approval). */
  get writer(): JiraWriter {
    return this.#writer;
  }

  #publish(draft: JiraDefectDraft): void {
    try {
      this.#o.bus.publish({
        type: 'jira.defect.changed',
        testRunId: draft.runId,
        payload: { draftId: draft.id, runId: draft.runId, status: draft.status },
      });
    } catch (err) {
      this.#o.logger.error({ err }, 'jira defect event could not be published');
    }
  }

  #publishApproval(approval: JiraWriteApproval): void {
    try {
      this.#o.bus.publish({
        type: 'jira.write.changed',
        payload: { approvalId: approval.id, draftId: approval.draftId, status: approval.status },
      });
    } catch (err) {
      this.#o.logger.error({ err }, 'jira write event could not be published');
    }
  }

  /* ---------------------------------- drafts --------------------------------- */

  /**
   * The case's preconditions, derived deterministically from what the run recorded (no model):
   *  - what the agent recorded as the defect's preconditions, if anything;
   *  - state: the earlier cases whose session this case continues (the rerun's setup walk,
   *    `rerun-predict.ts`) and the page it started on;
   *  - account: the names (never values) of the secret inputs its steps use;
   *  - data: whether it changes data and whether the environment allowed that.
   * One item per line. Empty when the run recorded none of these.
   */
  #preconditionsOf(run: TestRun, caseId: string): string {
    const { runs } = this.#o;
    const record = runs.replayOrigin(caseId) ?? runs.getCaseRecord(caseId);
    if (!record) return '';
    const own = runs.getCase(caseId);
    const lines: string[] = [...(own?.defect?.preconditions ?? [])];
    const steps = runs.listCaseSteps(record.testCase.id);
    const plan = planReplay(steps, null);
    if (record.startUrl !== null || usesEarlierVariable(plan)) {
      const setup = runs
        .listCases(record.testCase.runId)
        .filter(
          (earlier) =>
            earlier.index < record.testCase.index &&
            planReplay(
              runs.listCaseSteps(earlier.id),
              runs.getCaseRecord(earlier.id)?.startUrl ?? null,
            ).length > 0,
        );
      if (setup.length > 0)
        lines.push(
          `Önceki testlerin bıraktığı durumdan başlar: ${setup
            .slice(0, 10)
            .map((c) => `"${c.title}"`)
            .join(', ')}${setup.length > 10 ? ` ve ${setup.length - 10} test daha` : ''}.`,
        );
    }
    if (record.startUrl !== null) lines.push(`Başlangıç sayfası: ${record.startUrl}`);
    const secrets = [
      ...new Set(
        steps.flatMap(({ step }) =>
          step.action === null ? [] : secretRefs(JSON.stringify(step.action)),
        ),
      ),
    ];
    if (secrets.length > 0)
      lines.push(`Gerekli hesap bilgileri (yalnız gizli girdi adları): ${secrets.join(', ')}.`);
    if (record.testCase.hasSideEffects)
      lines.push(
        `Test veri değiştirir; ortamda veri değiştirme izni ${run.environment.allowWrites ? 'vardı' : 'yoktu'}.`,
      );
    return lines.map((line) => `- ${line.replace(/\s*\n\s*/g, ' ').trim()}`).join('\n');
  }

  create(runId: string, caseId: string): JiraDefectDraft {
    const { runs } = this.#o;
    const run = runs.getRun(runId);
    if (!run) throw new NotFoundError('Koşu bulunamadı');
    const testCase = runs.getCase(caseId);
    if (!testCase || testCase.runId !== runId) throw new NotFoundError('Test bulunamadı');
    if (testCase.result !== 'failed')
      throw new ConflictError('Hata taslağı yalnız başarısız (failed) test için oluşturulur');
    const failed = runs
      .listCaseAssertions(caseId)
      .map((item) => item.assertion)
      .filter(
        (a) => a.source === 'deterministic' && a.status === 'failed' && a.evidenceIds.length > 0,
      );
    if (failed.length === 0)
      throw new ConflictError(
        'Testte kanıtlı, başarısız deterministik doğrulama yok; taslak oluşturulmadı',
      );

    const evidenceIds = [...new Set(failed.flatMap((a) => a.evidenceIds))];
    const evidence = evidenceIds.flatMap((id) => {
      const item = runs.getEvidence(id);
      // Sensitive or missing evidence is never offered for sharing.
      if (!item || item.sensitive || item.missing) return [];
      return [
        { evidenceId: item.id, type: item.type, sha256: item.sha256, shareable: true as const },
      ];
    });
    const defect = testCase.defect;
    const steps =
      defect?.steps && defect.steps.length > 0
        ? defect.steps
        : runs
            .listCaseSteps(caseId)
            .map((s) => s.step)
            .filter((s) => s.kind === 'browser' || s.kind === 'http' || s.kind === 'assertion')
            .map((s) => s.title);
    const verification = testCase.verification;
    const reproduction = verification
      ? `${verification.failures}/${verification.attempts} yinelemede başarısız — sınıf: ${verification.classification}`
      : 'Yeniden doğrulanmadı (test.verify çalıştırılmadı).';
    const actual = failed
      .map((a) => `${a.description}: ${a.failureReason ?? `gerçekleşen ${jsonText(a.actual)}`}`)
      .join('\n');
    const link = this.#o.jira.runLinkRow(runId);
    const now = new Date().toISOString();
    const content: Content = {
      title: clean(defect?.title ?? `Başarısız: ${testCase.title}`, 255),
      environment: clean(
        defect?.environment ??
          `${run.environment.name} (${run.environment.baseUrl}, ${run.environment.kind})`,
        500,
      ),
      steps: steps.slice(0, 50).map((step) => clean(step, 500)),
      expected: clean(defect?.expected ?? testCase.expected, 2000),
      actual: clean(defect?.actual ?? actual, 2000),
      reproduction: clean(reproduction, 1000),
      evidence: evidence.slice(0, 50),
      preconditions: clean(this.#preconditionsOf(run, caseId), 2000),
    };
    const draft: JiraDefectDraft = {
      id: randomUUID(),
      runId,
      caseId,
      connectionId: link?.connectionId ?? null,
      issueKey: link?.issueKey ?? null,
      ...content,
      status: 'draft',
      contentHash: contentHashOf(content),
      published: null,
      createdAt: now,
      updatedAt: now,
    };
    this.#o.store.insertDraft(draft);
    this.#publish(draft);
    return draft;
  }

  get(id: string): JiraDefectDraft {
    const draft = this.#o.store.getDraft(id);
    if (!draft) throw new NotFoundError('Hata taslağı bulunamadı');
    return draft;
  }

  list(runId: string | null): JiraDefectDraft[] {
    return this.#o.store.listDrafts(runId);
  }

  update(id: string, patch: UpdateJiraDefectDraftRequest): JiraDefectDraft {
    const current = this.get(id);
    if (current.status !== 'draft') throw new ConflictError('Yalnız açık taslak düzenlenebilir');
    if (this.#o.store.hasAmbiguousApproval(id))
      throw new ConflictError(
        "Bu taslağın sonucu belirsiz bir yazması var; önce o yazmayı yeniden yürütün (önce Jira'da aranır).",
      );
    const content: Content = {
      title: patch.title !== undefined ? clean(patch.title, 255) : current.title,
      environment:
        patch.environment !== undefined ? clean(patch.environment, 500) : current.environment,
      steps: patch.steps !== undefined ? patch.steps.map((s) => clean(s, 500)) : current.steps,
      expected: patch.expected !== undefined ? clean(patch.expected, 2000) : current.expected,
      actual: patch.actual !== undefined ? clean(patch.actual, 2000) : current.actual,
      reproduction:
        patch.reproduction !== undefined ? clean(patch.reproduction, 1000) : current.reproduction,
      preconditions:
        patch.preconditions !== undefined
          ? clean(patch.preconditions, 2000)
          : current.preconditions,
      evidence: current.evidence,
    };
    const next: JiraDefectDraft = {
      ...current,
      ...content,
      contentHash: contentHashOf(content),
      updatedAt: new Date().toISOString(),
    };
    this.#o.store.transaction(() => {
      this.#o.store.updateDraft(next);
      if (next.contentHash !== current.contentHash)
        this.#o.store.invalidateApprovals(id, 'Taslak içeriği değişti; yeni onay gerekir');
    });
    this.#publish(next);
    return next;
  }

  cancel(id: string): JiraDefectDraft {
    const current = this.get(id);
    if (current.status === 'cancelled') return current;
    if (current.status === 'published')
      throw new ConflictError('Yayınlanmış taslak iptal edilemez');
    if (this.#o.store.hasAmbiguousApproval(id))
      throw new ConflictError('Sonucu belirsiz bir yazma var; önce o yazmayı sonuçlandırın.');
    const next: JiraDefectDraft = {
      ...current,
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
    };
    this.#o.store.transaction(() => {
      this.#o.store.updateDraft(next);
      this.#o.store.invalidateApprovals(id, 'Taslak iptal edildi');
    });
    this.#publish(next);
    return next;
  }

  /* ----------------------------- write: preview ------------------------------ */

  #body(draft: JiraDefectDraft, idempotencyKey: string): string[] {
    return [
      `[JARQA Studio hata taslağı] ${draft.title}`,
      `Ortam: ${draft.environment}`,
      'Ön koşullar:',
      ...(draft.preconditions.trim() === ''
        ? ['belirtilmedi']
        : draft.preconditions.split('\n').filter((line) => line.trim() !== '')),
      'Adımlar:',
      ...draft.steps.map((step, i) => `${i + 1}. ${step}`),
      `Beklenen: ${draft.expected}`,
      `Gerçekleşen: ${draft.actual}`,
      `Yeniden deneme: ${draft.reproduction}`,
      `Kanıt (Studio'da, sha256): ${draft.evidence.map((e) => `${e.type} ${e.sha256?.slice(0, 12) ?? '?'}`).join(', ') || 'yok'}`,
      `Kaynak: JARQA Studio koşusu ${draft.runId}, test ${draft.caseId}`,
      `[jarqa-studio:${idempotencyKey}]`,
    ];
  }

  #request(
    draft: JiraDefectDraft,
    target: JiraWriteTarget,
    row: { basePath: string; deployment: 'cloud' | 'data_center' },
  ): { path: string; body: string; idempotencyKey: string } {
    const cloud = row.deployment === 'cloud';
    // The API target's base path: `''`, a Data Center context path, or the gateway's
    // `/ex/jira/<cloudId>` for a scoped token.
    const api = `${row.basePath}/rest/api/${cloud ? '3' : '2'}`;
    const idempotencyKey = sha256(
      [
        draft.id,
        target.operation,
        target.issueKey ?? '',
        target.projectKey ?? '',
        target.issueType ?? '',
        draft.contentHash,
      ].join('\n'),
    ).slice(0, 16);
    const lines = this.#body(draft, idempotencyKey);
    const text = lines.join('\n');
    const doc = {
      version: 1,
      type: 'doc',
      content: lines.map((line) => ({
        type: 'paragraph',
        content: line === '' ? [] : [{ type: 'text', text: line }],
      })),
    };
    const description = cloud ? doc : text;
    if (target.operation === 'comment' ? !target.issueKey : !target.projectKey)
      throw new JiraError(
        'jira_write_refused',
        'Yazma hedefi eksik (kayıt anahtarı ya da proje).',
        {
          reason: 'target_mismatch',
        },
      );
    if (target.operation === 'comment')
      return {
        path: `${api}/issue/${encodeURIComponent(target.issueKey ?? '')}/comment`,
        body: JSON.stringify({ body: description }),
        idempotencyKey,
      };
    return {
      path: `${api}/issue`,
      body: JSON.stringify({
        fields: {
          project: { key: target.projectKey },
          issuetype: { name: target.issueType ?? 'Bug' },
          summary: draft.title,
          description,
          labels: ['jarqa-studio', `jarqa-${idempotencyKey}`],
        },
      }),
      idempotencyKey,
    };
  }

  /**
   * The exact request a write would send, for the user to see and approve. Sends nothing.
   * `credential_missing` comes from the secure store as it is now, not from the stored flag
   * (K-124): a token removed from the keychain blocks the preview and the approval at once.
   */
  async preview(draftId: string, target: JiraWriteTarget): Promise<JiraWritePreview> {
    const draft = this.get(draftId);
    const connection = await this.#o.jira.readConnection(target.connectionId);
    // The exact request: to the site, or for a scoped token to the Atlassian gateway.
    const { site } = this.#o.jira.apiTarget(target.connectionId);
    const origin = site.origin;
    const request = this.#request(draft, target, {
      basePath: site.basePath,
      deployment: connection.deployment,
    });
    const found: Array<{ reason: JiraWriteBlocker; text: string }> = [];
    if (connection.writes !== 'enabled')
      found.push({
        reason: 'writes_disabled',
        text: 'Bu bağlantıda dış yazma kapalı (varsayılan). Bağlantı ayarından açılmadan yazılamaz.',
      });
    if (!connection.credentialStored)
      found.push({ reason: 'credential_missing', text: 'Bağlantının belirteci yok.' });
    if (!siteWriteAllowed(origin, this.#o.jira.testMode, this.#o.jira.siteWrites))
      found.push({ reason: 'site_write_locked', text: LOCKED_TEXT });
    if (draft.status !== 'draft')
      found.push({
        reason: 'draft_closed',
        text: 'Taslak açık değil (iptal edilmiş ya da yayınlanmış).',
      });
    if (this.#o.store.hasAmbiguousApproval(draftId))
      found.push({
        reason: 'unsettled',
        text: 'Sonucu belirsiz bir yazma var; önce onu yeniden yürütün.',
      });
    found.sort((a, b) => byPrecedence(a.reason, b.reason));
    return {
      draftId,
      target: {
        connectionId: target.connectionId,
        operation: target.operation,
        issueKey: target.issueKey,
        projectKey: target.projectKey,
        issueType: target.issueType,
      },
      siteOrigin: origin,
      method: 'POST',
      path: request.path,
      body: request.body,
      contentHash: writeHash(origin, request.path, request.body),
      idempotencyKey: request.idempotencyKey,
      writesEnabled: connection.writes === 'enabled',
      blockers: found.map((b) => b.text),
      blockerReasons: found.map((b) => b.reason),
    };
  }

  /* ----------------------------- write: approval ----------------------------- */

  async approve(
    draftId: string,
    request: CreateJiraWriteApprovalRequest,
  ): Promise<JiraWriteApproval> {
    const target: JiraWriteTarget = {
      connectionId: request.connectionId,
      operation: request.operation,
      issueKey: request.issueKey,
      projectKey: request.projectKey,
      issueType: request.issueType,
    };
    const preview = await this.preview(draftId, target);
    // Every reason that applies, most specific first; the first is THE reason (`docs/JIRA.md`).
    const refusals: Array<{ reason: JiraApprovalRefusalReason; text: string }> =
      preview.blockerReasons.map((reason, i) => ({ reason, text: preview.blockers[i] ?? '' }));
    if (preview.contentHash !== request.contentHash)
      refusals.push({ reason: 'stale_approval', text: STALE_TEXT });
    refusals.sort((a, b) => byPrecedence(a.reason, b.reason));
    const first = refusals[0];
    if (first !== undefined)
      throw new JiraError('jira_write_refused', refusals.map((r) => r.text).join(' '), {
        reason: first.reason,
        reasons: refusals.map((r) => r.reason),
      });
    const now = new Date().toISOString();
    const approval: JiraWriteApproval = {
      id: randomUUID(),
      draftId,
      connectionId: request.connectionId,
      siteOrigin: preview.siteOrigin,
      operation: request.operation,
      issueKey: request.issueKey,
      projectKey: request.projectKey,
      issueType: request.issueType,
      contentHash: preview.contentHash,
      idempotencyKey: preview.idempotencyKey,
      status: 'approved',
      remote: null,
      detail: null,
      createdAt: now,
      updatedAt: now,
    };
    // At most one live approval per draft: a new one replaces any older, not-yet-executed one.
    // Checked and written in one synchronous transaction, so two approvals cannot both pass.
    const superseded = this.#o.store.transaction(() => {
      if (this.#o.store.hasAmbiguousApproval(draftId))
        throw new JiraError(
          'jira_write_refused',
          'Bu taslağın sonucu belirsiz ya da süren bir yazması var; önce onu sonuçlandırın.',
          { reason: 'unsettled', reasons: ['unsettled'] },
        );
      const replaced = this.#o.store.invalidateApprovals(draftId, 'Yerine yeni onay verildi');
      this.#o.store.insertApproval(approval);
      return replaced;
    });
    for (const id of superseded) this.#publishApproval(this.#approval(id));
    this.#o.logger.info(
      {
        approvalId: approval.id,
        draftId,
        operation: approval.operation,
        connectionId: approval.connectionId,
      },
      'jira write approved by the user',
    );
    this.#publishApproval(approval);
    return approval;
  }

  approvals(draftId: string): JiraWriteApproval[] {
    this.get(draftId);
    return this.#o.store.listApprovals(draftId);
  }

  #approval(id: string): JiraWriteApproval {
    const approval = this.#o.store.getApproval(id);
    if (!approval) throw new NotFoundError('Yazma onayı bulunamadı');
    return approval;
  }

  /** Looks up an earlier write by its idempotency marker. Read-only (GET). */
  async #lookup(approval: JiraWriteApproval): Promise<{ id: string; key: string | null } | null> {
    const { client } = await this.#o.jira.clientFor(approval.connectionId);
    const marker = `jarqa-studio:${approval.idempotencyKey}`;
    if (approval.operation === 'comment') {
      // Newest first: the write, if it happened, is after the approval; old comments are irrelevant.
      const page = await client.comments(approval.issueKey ?? '', 200, undefined, 'newest');
      const since = Date.parse(approval.createdAt) - 5 * 60_000;
      for (const comment of page.comments) {
        const record = (comment ?? {}) as Record<string, unknown>;
        if (JSON.stringify(record.body ?? '').includes(marker))
          return { id: String(record.id ?? '').slice(0, 80), key: null };
        // Older than the approval (with clock-skew slack): the rest is older still.
        const created = typeof record.created === 'string' ? Date.parse(record.created) : NaN;
        if (Number.isFinite(created) && created < since) break;
      }
      return null;
    }
    const found = await client.search(`labels = "jarqa-${approval.idempotencyKey}"`, 5);
    const first = (found.issues ?? [])[0] as Record<string, unknown> | undefined;
    return first
      ? { id: String(first.id ?? ''), key: typeof first.key === 'string' ? first.key : null }
      : null;
  }

  #consume(
    approval: JiraWriteApproval,
    remote: { id: string; key: string | null },
  ): JiraWriteApproval {
    const draft = this.get(approval.draftId);
    this.#o.store.transaction(() => {
      this.#o.store.transitionApproval(approval.id, ['executing', 'ambiguous'], 'consumed', {
        remoteId: remote.id,
        remoteKey: remote.key,
        detail: null,
      });
      this.#o.store.updateDraft({
        ...draft,
        status: 'published',
        published: {
          operation: approval.operation,
          remoteId: remote.id.slice(0, 80),
          remoteKey: remote.key,
          at: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      });
    });
    this.#publish(this.get(approval.draftId));
    const done = this.#approval(approval.id);
    this.#publishApproval(done);
    return done;
  }

  /** Executes one approved write. Re-verifies everything; never sends twice. */
  async execute(approvalId: string): Promise<JiraWriteResult> {
    const approval = this.#approval(approvalId);
    const refuse = (
      message: string,
      reason:
        'stale_approval' | 'writes_disabled' | 'not_approved' | 'unsettled' | 'site_write_locked',
    ): JiraError => new JiraError('jira_write_refused', message, { reason });
    if (approval.status !== 'approved' && approval.status !== 'ambiguous')
      throw refuse(`Bu onay kullanılamaz (durum: ${approval.status}).`, 'not_approved');
    const draft = this.get(approval.draftId);
    if (draft.status !== 'draft') throw refuse('Taslak açık değil.', 'not_approved');
    const target: JiraWriteTarget = {
      connectionId: approval.connectionId,
      operation: approval.operation,
      issueKey: approval.issueKey,
      projectKey: approval.projectKey,
      issueType: approval.issueType,
    };
    const preview = await this.preview(approval.draftId, target);
    if (!preview.writesEnabled) {
      this.#o.store.transitionApproval(approvalId, ['approved'], 'invalidated', {
        detail: 'Dış yazma kapalı',
      });
      throw refuse('Bu bağlantıda dış yazma kapalı; yazılmadı.', 'writes_disabled');
    }
    if (
      preview.contentHash !== approval.contentHash ||
      preview.siteOrigin !== approval.siteOrigin
    ) {
      this.#o.store.transitionApproval(approvalId, ['approved'], 'invalidated', {
        detail: 'İçerik değişti',
      });
      throw refuse(
        'İçerik ya da hedef onaydan sonra değişti; yeni onay gerekir.',
        'stale_approval',
      );
    }
    // K-122: nothing goes to a locked site, not even the look-up of an earlier attempt.
    if (preview.blockerReasons.includes('site_write_locked')) {
      this.#o.store.transitionApproval(approvalId, ['approved'], 'invalidated', {
        detail: 'Site yazmaya kilitli (K-122)',
      });
      throw refuse(LOCKED_TEXT, 'site_write_locked');
    }

    if (approval.status === 'ambiguous') {
      // The earlier attempt may have written: look it up before anything is sent again.
      const found = await this.#lookup(approval);
      if (found) return { approval: this.#consume(approval, found), outcome: 'already_exists' };
      const settleMs = this.#o.settleMs ?? 120_000;
      const since = Date.now() - Date.parse(approval.updatedAt);
      if (approval.operation === 'create_issue' && since < settleMs)
        throw refuse(
          `Önceki deneme sonuçlanmadı ve Jira araması henüz güncel olmayabilir; çift kayıt açmamak için ${Math.ceil((settleMs - since) / 1000)} sn sonra yeniden deneyin.`,
          'unsettled',
        );
    }
    // Everything that can fail before sending is resolved BEFORE the approval leaves its state:
    // an error here leaves it as it was (never stuck in `executing`).
    await this.#o.jira.clientFor(approval.connectionId);
    const { site: apiSite } = this.#o.jira.apiTarget(approval.connectionId);
    const authRow = await this.#o.jira.authFor(approval.connectionId);

    // The claim: one synchronous transaction checks the draft is still open, that no OTHER
    // approval of this draft is in flight or unsettled, and moves this one to `executing` (CAS).
    // Two concurrent executes (same or different approvals) cannot both pass.
    const claim = this.#o.store.transaction((): 'ok' | 'draft_closed' | 'busy' | 'raced' => {
      if (this.#o.store.getDraft(approval.draftId)?.status !== 'draft') return 'draft_closed';
      if (this.#o.store.otherUnsettledApproval(approval.draftId, approvalId)) return 'busy';
      return this.#o.store.transitionApproval(approvalId, [approval.status], 'executing')
        ? 'ok'
        : 'raced';
    });
    if (claim === 'draft_closed') throw refuse('Taslak açık değil.', 'not_approved');
    if (claim === 'busy')
      throw refuse(
        'Bu taslağın başka bir yazması sürüyor ya da sonucu belirsiz; önce o sonuçlanmalı.',
        'unsettled',
      );
    if (claim === 'raced') throw new ConflictError('Bu onay şu anda başka bir istekle yürütülüyor');
    this.#publishApproval(this.#approval(approvalId));

    let status: number;
    let json: Record<string, unknown> | null;
    try {
      ({ status, json } = await this.#writer.post({
        approvalId,
        site: apiSite,
        auth: authRow,
        path: preview.path,
        body: preview.body,
        contentHash: preview.contentHash,
      }));
    } catch (err) {
      const refused = isJiraError(err) && err.jiraCode === 'jira_write_refused';
      this.#o.store.transitionApproval(
        approvalId,
        ['executing'],
        refused ? 'failed' : 'ambiguous',
        {
          detail: isJiraError(err) ? err.message.slice(0, 500) : 'Bilinmeyen hata',
        },
      );
      this.#publishApproval(this.#approval(approvalId));
      throw err;
    }
    if (status >= 200 && status < 300) {
      const remote = {
        id: String(json?.id ?? ''),
        key: typeof json?.key === 'string' ? json.key : null,
      };
      return { approval: this.#consume(this.#approval(approvalId), remote), outcome: 'created' };
    }
    // 429: Jira refused before processing; the approval stays usable. 5xx: unknown → ambiguous.
    const next = status === 429 ? 'approved' : status >= 500 ? 'ambiguous' : 'failed';
    this.#o.store.transitionApproval(approvalId, ['executing'], next, {
      detail: `Jira yazmayı ${status} ile yanıtladı`,
    });
    this.#publishApproval(this.#approval(approvalId));
    throw new JiraError(
      status === 429
        ? 'jira_rate_limited'
        : status >= 500
          ? 'jira_unavailable'
          : 'jira_write_refused',
      status >= 500
        ? "Jira yazmayı sunucu hatasıyla yanıtladı; yazılıp yazılmadığı belirsiz. Yeniden yürütmede önce Jira'da aranır."
        : `Jira yazmayı reddetti (${status}).`,
      { httpStatus: status },
    );
  }
}
