/**
 * The Jira module's core (`docs/JIRA.md`): connections, issue reading and sanitising, criteria,
 * open questions, the conversation's focus issue, run linking with an immutable snapshot, change
 * detection. Read-only towards Jira: every request goes through `JiraReadClient` (GET only).
 */
import { randomUUID } from 'node:crypto';
import {
  CONVERSATION_JIRA_READS_MAX,
  JIRA_QUESTION_ANSWER_MAX,
  JIRA_AUTH_METHODS_FOR,
  JIRA_AUTH_NEEDS_EMAIL,
  JIRA_REGRESSION_CANDIDATES_MAX,
  JIRA_CONTENT_HASH_VERSION,
  JIRA_CUSTOM_FIELDS_MAX,
  JIRA_PROJECTS_MAX,
  JIRA_RELATED_MAX,
  JiraCustomFieldId,
  JiraIssue,
  JiraIssueId,
  JiraIssueKey,
  JiraProjectKey,
  JiraProjectListResponse,
  JiraRelated,
  jiraSourceId,
} from '@studio/contracts';
import type {
  ConversationJiraContext,
  CreateJiraConnectionRequest,
  Environment,
  JiraAuthMethod,
  JiraContentPolicy,
  ExecutionEvent,
  JiraConnection,
  JiraConnectionState,
  JiraCriterion,
  JiraFieldInfo,
  JiraIssueAnalysis,
  JiraIssueDiff,
  JiraIssueRead,
  JiraIssueRef,
  JiraOpenQuestion,
  JiraRecheckResponse,
  JiraRegressionCandidate,
  JiraRelatedKind,
  JiraRequirementSource,
  JiraResolveResponse,
  JiraRunLink,
  JiraSourceDocument,
  PutJiraCredentialRequest,
  ReportVerdict,
  RunReport,
  TestRun,
  UpdateJiraConnectionRequest,
} from '@studio/contracts';
import { bitriseLinksOf } from '../app-builds/links.ts';
import type { BitriseRef, BitriseRefs, BitriseRefsOptions } from '../app-builds/types.ts';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { designLinkKey, designLinksOf, LINKS_MAX } from '../sources/links.ts';
import type {
  IssueAttachment,
  IssueSourceLink,
  IssueSourceMaterial,
  IssueSourceOptions,
} from '../sources/types.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { AttachmentRefused, JiraReadClient } from './client.ts';
import type { FetchLike, JiraAuth, JiraClientOptions } from './client.ts';
import type { JiraCredentials } from './credentials.ts';
import {
  buildCriteria,
  descriptionSection,
  findConflicts,
  mappedFields,
  matchEnvironment,
  proposalCriterion,
  questionId,
  serverQuestions,
} from './criteria.ts';
import type { CriteriaSource } from './criteria.ts';
import { isJiraError, JiraError } from './errors.ts';
import { gatewayTarget, isCloudSite, kindDiscoveryAllowed, resolveCloudId } from './gateway.ts';
import { issueKeyOfUrl, issueKeysIn, normalizeSite, parseIssueRefs, siteOf } from './site.ts';
import type { KnownSite, NormalizedSite, SitePolicy } from './site.ts';
import type { ConnectionRow, JiraStore } from './store.ts';
import { toConnection } from './store.ts';
import { requirementStatus } from '../reports/traceability.ts';
import type { TraceRequirementSet } from '../reports/traceability.ts';
import { analyzeIssue } from './analysis.ts';
import { PersonMasker } from './pii.ts';
import { adfToText, fieldToText, sanitizeJiraText, wikiToText } from './text.ts';
import { descriptionToMarkdown, textToMarkdown } from './markdown.ts';
import { allowsExternalModel } from './policy.ts';
import { contentChanged, contentHashOf, toSourceDocument } from './source.ts';

export interface JiraServiceOptions {
  store: JiraStore;
  credentials: JiraCredentials;
  policy: SitePolicy;
  /**
   * Atlassian gateway origin for scoped-token connections: `https://api.atlassian.com`, or in
   * Jira test mode a loopback mock (`STUDIO_JIRA_GATEWAY_BASE`, `gateway.ts`).
   */
  gatewayOrigin: string;
  bus: EventBus;
  logger: Logger;
  environments: () => Environment[];
  /** K-428: the names in an environment's vault, never a value. Absent: no vault here. */
  vaultNames?: ((environmentId: string) => Promise<readonly string[]>) | undefined;
  runs: { getRun(id: string): TestRun | undefined };
  /** The run's report (FAZ 6), for criterion → scenario → assertion → evidence. */
  report?: ((runId: string) => Promise<RunReport | undefined>) | undefined;
  /** The FAZ 6 verdict of each run (`listVerdicts` → `decideVerdict`), for regression candidates. */
  verdicts?: ((runs: readonly TestRun[]) => Map<string, ReportVerdict>) | undefined;
  fetch?: FetchLike | undefined;
  /** Timeouts and retry tuning (tests shorten them). */
  client?: Pick<JiraClientOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'maxDelayMs'>;
  /**
   * The account ids that write Bitrise's automatic comments
   * (`AppBuildDefinitionFile.automaticCommentAuthors`). Without them no comment is automatic.
   */
  automaticCommentAuthors?: readonly string[] | undefined;
  /** #227: called once a connection is stored, before its first check (`relink.ts`). */
  onConnectionAdded?: ((connectionId: string) => void) | undefined;
}

/** How an open question's kind is named in the user's answer message (E-02, K-150). */
const QUESTION_KIND_TEXT: Record<JiraOpenQuestion['kind'], string> = {
  environment: 'ortam',
  account: 'hesap',
  expected_behaviour: 'beklenen davranış',
  conflict: 'çelişki',
  ambiguity: 'belirsizlik',
  other: 'diğer',
};

const BASE_FIELDS = [
  'summary',
  'description',
  'status',
  'issuetype',
  'priority',
  'labels',
  'components',
  'fixVersions',
  'created',
  'updated',
  'attachment',
  'subtasks',
  'issuelinks',
  'project',
  'resolution',
  'resolutiondate',
  'parent',
  'security',
];

/** Data Center "Epic Link" field type (K-117); its id differs per site. */
const EPIC_LINK_SCHEMA = 'com.pyxis.greenhopper.jira:gh-epic-link';
/** `bitriseRefs`: the newest comments read per issue, and the related issues read at most. */
const BITRISE_COMMENTS_MAX = 200;
const BITRISE_RELATED_MAX = 10;
/** K-441: how many of an issue's newest comments are searched for design links. */
const SOURCE_COMMENTS_MAX = 100;
/** Attachments and web links of an issue looked at for its sources; more makes it `incomplete`. */
const SOURCE_ATTACHMENTS_MAX = 200;
const SOURCE_REMOTE_LINKS_MAX = 100;
/**
 * K-442: where Jira Cloud may send an attachment download once it leaves the site. Atlassian's
 * reference does not name the host of the `303`; these are the media hosts its "IP addresses and
 * domains" page lists. The credential never goes there (`JiraReadClient.download`).
 */
const ATLASSIAN_MEDIA_HOSTS = ['api.media.atlassian.com'];
const ATLASSIAN_MEDIA_SUFFIXES = ['.atl-paas.net'];

/** K-442: `https`, no port, no user info, one of Atlassian's media hosts; the local mock in test mode. */
export function atlassianMediaAllowed(url: URL, testMode: boolean): boolean {
  if (url.username !== '' || url.password !== '') return false;
  if (testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1') return true;
  if (url.protocol !== 'https:' || url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  return (
    ATLASSIAN_MEDIA_HOSTS.includes(host) ||
    ATLASSIAN_MEDIA_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

/** How long a connection's discovered Epic Link field id is reused. */
const FIELD_META_TTL_MS = 10 * 60_000;

/**
 * A comment the account may see but whose audience Jira restricted (a role or group
 * `visibility`, or a Service Management internal note): never shown, stored or sent on.
 */
function restrictedComment(record: Record<string, unknown>): boolean {
  const visibility = record.visibility;
  if (visibility !== undefined && visibility !== null) return true;
  return record.jsdPublic === false;
}

/**
 * Whether Bitrise's shared account wrote the comment and nobody else changed it since. A person
 * who can edit it could otherwise put their own link under the shared account's name. An unknown
 * writer or editor is not the shared account. Data Center gives no account ids: always false there.
 */
function writtenBySharedAccount(
  { author, updateAuthor }: Record<string, unknown>,
  accounts: ReadonlySet<unknown>,
): boolean {
  const shared = (person: unknown): boolean =>
    accounts.has((person as { accountId?: unknown } | null | undefined)?.accountId);
  return shared(author) && ((updateAuthor ?? null) === null || shared(updateAuthor));
}

/** Cloud: parent issue type at hierarchy level 1 is an epic; without a level, by name. */
function isEpicType(issueType: unknown): boolean {
  if (!issueType || typeof issueType !== 'object') return false;
  const record = issueType as Record<string, unknown>;
  if (typeof record.hierarchyLevel === 'number') return record.hierarchyLevel === 1;
  return typeof record.name === 'string' && /^(epic|epik)$/i.test(record.name.trim());
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
/** An ISO-8601 time from Jira, or null: nothing else from a Jira date field is kept. */
export function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value))
    return null;
  return Number.isFinite(Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))) ? value : null;
}

/** The same time in UTC (`2026-10-14T09:30:00.000Z`), or null. */
function utcTime(value: unknown): string | null {
  const time = isoTime(value)?.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  return time === undefined ? null : new Date(time).toISOString();
}

/** A Jira object id (digits in practice); anything else becomes empty. */
function remoteId(value: unknown): string {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
  return /^[A-Za-z0-9_-]{1,40}$/.test(text) ? text : '';
}

function mimeOf(value: unknown): string | null {
  return typeof value === 'string' &&
    /^[A-Za-z0-9!#$&^_.+-]{1,60}\/[A-Za-z0-9!#$&^_.+-]{1,60}$/.test(value)
    ? value
    : null;
}

function nameOf(value: unknown): string | null {
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return str(record.name) ?? str(record.value) ?? null;
  }
  return null;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const STATE_FOR: Record<string, JiraConnectionState> = {
  jira_auth_invalid: 'invalid_credentials',
  jira_forbidden: 'forbidden',
  jira_rate_limited: 'rate_limited',
  jira_unavailable: 'unreachable',
  jira_site_not_allowed: 'site_not_allowed',
  jira_not_configured: 'no_credential',
  jira_scope_missing: 'scope_missing',
};

/** Which keychain entries an auth method uses: e-mail + token (Basic) or token only (Bearer). */
function authKind(method: JiraAuthMethod): JiraAuth['kind'] {
  return JIRA_AUTH_NEEDS_EMAIL[method] ? 'basic' : 'bearer';
}

export class JiraService {
  readonly #o: JiraServiceOptions;
  readonly #automaticCommentAuthors: ReadonlySet<unknown>;
  /** Per connection: the Data Center Epic Link field id (`/field`), and when it was looked up. */
  readonly #fieldMeta = new Map<string, { epicLink: string | null; at: number }>();

  constructor(options: JiraServiceOptions) {
    this.#o = options;
    this.#automaticCommentAuthors = new Set(options.automaticCommentAuthors);
  }

  /** `STUDIO_JIRA_WRITE=1`: real sites are writable (K-122 lock opened by the installer). */
  get siteWrites(): boolean {
    return this.#o.policy.siteWrites === true;
  }

  get testMode(): boolean {
    return this.#o.policy.testMode;
  }

  get secureStoreAvailable(): boolean {
    return this.#o.credentials.available;
  }

  /** Assigned after construction: the reports module exists later than the jira module may. */
  useReports(report: (runId: string) => Promise<RunReport | undefined>): void {
    this.#o.report = report;
  }

  /** Assigned after construction, like `useReports`: the FAZ 6 verdict rules live there. */
  useVerdicts(verdicts: (runs: readonly TestRun[]) => Map<string, ReportVerdict>): void {
    this.#o.verdicts = verdicts;
  }

  #publish(input: Parameters<EventBus['publish']>[0]): void {
    try {
      this.#o.bus.publish(input);
    } catch (err) {
      this.#o.logger.error({ err, type: input.type }, 'jira event could not be published');
    }
  }

  /* ------------------------------ connections ------------------------------ */

  listConnections(): JiraConnection[] {
    return this.#o.store.listConnections().map((row) => toConnection(row, this.#o.gatewayOrigin));
  }

  #row(id: string): ConnectionRow {
    const row = this.#o.store.getConnection(id);
    if (!row) throw new NotFoundError('Jira bağlantısı bulunamadı');
    return row;
  }

  getConnection(id: string): JiraConnection {
    return toConnection(this.#row(id), this.#o.gatewayOrigin);
  }

  /**
   * `credentialStored` as the secure store has it NOW (K-124): the user can remove the keychain
   * entry outside Studio, and the stored flag would otherwise say "stored" until the next check.
   * A presence check only (no secret is read where the store allows it); a change is recorded on
   * the connection (gone: state `no_credential`; back: `not_checked`) and announced.
   */
  async #syncCredential(id: string): Promise<void> {
    const before = this.#row(id);
    const present = await this.#o.credentials.present(id, authKind(before.authMethod));
    // Re-read after the await: a create, credential update or delete may have run meanwhile.
    const row = this.#o.store.getConnection(id);
    if (!row || row.credentialStored === present) return;
    this.#o.store.updateConnection(id, {
      credentialStored: present,
      state: present ? 'not_checked' : 'no_credential',
      stateDetail: present
        ? null
        : 'Belirteç güvenli depoda yok; "Belirteci değiştir" ile yeniden girin.',
    });
    this.#o.logger.warn(
      { connectionId: id, credentialStored: present },
      'jira credential presence changed outside Studio',
    );
    this.#publish({
      type: 'jira.connection.changed',
      payload: { connectionId: id, deleted: false },
    });
  }

  /** `getConnection` with `credentialStored` checked against the secure store. */
  async readConnection(id: string): Promise<JiraConnection> {
    await this.#syncCredential(id);
    return this.getConnection(id);
  }

  /** `listConnections` with every `credentialStored` checked against the secure store. */
  async readConnections(): Promise<JiraConnection[]> {
    await Promise.all(
      this.#o.store.listConnections().map((row) =>
        this.#syncCredential(row.id).catch((err: unknown) => {
          if (!(err instanceof NotFoundError)) throw err;
        }),
      ),
    );
    return this.listConnections();
  }

  #sites(): KnownSite[] {
    return this.#o.store.listConnections().map((row) => ({
      id: row.id,
      label: row.accountLabel,
      baseUrl: row.baseUrl,
      origin: row.origin,
      basePath: row.baseUrl.slice(row.origin.length),
    }));
  }

  #authOf(
    request: { email?: string | undefined; token: string },
    row: Pick<ConnectionRow, 'authMethod'>,
  ): JiraAuth {
    if (JIRA_AUTH_NEEDS_EMAIL[row.authMethod]) {
      if (request.email === undefined)
        throw new ValidationError([
          { path: 'body.email', message: 'Cloud için e-posta gerekli (kayıtlı e-posta yok)' },
        ]);
      return { kind: 'basic', email: request.email, token: request.token };
    }
    if (request.email !== undefined)
      throw new ValidationError([{ path: 'body.email', message: 'PAT ile e-posta verilmez' }]);
    return { kind: 'bearer', token: request.token };
  }

  #requireSecureStore(): void {
    if (!this.#o.credentials.available)
      throw new AppError(
        'provider_unavailable',
        503,
        'Bu makinede güvenli kimlik deposu (anahtar zinciri) yok; Jira belirteci saklanamaz.',
      );
  }

  async createConnection(request: CreateJiraConnectionRequest): Promise<JiraConnection> {
    this.#requireSecureStore();
    const site = normalizeSite(request.baseUrl, this.#o.policy);
    if (!JIRA_AUTH_METHODS_FOR[request.deployment].includes(request.authMethod))
      throw new ValidationError([{ path: 'body.authMethod', message: 'Kurulum türüne uymuyor' }]);
    const scoped = request.authMethod === 'scoped_api_token';
    if (scoped && !isCloudSite(site, this.#o.policy.testMode))
      throw new JiraError(
        'jira_site_not_allowed',
        'Kapsamlı API belirteci yalnız https://<ad>.atlassian.net biçimindeki (bağlam yolu olmayan) Atlassian Cloud sitesiyle kullanılır.',
        { reason: 'unknown_site' },
      );
    if (this.#o.store.findConnectionByBase(site.baseUrl))
      throw new ConflictError('Bu site için zaten bir Jira bağlantısı var');
    // Before anything is stored: the site's cloudId, without sending any credential. Failing
    // here adds nothing (`jira_cloud_id_unresolved`).
    const cloudId = scoped
      ? await resolveCloudId(site, {
          fetch: this.#o.fetch,
          timeoutMs: this.#o.client?.timeoutMs,
        })
      : null;
    const now = new Date().toISOString();
    const row: ConnectionRow = {
      id: randomUUID(),
      baseUrl: site.baseUrl,
      origin: site.origin,
      deployment: request.deployment,
      authMethod: request.authMethod,
      cloudId,
      accountLabel: request.accountLabel,
      credentialStored: false,
      writesEnabled: false,
      criteriaFields: request.criteriaFields ?? [],
      contentPolicy: request.contentPolicy ?? 'external_model_allowed',
      extraFields: request.extraFields ?? [],
      state: 'not_checked',
      stateDetail: null,
      httpStatus: null,
      retryAfterSec: null,
      checkedAt: null,
      lastConnectedAt: null,
      remoteDisplayName: null,
      createdAt: now,
      updatedAt: now,
    };
    const auth = this.#authOf(request, row);
    this.#o.store.insertConnection(row);
    try {
      await this.#o.credentials.save(row.id, auth);
    } catch {
      this.#o.store.deleteConnection(row.id);
      await this.#o.credentials.remove(row.id).catch(() => undefined);
      throw new AppError('internal_error', 500, 'Belirteç güvenli depoya yazılamadı');
    }
    this.#o.store.updateConnection(row.id, { credentialStored: true });
    // #227: rows left behind by a deleted connection of this same site come back.
    this.#o.onConnectionAdded?.(row.id);
    this.#o.logger.info(
      {
        connectionId: row.id,
        deployment: row.deployment,
        apiRoute: scoped ? 'cloud_gateway' : 'site',
      },
      'jira connection added',
    );
    this.#publish({
      type: 'jira.connection.changed',
      payload: { connectionId: row.id, deleted: false },
    });
    return this.check(row.id);
  }

  updateConnection(id: string, request: UpdateJiraConnectionRequest): JiraConnection {
    const row = this.#row(id);
    this.#o.store.updateConnection(id, {
      accountLabel: request.accountLabel,
      criteriaFields: request.criteriaFields,
      writesEnabled: request.writesEnabled,
      contentPolicy: request.contentPolicy,
      extraFields: request.extraFields,
    });
    if (
      request.writesEnabled === false ||
      (request.writesEnabled === undefined && !row.writesEnabled)
    )
      this.#o.store.invalidateConnectionApprovals(id, 'Bağlantıda dış yazma kapatıldı');
    this.#publish({
      type: 'jira.connection.changed',
      payload: { connectionId: id, deleted: false },
    });
    return this.getConnection(id);
  }

  async putCredential(id: string, request: PutJiraCredentialRequest): Promise<JiraConnection> {
    this.#requireSecureStore();
    const row = this.#row(id);
    // #150: a Cloud token replaced without the e-mail keeps the stored e-mail (the page never
    // sees it). Without a stored e-mail the e-mail is required as before.
    const email =
      request.email === undefined && JIRA_AUTH_NEEDS_EMAIL[row.authMethod]
        ? ((await this.#o.credentials.storedEmail(id)) ?? undefined)
        : request.email;
    const auth = this.#authOf({ ...request, email }, row);
    try {
      await this.#o.credentials.save(id, auth);
    } catch {
      throw new AppError('internal_error', 500, 'Belirteç güvenli depoya yazılamadı');
    }
    this.#o.store.updateConnection(id, { credentialStored: true, state: 'not_checked' });
    this.#o.store.invalidateConnectionApprovals(id, 'Bağlantının kimlik bilgisi değişti');
    return this.check(id);
  }

  async deleteConnection(id: string): Promise<void> {
    this.#row(id);
    // A write that may have reached Jira must be settled (looked up) first; that needs the
    // connection. Deleting it would lock the draft with an unsettled write forever.
    if (this.#o.store.connectionHasUnsettledWrites(id))
      throw new JiraError(
        'jira_write_refused',
        'Bu bağlantıda sonucu belirsiz bir yazma var; önce taslak ekranından yeniden yürütüp sonuçlandırın, sonra silin.',
        { reason: 'unsettled' },
      );
    await this.#o.credentials.remove(id);
    this.#o.store.invalidateConnectionApprovals(id, 'Bağlantı silindi');
    this.#o.store.deleteConnection(id);
    this.#fieldMeta.delete(id);
    this.#o.logger.info({ connectionId: id }, 'jira connection removed');
    this.#publish({
      type: 'jira.connection.changed',
      payload: { connectionId: id, deleted: true },
    });
  }

  /** The stored credential of a connection (for the guarded writer only). */
  async authFor(connectionId: string): Promise<JiraAuth> {
    const row = this.#row(connectionId);
    const auth = await this.#o.credentials.load(connectionId, authKind(row.authMethod));
    if (!auth)
      throw new JiraError(
        'jira_not_configured',
        'Bu Jira bağlantısının belirteci güvenli depoda yok.',
      );
    return auth;
  }

  /**
   * Where a connection's REST requests (reads AND guarded writes) go, and thus the only place its
   * credential may be sent: the site itself, or for a scoped token exactly
   * `<gateway origin>/ex/jira/<this connection's cloudId>`. Issue links still use the site.
   */
  apiTarget(connectionId: string): { site: NormalizedSite; route: 'site' | 'cloud_gateway' } {
    return this.#apiTargetOf(this.#row(connectionId));
  }

  #apiTargetOf(row: ConnectionRow): { site: NormalizedSite; route: 'site' | 'cloud_gateway' } {
    if (row.authMethod === 'scoped_api_token') {
      if (row.cloudId === null)
        throw new JiraError(
          'jira_cloud_id_unresolved',
          'Bu bağlantının cloudId değeri yok; bağlantıyı silip yeniden ekleyin.',
          { reason: 'invalid_cloud_id' },
        );
      return { site: gatewayTarget(this.#o.gatewayOrigin, row.cloudId), route: 'cloud_gateway' };
    }
    return {
      site: {
        baseUrl: row.baseUrl,
        origin: row.origin,
        basePath: row.baseUrl.slice(row.origin.length),
      },
      route: 'site',
    };
  }

  /** A read client for a connection; `jira_not_configured` without a stored credential. */
  async clientFor(connectionId: string): Promise<{ row: ConnectionRow; client: JiraReadClient }> {
    const row = this.#row(connectionId);
    const auth = await this.#o.credentials.load(connectionId, authKind(row.authMethod));
    if (!auth)
      throw new JiraError(
        'jira_not_configured',
        'Bu Jira bağlantısının belirteci güvenli depoda yok; "Belirteci değiştir" ile girin.',
      );
    const target = this.#apiTargetOf(row);
    return {
      row,
      client: new JiraReadClient({
        site: target.site,
        route: target.route,
        deployment: row.deployment,
        auth,
        ...(this.#o.fetch ? { fetch: this.#o.fetch } : {}),
        ...this.#o.client,
      }),
    };
  }

  /**
   * K-426: the stored Cloud credential kind was rejected (`jira_auth_invalid`); the OTHER kind is
   * tried exactly once (one `myself`, no retry). Classic → scoped resolves the cloudId first,
   * without a credential. The credential goes only to the site itself or to
   * `<gateway>/ex/jira/<that cloudId>`. When the other kind connects, or the gateway says the
   * scope is missing (the token IS a scoped one), `auth_method` and `cloud_id` change together and
   * the connection's unused write approvals become invalid. Anything else (rejected again,
   * network, 403, 429, 5xx, cloudId not resolved): null, the row is not touched.
   */
  async #tryOtherKind(
    row: ConnectionRow,
    signal?: AbortSignal,
  ): Promise<{ me: Record<string, unknown>; error: null } | { me: null; error: JiraError } | null> {
    if (row.deployment !== 'cloud') return null;
    if (row.authMethod !== 'api_token' && row.authMethod !== 'scoped_api_token') return null;
    const site: NormalizedSite = {
      baseUrl: row.baseUrl,
      origin: row.origin,
      basePath: row.baseUrl.slice(row.origin.length),
    };
    if (!kindDiscoveryAllowed(site, this.#o.gatewayOrigin, this.#o.policy.testMode)) return null;
    const auth = await this.#o.credentials.load(row.id, 'basic');
    if (!auth) return null;
    const method = row.authMethod === 'api_token' ? 'scoped_api_token' : 'api_token';
    let cloudId: string | null = null;
    let target: NormalizedSite = site;
    let outcome: { me: Record<string, unknown>; error: null } | { me: null; error: JiraError };
    try {
      if (method === 'scoped_api_token') {
        cloudId = await resolveCloudId(site, {
          fetch: this.#o.fetch,
          timeoutMs: this.#o.client?.timeoutMs,
          signal,
        });
        target = gatewayTarget(this.#o.gatewayOrigin, cloudId);
      }
      const me = await new JiraReadClient({
        site: target,
        route: method === 'scoped_api_token' ? 'cloud_gateway' : 'site',
        deployment: row.deployment,
        auth,
        ...(this.#o.fetch ? { fetch: this.#o.fetch } : {}),
        ...this.#o.client,
        maxRetries: 0,
      }).myself(signal);
      outcome = { me, error: null };
    } catch (err) {
      if (!isJiraError(err) || err.jiraCode !== 'jira_scope_missing') return null;
      outcome = { me: null, error: err };
    }
    // Re-read after the awaits: the connection may have been deleted or changed meanwhile.
    const current = this.#o.store.getConnection(row.id);
    if (!current || current.authMethod !== row.authMethod) return null;
    if (!this.#o.store.setAuthMethod(row.id, method, cloudId)) return null;
    this.#o.store.invalidateConnectionApprovals(row.id, 'Bağlantının kimlik türü değişti');
    this.#fieldMeta.delete(row.id);
    this.#o.logger.info(
      {
        connectionId: row.id,
        authMethod: method,
        apiRoute: method === 'scoped_api_token' ? 'cloud_gateway' : 'site',
      },
      'jira connection credential kind switched',
    );
    return outcome;
  }

  /** Status check with `myself`. "connected" only when it really answered. */
  async check(id: string, signal?: AbortSignal): Promise<JiraConnection> {
    // A credential removed outside Studio must not be "checked" with the remembered one.
    await this.#syncCredential(id);
    const now = new Date().toISOString();
    try {
      const { row, client } = await this.clientFor(id);
      let me: Record<string, unknown>;
      try {
        me = await client.myself(signal);
      } catch (err) {
        // K-426: only a credential rejection lets the other Cloud kind be tried, once.
        const other =
          isJiraError(err) && err.jiraCode === 'jira_auth_invalid'
            ? await this.#tryOtherKind(row, signal)
            : null;
        if (other === null) throw err;
        if (other.error !== null) throw other.error;
        me = other.me;
      }
      const display = str(me.displayName);
      this.#o.store.updateConnection(id, {
        state: 'connected',
        stateDetail: null,
        httpStatus: 200,
        retryAfterSec: null,
        checkedAt: now,
        lastConnectedAt: now,
        remoteDisplayName: display ? sanitizeJiraText(display, 120).text : null,
      });
    } catch (err) {
      if (!isJiraError(err)) throw err;
      this.#o.store.updateConnection(id, {
        state: STATE_FOR[err.jiraCode] ?? 'error',
        stateDetail: err.message.slice(0, 500),
        httpStatus: err.httpStatus,
        retryAfterSec: err.retryAfterSec,
        checkedAt: now,
      });
      this.#o.logger.warn(
        { connectionId: id, code: err.jiraCode, httpStatus: err.httpStatus, reason: err.reason },
        'jira connection check failed',
      );
    }
    this.#publish({
      type: 'jira.connection.changed',
      payload: { connectionId: id, deleted: false },
    });
    return this.getConnection(id);
  }

  async fields(id: string, signal?: AbortSignal): Promise<JiraFieldInfo[]> {
    const { client } = await this.clientFor(id);
    const raw = await client.fields(signal);
    return raw
      .flatMap((item): JiraFieldInfo[] => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        const fieldId = str(record.id);
        const name = str(record.name);
        if (!fieldId || !name) return [];
        const schema = record.schema as Record<string, unknown> | undefined;
        return [
          {
            id: fieldId.slice(0, 80),
            name: sanitizeJiraText(name, 200).text,
            custom: record.custom === true,
            schemaType: str(schema?.custom) ?? str(schema?.type),
          },
        ];
      })
      .slice(0, 2000);
  }

  /**
   * Projects the connection's account can browse (read-only request), at most
   * `JIRA_PROJECTS_MAX`; `truncated` when Jira has more. Malformed entries are dropped.
   */
  async projects(id: string, signal?: AbortSignal): Promise<JiraProjectListResponse> {
    const { client } = await this.clientFor(id);
    const page = await client.projects(JIRA_PROJECTS_MAX * 2, signal);
    const items = page.items.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const record = item as Record<string, unknown>;
      const key = JiraProjectKey.safeParse(record.key);
      const projectId = typeof record.id === 'number' ? String(record.id) : record.id;
      const name = str(record.name);
      if (!key.success || typeof projectId !== 'string' || !/^\d{1,20}$/.test(projectId)) return [];
      return [
        {
          key: key.data,
          id: projectId,
          name: name ? sanitizeJiraText(name, 255).text : key.data,
        },
      ];
    });
    return JiraProjectListResponse.parse({
      items: items.slice(0, JIRA_PROJECTS_MAX),
      truncated: page.more || items.length > JIRA_PROJECTS_MAX,
    });
  }

  /** Data Center: the Epic Link field id from `/field` (K-117), cached per connection; else null. */
  async #epicLinkField(
    row: ConnectionRow,
    client: JiraReadClient,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (row.deployment !== 'data_center') return null;
    const cached = this.#fieldMeta.get(row.id);
    if (cached && Date.now() - cached.at < FIELD_META_TTL_MS) return cached.epicLink;
    let epicLink: string | null = null;
    try {
      const raw = await client.fields(signal);
      for (const item of Array.isArray(raw) ? raw.slice(0, 5000) : []) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const schema = record.schema as Record<string, unknown> | undefined;
        const fieldId = JiraCustomFieldId.safeParse(record.id);
        if (schema?.custom === EPIC_LINK_SCHEMA && fieldId.success) {
          epicLink = fieldId.data;
          break;
        }
      }
    } catch (err) {
      // Without the field list the read still works; only the epic stays unknown (not cached).
      if (!isJiraError(err)) throw err;
      this.#o.logger.warn(
        { connectionId: row.id, code: err.jiraCode },
        'jira field list unavailable; epic link not resolved',
      );
      return null;
    }
    this.#fieldMeta.set(row.id, { epicLink, at: Date.now() });
    return epicLink;
  }

  resolve(text: string): JiraResolveResponse {
    return parseIssueRefs(text, this.#sites(), this.#o.policy);
  }

  /** Key or URL → connection + key. Never sends anything anywhere. */
  #target(ref: string, connectionId: string | undefined): { connectionId: string; key: string } {
    const trimmed = ref.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      let url: URL;
      try {
        url = new URL(trimmed);
      } catch {
        throw new JiraError('jira_site_not_allowed', 'Adres geçerli değil', {
          reason: 'unknown_site',
        });
      }
      if (url.username !== '' || url.password !== '')
        throw new JiraError(
          'jira_site_not_allowed',
          'Adres kullanıcı bilgisi içeriyor; kullanılmadı.',
          {
            reason: 'userinfo',
          },
        );
      const site = siteOf(url, this.#sites());
      if (!site)
        throw new JiraError(
          'jira_site_not_allowed',
          `"${url.hostname.slice(0, 255)}" kayıtlı bir Jira sitesi değil; kimlik bilgisi gönderilmedi. Site Bağlantılar ekranından eklenebilir.`,
          { reason: 'unknown_site' },
        );
      if (url.protocol !== 'https:' && !(this.#o.policy.testMode && url.hostname === '127.0.0.1'))
        throw new JiraError('jira_site_not_allowed', 'Adres https değil; kullanılmadı.', {
          reason: 'scheme',
        });
      const key = issueKeyOfUrl(url, site.basePath);
      if (!key)
        throw new JiraError(
          'jira_site_not_allowed',
          'Adreste kayıt anahtarı yok (/browse/KEY ya da selectedIssue=KEY).',
          {
            reason: 'unknown_site',
          },
        );
      if (connectionId !== undefined && connectionId !== site.id)
        throw new JiraError('jira_site_ambiguous', 'Adres seçilen bağlantının sitesine ait değil');
      return { connectionId: site.id, key };
    }
    const key = trimmed;
    if (!JiraIssueKey.safeParse(key).success)
      throw new ValidationError([
        { path: 'ref', message: 'Kayıt anahtarı (PROJE-123) ya da kayıt adresi bekleniyor' },
      ]);
    const sites = this.#sites();
    if (connectionId !== undefined) {
      if (!sites.some((site) => site.id === connectionId))
        throw new NotFoundError('Jira bağlantısı bulunamadı');
      return { connectionId, key };
    }
    if (sites.length === 0)
      throw new JiraError(
        'jira_not_configured',
        'Kayıtlı Jira bağlantısı yok. Bağlantılar ekranından eklenmeli.',
      );
    if (sites.length > 1)
      throw new JiraError(
        'jira_site_ambiguous',
        `${key} birden çok kayıtlı Jira sitesine ait olabilir; hangisi olduğu sorulmalı.`,
        {
          details: sites.map((site) => ({
            path: 'candidate',
            message: `${site.id} ${site.baseUrl}`,
          })),
        },
      );
    return { connectionId: sites[0]!.id, key };
  }

  /* --------------------------------- reading -------------------------------- */

  #issueOf(
    row: ConnectionRow,
    raw: Record<string, unknown>,
    requestedKey: string,
    epicLinkField: string | null = null,
  ): {
    issue: JiraIssue;
    fields: Record<string, unknown>;
    people: PersonMasker;
  } {
    const parsedKey = JiraIssueKey.safeParse(str(raw.key));
    const key = parsedKey.success ? parsedKey.data : null;
    if (!key)
      throw new JiraError(
        'jira_bad_response',
        `Jira ${requestedKey} için kayıt anahtarı döndürmedi.`,
      );
    const fields = (raw.fields && typeof raw.fields === 'object' ? raw.fields : {}) as Record<
      string,
      unknown
    >;
    let redactions = 0;
    let truncated = false;
    // K-116: people Jira names as structured data become `Kişi-…`, stable for this issue.
    const people = new PersonMasker(`${row.id}\n${key}`);
    const clean = (value: string | null, max: number): string => {
      if (value === null) return '';
      const out = sanitizeJiraText(value, max, { people });
      redactions += out.redactions;
      truncated ||= out.truncated;
      return out.text;
    };
    const rawDescription = fields.description;
    let descriptionFormat: JiraIssue['descriptionFormat'] = 'none';
    let description = '';
    if (rawDescription && typeof rawDescription === 'object') {
      descriptionFormat = 'adf';
      description = adfToText(rawDescription, people);
    } else if (typeof rawDescription === 'string' && rawDescription !== '') {
      descriptionFormat = row.deployment === 'cloud' ? 'plain' : 'wiki';
      description = row.deployment === 'cloud' ? rawDescription : wikiToText(rawDescription);
    }
    const names = (value: unknown): string[] =>
      asArray(value)
        .map((item) => (typeof item === 'string' ? item : nameOf(item)))
        .filter((item): item is string => item !== null)
        .slice(0, 100)
        .map((item) => clean(item, 255));
    const attachments = asArray(fields.attachment);
    const projectRecord = (
      fields.project && typeof fields.project === 'object' ? fields.project : {}
    ) as Record<string, unknown>;
    const project = projectRecord.key;
    const projectKey =
      typeof project === 'string' && /^[A-Z][A-Z0-9_]+$/.test(project)
        ? project
        : key.split('-')[0]!;

    // K-114: stable identity. `raw.id` is Jira's numeric id; the authority is the cloudId when
    // known, else the site's host.
    const parsedId = JiraIssueId.safeParse(typeof raw.id === 'number' ? String(raw.id) : raw.id);
    const issueId = parsedId.success ? parsedId.data : null;
    let sourceId: string | null = null;
    if (issueId !== null)
      try {
        sourceId = jiraSourceId({ cloudId: row.cloudId, host: new URL(row.baseUrl).host }, issueId);
      } catch {
        sourceId = null;
      }
    const projectId =
      typeof projectRecord.id === 'number' ? String(projectRecord.id) : projectRecord.id;
    const projectRef =
      JiraProjectKey.safeParse(project).success &&
      typeof projectId === 'string' &&
      /^\d{1,20}$/.test(projectId)
        ? {
            key: projectKey,
            id: projectId,
            name: clean(str(projectRecord.name) ?? projectKey, 255),
          }
        : null;

    // K-117: epic or parent. Data Center's Epic Link (a key) wins; then `fields.parent`.
    const parentOf = (): JiraIssue['parent'] => {
      const epicKey = epicLinkField ? JiraIssueKey.safeParse(fields[epicLinkField]) : null;
      if (epicKey?.success) return { key: epicKey.data, isEpic: true };
      const parent = fields.parent;
      if (!parent || typeof parent !== 'object') return null;
      const record = parent as Record<string, unknown>;
      const parentKey = JiraIssueKey.safeParse(record.key);
      if (!parentKey.success) return null;
      const parentFields = (
        record.fields && typeof record.fields === 'object' ? record.fields : {}
      ) as Record<string, unknown>;
      const summary = str(parentFields.summary);
      return {
        key: parentKey.data,
        ...(summary ? { summary: clean(summary, 1000) } : {}),
        isEpic: isEpicType(parentFields.issuetype),
      };
    };

    // Only the connection's allowlist; names from `expand=names`, else the id.
    const fieldNames = (raw.names && typeof raw.names === 'object' ? raw.names : {}) as Record<
      string,
      unknown
    >;
    const customFields = row.extraFields.slice(0, JIRA_CUSTOM_FIELDS_MAX).flatMap((fieldId) => {
      // A user-like or ADF value names people: they become this issue's `Kişi-…` tokens (K-116).
      const text = fieldToText(
        fields[fieldId],
        row.deployment === 'cloud' ? 'adf' : 'wiki',
        0,
        people,
      );
      if (text.trim() === '') return [];
      const name = str(fieldNames[fieldId]);
      return [{ id: fieldId, name: name ? clean(name, 200) : fieldId, text: clean(text, 5000) }];
    });

    // Markdown of the description, from the same source; masked block by block with the same
    // maskers as the plain text (secrets, e-mail, K-116 personal data, this issue's people: a
    // mention is a `Kişi-…` token). If the plain text found more to mask than the block-wise pass
    // (a secret spread over blocks), the Markdown is the masked plain text, escaped.
    const descriptionRedactionsBefore = redactions;
    const cleanDescription = clean(description, 20_000);
    const descriptionRedactions = redactions - descriptionRedactionsBefore;
    // The plain text already counted these people; the Markdown pass must not count them twice.
    const issuedBefore = people.issued;
    const markdown = descriptionToMarkdown(rawDescription, descriptionFormat, people);
    people.issued = issuedBefore;
    const descriptionMarkdown =
      markdown.redactions < descriptionRedactions
        ? textToMarkdown(cleanDescription)
        : markdown.markdown;
    truncated ||= markdown.truncated;

    const securityName = nameOf(fields.security);
    const issue = JiraIssue.parse({
      connectionId: row.id,
      key,
      projectKey,
      url: `${row.baseUrl}/browse/${key}`,
      summary: clean(str(fields.summary), 1000),
      description: cleanDescription,
      descriptionFormat,
      status: nameOf(fields.status) ? clean(nameOf(fields.status), 120) : null,
      issueType: nameOf(fields.issuetype) ? clean(nameOf(fields.issuetype), 120) : null,
      priority: nameOf(fields.priority) ? clean(nameOf(fields.priority), 120) : null,
      labels: names(fields.labels),
      components: names(fields.components),
      fixVersions: names(fields.fixVersions),
      created: isoTime(fields.created),
      updated: isoTime(fields.updated) ?? isoTime(fields.created) ?? 'bilinmiyor',
      attachments: attachments.slice(0, 100).flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        return [
          {
            id: remoteId(record.id),
            filename: clean(str(record.filename) ?? 'ek', 255),
            mimeType: mimeOf(record.mimeType),
            sizeBytes:
              typeof record.size === 'number' &&
              Number.isSafeInteger(Math.floor(record.size)) &&
              record.size >= 0
                ? Math.floor(record.size)
                : null,
            created: isoTime(record.created),
          },
        ];
      }),
      counts: {
        subtasks: asArray(fields.subtasks).length,
        links: asArray(fields.issuelinks).length,
        attachments: attachments.length,
      },
      relatedKeys: relatedKeysOf(fields),
      redactions: 0,
      truncated: false,
      issueId,
      sourceId,
      project: projectRef,
      resolution: nameOf(fields.resolution)
        ? { name: clean(nameOf(fields.resolution), 120) }
        : null,
      resolutionDate: isoTime(fields.resolutiondate),
      parent: parentOf(),
      customFields,
      descriptionMarkdown,
      // The reader's view: this connection's account, this project, the issue's security level.
      // A read carries no comments; `related` reports restricted ones it dropped.
      accessScope: {
        connectionId: row.id,
        siteOrigin: row.origin,
        projectKey,
        securityLevel: securityName ? clean(securityName, 120) : null,
        commentVisibilityFiltered: false,
      },
    });
    return {
      issue: { ...issue, redactions: redactions + people.issued, truncated },
      fields,
      people,
    };
  }

  #criteriaOf(
    row: ConnectionRow,
    issue: JiraIssue,
    fields: Record<string, unknown>,
    people: PersonMasker,
  ): {
    criteria: JiraCriterion[];
    mappedNames: string[];
  } {
    const mapped = mappedFields(row.criteriaFields, issue.projectKey);
    const sources: CriteriaSource[] = [];
    for (const field of mapped) {
      const text =
        field.fieldId === 'description'
          ? issue.description
          : sanitizeJiraText(
              fieldToText(
                fields[field.fieldId],
                row.deployment === 'cloud' ? 'adf' : 'wiki',
                0,
                people,
              ),
              20_000,
              { people },
            ).text;
      if (text.trim() !== '')
        sources.push({
          sourceField: field.fieldId,
          sourceLabel: `${field.name} (${field.fieldId})`,
          text,
        });
    }
    if (sources.length === 0) {
      const section = descriptionSection(issue.description);
      if (section)
        sources.push({
          sourceField: 'description',
          sourceLabel: 'Açıklama › Kabul kriterleri',
          text: section,
        });
    }
    return {
      criteria: buildCriteria(issue.key, sources),
      mappedNames: mapped.map((field) => `${field.name} (${field.fieldId})`),
    };
  }

  /**
   * Reads an issue (key or URL on a registered site), sanitises it, extracts criteria and open
   * questions, and stores an immutable read. With a conversation, the issue becomes its focus
   * when the person read it (`byPerson`) or asked for it (`#takesFocus`).
   */
  async readIssue(request: {
    ref: string;
    connectionId?: string | undefined;
    conversationId?: string | undefined;
    /** The person's own act, not an agent's. */
    byPerson?: boolean | undefined;
    environment?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<JiraIssueRead> {
    const target = this.#target(request.ref, request.connectionId);
    if (
      request.conversationId !== undefined &&
      !this.#o.store.conversationExists(request.conversationId)
    )
      throw new NotFoundError('Konuşma bulunamadı');
    const { row, client } = await this.clientFor(target.connectionId);
    const epicLinkField = await this.#epicLinkField(row, client, request.signal);
    // Only what is needed: base fields, mapped criteria fields, the allowlisted extra fields and
    // (Data Center) the Epic Link field. Names only when extra fields need them.
    const fieldIds = [
      ...new Set([
        ...BASE_FIELDS,
        ...row.criteriaFields.map((f) => f.fieldId),
        ...row.extraFields,
        ...(epicLinkField ? [epicLinkField] : []),
      ]),
    ];
    const raw = await client.issue(
      target.key,
      fieldIds,
      request.signal,
      row.extraFields.length > 0 ? 'names' : undefined,
    );
    const { issue, fields, people } = this.#issueOf(row, raw, target.key, epicLinkField);
    const { criteria, mappedNames } = this.#criteriaOf(row, issue, fields, people);
    const environment = matchEnvironment(
      request.environment ?? null,
      this.#o.environments(),
      [issue.summary, issue.description, ...criteria.map((c) => c.text)].join('\n'),
    );
    const questions = serverQuestions({
      issue,
      criteria,
      environment,
      mappedFieldNames: mappedNames,
      vaultNames: await this.vaultNames(environment.environmentId),
      withheld: !allowsExternalModel(this.contentPolicy(row.id)),
    });
    // K-118: only Jira-sourced semantic fields, versioned; a read with another hash version is
    // compared by Jira's `updated` stamp instead (`source.ts`).
    const contentHash = contentHashOf(issue, criteria);
    const previous = this.#o.store.latestRead(row.id, issue.key);
    const before =
      request.conversationId !== undefined
        ? this.#o.store.getFocus(request.conversationId)
        : undefined;
    const moved = target.key === issue.key ? {} : { askedKey: target.key };
    const chosen = request.byPerson === true ? { byPerson: true as const } : {};
    const takesFocus =
      request.conversationId !== undefined &&
      (before === undefined ||
        request.byPerson === true ||
        this.#takesFocus(request.conversationId, { issueKey: issue.key, ...moved }, before));
    const focusChangedFrom =
      takesFocus && before && (before.issueKey !== issue.key || before.connectionId !== row.id)
        ? before.issueKey
        : null;
    const readId = randomUUID();
    const previousReadId = previous?.id ?? null;
    const read: JiraIssueRead = {
      id: readId,
      connectionId: row.id,
      issueKey: issue.key,
      conversationId: request.conversationId ?? null,
      readAt: new Date().toISOString(),
      jiraUpdated: issue.updated,
      contentHash,
      issue,
      criteria,
      questions,
      environment,
      previousReadId,
      changedSincePrevious: false,
      focusChangedFrom,
      ...moved,
      ...chosen,
      revision: {
        jiraUpdated: issue.updated,
        contentHash,
        readId,
        previousReadId,
        hashVersion: JIRA_CONTENT_HASH_VERSION,
      },
    };
    read.changedSincePrevious = previous !== undefined && contentChanged(previous, read);
    this.#o.store.transaction(() => {
      this.#o.store.insertRead(read);
      if (request.conversationId !== undefined && takesFocus)
        this.#o.store.setFocus(request.conversationId, row.id, issue.key, read.id);
    });
    if (row.state !== 'connected')
      this.#o.store.updateConnection(row.id, {
        state: 'connected',
        stateDetail: null,
        checkedAt: read.readAt,
        lastConnectedAt: read.readAt,
      });
    this.#o.logger.info(
      {
        connectionId: row.id,
        issueKey: issue.key,
        readId: read.id,
        criteria: criteria.length,
        redactions: issue.redactions,
      },
      'jira issue read',
    );
    this.#publish({
      type: 'jira.issue.read',
      sessionId: read.conversationId,
      payload: {
        readId: read.id,
        connectionId: row.id,
        issueKey: issue.key,
        conversationId: read.conversationId,
        changedSincePrevious: read.changedSincePrevious,
      },
    });
    if (read.conversationId !== null)
      this.#publish({
        type: 'jira.context.changed',
        sessionId: read.conversationId,
        payload: {
          conversationId: read.conversationId,
          focusChange: focusChangedFrom ? { from: focusChangedFrom, to: issue.key } : null,
        },
      });
    return read;
  }

  /**
   * K-459: does an agent's read take the place of the conversation's issue? That is the one the
   * person asked for, but an agent reads the issues around it as well (a parent, a linked one),
   * and whatever it had read last used to get the next run. So only when the last thing in which
   * the person named an issue names this one, and before the present one: a message, or an issue
   * they opened in the panel (K-465).
   */
  #takesFocus(
    conversationId: string,
    read: Pick<JiraIssueRead, 'issueKey' | 'askedKey'>,
    focus: { issueKey: string; readId: string },
  ): boolean {
    if (read.issueKey === focus.issueKey) return true;
    const named = this.#o.store
      .personWords(conversationId)
      .map(issueKeysIn)
      .find((keys) => keys.length > 0);
    if (named === undefined) return true;
    const place = (item: typeof read | undefined): number =>
      named.findIndex((key) => key === item?.issueKey || key === item?.askedKey);
    const asked = place(read);
    const held = place(this.#o.store.getRead(focus.readId));
    return asked !== -1 && (held === -1 || asked < held);
  }

  /** Comments, subtasks, linked issues — only what is asked for, bounded. Never followed further. */
  async related(request: {
    /** Omitted: the conversation's focused issue's site, else the bare-key rule (one site). */
    connectionId?: string | undefined;
    issueKey: string;
    kinds: readonly JiraRelatedKind[];
    limit?: number | undefined;
    conversationId?: string | undefined;
    signal?: AbortSignal | undefined;
    /** K-330b: Studio's own `bin/jira-oku` reads every comment (up to 200), like S14's helper. */
    all?: boolean | undefined;
  }): Promise<JiraRelated> {
    const limit =
      request.all === true ? 200 : Math.min(JIRA_RELATED_MAX, Math.max(1, request.limit ?? 10));
    const focus =
      request.conversationId !== undefined
        ? this.#o.store.getFocus(request.conversationId)
        : undefined;
    const connectionId =
      request.connectionId ??
      (focus?.issueKey === request.issueKey
        ? focus.connectionId
        : this.#target(request.issueKey, undefined).connectionId);
    const { row, client } = await this.clientFor(connectionId);
    let redactions = 0;
    // K-116: same salt as the issue read, so a person has one token across issue and comments.
    const people = new PersonMasker(`${row.id}\n${request.issueKey}`);
    const clean = (value: string, max: number): string => {
      const out = sanitizeJiraText(value, max, { people });
      redactions += out.redactions;
      return out.text;
    };
    const result: JiraRelated = {
      connectionId: row.id,
      issueKey: request.issueKey,
      comments: [],
      commentsTotal: null,
      subtasks: [],
      links: [],
      truncated: { comments: false, subtasks: false, links: false },
      questions: [],
      redactions: 0,
      restrictedCommentsHidden: 0,
    };
    if (request.kinds.includes('comments')) {
      const page = await client.comments(request.issueKey, limit, request.signal);
      result.commentsTotal = page.total;
      // Every author is known before any body is cleaned: a name in a body is masked too.
      const authors = page.comments.map((item) => {
        const author = (item as { author?: Record<string, unknown> } | null)?.author;
        const name = str(author?.displayName);
        return name === null ? null : people.token(name.slice(0, 200));
      });
      result.comments = page.comments.flatMap((item, index) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        // Restricted audience: dropped before any of its text is read, only counted.
        if (restrictedComment(record)) {
          result.restrictedCommentsHidden += 1;
          return [];
        }
        const body =
          record.body && typeof record.body === 'object'
            ? adfToText(record.body, people)
            : typeof record.body === 'string'
              ? row.deployment === 'cloud'
                ? record.body
                : wikiToText(record.body)
              : '';
        return [
          {
            id: remoteId(record.id),
            author: authors[index] ?? null,
            created: isoTime(record.created),
            body: clean(body, 5000),
          },
        ];
      });
      result.truncated.comments = (page.total ?? 0) > page.comments.length;
    }
    if (request.kinds.includes('subtasks') || request.kinds.includes('links')) {
      const raw = await client.issue(request.issueKey, ['subtasks', 'issuelinks'], request.signal);
      const fields = (raw.fields ?? {}) as Record<string, unknown>;
      const ref = (
        item: unknown,
        relation: string,
        direction: JiraIssueRef['direction'],
      ): JiraIssueRef[] => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        const parsed = JiraIssueKey.safeParse(str(record.key));
        if (!parsed.success) return [];
        const key = parsed.data;
        const f = (record.fields ?? {}) as Record<string, unknown>;
        const status = nameOf(f.status);
        const issueType = nameOf(f.issuetype);
        return [
          {
            key,
            summary: clean(str(f.summary) ?? '', 1000),
            status: status === null ? null : clean(status, 120),
            issueType: issueType === null ? null : clean(issueType, 120),
            relation: clean(relation, 120),
            direction,
          },
        ];
      };
      if (request.kinds.includes('subtasks')) {
        const all = asArray(fields.subtasks);
        result.subtasks = all.slice(0, limit).flatMap((item) => ref(item, 'subtask', 'subtask'));
        result.truncated.subtasks = all.length > limit;
      }
      if (request.kinds.includes('links')) {
        const all = asArray(fields.issuelinks);
        result.links = all.slice(0, limit).flatMap((item) => {
          const link = (item ?? {}) as Record<string, unknown>;
          const type = (link.type ?? {}) as Record<string, unknown>;
          if (link.outwardIssue)
            return ref(link.outwardIssue, str(type.outward) ?? str(type.name) ?? 'link', 'outward');
          if (link.inwardIssue)
            return ref(link.inwardIssue, str(type.inward) ?? str(type.name) ?? 'link', 'inward');
          return [];
        });
        result.truncated.links = all.length > limit;
      }
    }
    // Conflicts against the criteria of the latest read of this issue (and the agent's proposals).
    const latest = this.#o.store.latestRead(row.id, request.issueKey);
    if (latest && result.comments.length > 0) {
      const proposals =
        request.conversationId !== undefined
          ? this.#o.store
              .listProposals(request.conversationId, row.id, request.issueKey)
              .filter((p) => p.kind !== 'question')
              .map((p) => p.item as JiraCriterion)
          : [];
      result.questions = findConflicts([...latest.criteria, ...proposals], result.comments);
      if (request.conversationId !== undefined && result.questions.length > 0) {
        const now = new Date().toISOString();
        for (const question of result.questions)
          this.#o.store.upsertProposal({
            conversationId: request.conversationId,
            id: question.id,
            connectionId: row.id,
            issueKey: request.issueKey,
            kind: 'question',
            item: question,
            createdAt: now,
          });
        this.#publish({
          type: 'jira.context.changed',
          sessionId: request.conversationId,
          payload: { conversationId: request.conversationId },
        });
      }
    }
    result.redactions = redactions + people.issued;
    // Bounded and shaped exactly like the contract, whatever Jira sent.
    const parsed = JiraRelated.parse(result);
    if (request.conversationId !== undefined)
      this.#rememberRelated(request.conversationId, [
        ...parsed.comments.map((c) => c.body),
        ...[...parsed.subtasks, ...parsed.links].map((r) => r.summary),
      ]);
    return parsed;
  }

  /**
   * The Bitrise links of an issue, for the mobile build tool: identifiers, comment time and
   * "automatic or written by hand" only. Reads the RAW description and comments, because the
   * masking `related()` applies can break an id; no text leaves this method, and nothing is stored.
   *
   * The issue itself first; only when it has no link, its linked issues, subtasks and parent (at
   * most 10 in all). Restricted comments are dropped unread, as everywhere. A comment is automatic
   * only when Bitrise's shared account wrote it; the same comment by anybody else is kept as one
   * written by hand. Whose it was is not returned or logged. `incomplete` says that
   * older comments, further related issues or an unreadable one were left out. Not read: Jira's
   * "Web links" and the Data Center Epic Link field.
   */
  async bitriseRefs(issueKey: string, options: BitriseRefsOptions = {}): Promise<BitriseRefs> {
    const focus =
      typeof options.conversationId === 'string'
        ? this.#o.store.getFocus(options.conversationId)
        : undefined;
    const connectionId =
      options.connectionId ??
      (focus?.issueKey === issueKey
        ? focus.connectionId
        : this.#target(issueKey, undefined).connectionId);
    const { row, client } = await this.clientFor(connectionId);
    const site = { origin: row.origin, basePath: row.baseUrl.slice(row.origin.length) };
    let incomplete = false;

    const readOne = async (key: string, relation: BitriseRef['relation']) => {
      const [raw, page] = await Promise.all([
        client.issue(
          key,
          relation === 'issue'
            ? ['description', 'issuelinks', 'subtasks', 'parent']
            : ['description'],
          options.signal,
        ),
        client.comments(key, BITRISE_COMMENTS_MAX, options.signal, 'newest'),
      ]);
      if ((page.total ?? page.comments.length) > page.comments.length) incomplete = true;
      const fields = (raw.fields ?? {}) as Record<string, unknown>;
      const refsOf = (body: unknown, at: string | null, allowTemplate: boolean): BitriseRef[] => {
        const { links, truncated } = bitriseLinksOf(body, { site, allowTemplate });
        if (truncated) incomplete = true;
        return links.map((link) => ({ ...link, at, issueKey: key, relation }));
      };
      const refs = page.comments.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        if (restrictedComment(record)) return [];
        const automatic = writtenBySharedAccount(record, this.#automaticCommentAuthors);
        return refsOf(record.body, utcTime(record.created), automatic);
      });
      return { fields, refs: [...refs, ...refsOf(fields.description, null, false)] };
    };

    const own = await readOne(issueKey, 'issue');
    let refs = own.refs;
    let issuesRead = 1;
    if (refs.length === 0) {
      const { links, subtasks } = relatedKeysOf(own.fields);
      const parent = JiraIssueKey.safeParse(
        (own.fields.parent as { key?: unknown } | null | undefined)?.key,
      ).data;
      const others = [...new Set([...links, ...subtasks])].filter(
        (key) => key !== issueKey && key !== parent,
      );
      const room = BITRISE_RELATED_MAX - (parent === undefined ? 0 : 1);
      if (others.length > room) incomplete = true;
      for (const key of [...others.slice(0, room), ...(parent === undefined ? [] : [parent])]) {
        try {
          refs = [...refs, ...(await readOne(key, 'related')).refs];
          issuesRead += 1;
        } catch (err) {
          // One related issue without access must not hide the others; an outage must not look
          // like "no link".
          if (
            !isJiraError(err) ||
            (err.jiraCode !== 'jira_issue_not_found' && err.jiraCode !== 'jira_forbidden')
          )
            throw err;
          incomplete = true;
        }
      }
    }
    // `automatic` staying 0 everywhere is the sign that Bitrise's comments are written by another
    // account than the definition file names.
    const automatic = refs.filter(({ kind }) => kind === 'template').length;
    this.#o.logger.info(
      { connectionId: row.id, issuesRead, links: refs.length, automatic, incomplete },
      'bitrise links read from jira',
    );
    return { refs, incomplete };
  }

  /** The issue the conversation is about (its Jira focus), or null: a run opened in it is for this issue. */
  focusedIssueKey(conversationId: string): string | null {
    return this.#o.store.getFocus(conversationId)?.issueKey ?? null;
  }

  /**
   * K-441: what of an issue can become a source of its test: the attachments' metadata and the
   * design links of the description, the comments and the web links. Reads the RAW bodies, like
   * `bitriseRefs`, and for the same reason; only parsed identifiers leave this method. Restricted
   * comments are dropped unread. A connection whose content policy keeps the issue from the model
   * gives nothing (`withheld`).
   *
   * `download` fetches one attachment GET-only through this connection (K-442): on Cloud
   * `/attachment/content/<id>?redirect=false`, on Data Center the attachment's own address when it
   * lies under the site.
   */
  async sourceMaterial(
    issueKey: string,
    options: IssueSourceOptions = {},
  ): Promise<IssueSourceMaterial> {
    const focus =
      typeof options.conversationId === 'string'
        ? this.#o.store.getFocus(options.conversationId)
        : undefined;
    // K-469: an issue read in this conversation is on the site it was read on, also when it is
    // not the conversation's issue (an agent's read seldom is, K-459) or was asked for by the key
    // it had before it was moved. With two sites the bare key alone cannot be placed.
    const read =
      typeof options.conversationId === 'string' && focus?.issueKey !== issueKey
        ? this.#o.store.latestReadIn(options.conversationId, issueKey)
        : undefined;
    const connectionId =
      options.connectionId ??
      (focus?.issueKey === issueKey
        ? focus.connectionId
        : (read?.connectionId ?? this.#target(issueKey, undefined).connectionId));
    const { row, client } = await this.clientFor(connectionId);
    const testMode = this.#o.policy.testMode;
    const download: IssueSourceMaterial['download'] = async (attachment, maxBytes, signal) => {
      const mediaAllowed = (url: URL): boolean => atlassianMediaAllowed(url, testMode);
      if (row.deployment === 'cloud')
        return client.download(`/attachment/content/${attachment.id}`, {
          query: { redirect: 'false' },
          maxBytes,
          signal,
          mediaAllowed,
        });
      const address = contentUrls.get(attachment.id);
      if (address === undefined) throw new AttachmentRefused('redirect_refused');
      return client.download(address, { maxBytes, signal, mediaAllowed });
    };
    const contentUrls = new Map<string, URL>();
    if (!allowsExternalModel(this.contentPolicy(row.id)))
      return {
        issueKey,
        connectionId: row.id,
        withheld: true,
        attachments: [],
        links: [],
        incomplete: false,
        download,
      };

    let incomplete = false;
    const [raw, page, remote] = await Promise.all([
      client.issue(issueKey, ['description', 'attachment'], options.signal),
      client.comments(issueKey, SOURCE_COMMENTS_MAX, options.signal, 'newest'),
      // An issue without "issue linking", or an account that may not see the links: no web links.
      client.remoteLinks(issueKey, options.signal).catch((err: unknown) => {
        if (
          !isJiraError(err) ||
          !['jira_issue_not_found', 'jira_forbidden', 'jira_bad_response'].includes(err.jiraCode)
        )
          throw err;
        incomplete = true;
        return [];
      }),
    ]);
    if ((page.total ?? page.comments.length) > page.comments.length) incomplete = true;
    const fields = (raw.fields ?? {}) as Record<string, unknown>;
    // K-469: the key Jira answers with. A moved issue is asked for by its old key; the read and
    // the run know it by the new one (`askedKey` in `readIssue`), and so do its sources.
    const answered = JiraIssueKey.safeParse(raw.key);
    const answeredKey = answered.success ? answered.data : issueKey;

    const attachments: IssueAttachment[] = [];
    const listed = asArray(fields.attachment);
    // More than are looked at: said, not dropped in silence.
    if (listed.length > SOURCE_ATTACHMENTS_MAX) incomplete = true;
    for (const item of listed.slice(0, SOURCE_ATTACHMENTS_MAX)) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const id = remoteId(record.id);
      if (!/^\d{1,20}$/.test(id)) {
        incomplete = true;
        continue;
      }
      const content = str(record.content);
      if (content !== null && URL.canParse(content)) contentUrls.set(id, new URL(content));
      attachments.push({
        id,
        filename: sanitizeJiraText(str(record.filename) ?? 'ek', 255).text || 'ek',
        sizeBytes:
          typeof record.size === 'number' && Number.isSafeInteger(record.size) && record.size >= 0
            ? record.size
            : null,
      });
    }

    const seen = new Set<string>();
    const links: IssueSourceLink[] = [];
    const take = (body: unknown, origin: IssueSourceLink['origin']): void => {
      const found = designLinksOf(body);
      if (found.truncated) incomplete = true;
      for (const link of found.links) {
        const key = designLinkKey(link);
        if (seen.has(key)) continue;
        if (links.length >= LINKS_MAX) {
          incomplete = true;
          return;
        }
        seen.add(key);
        links.push({ link, origin });
      }
    };
    take(fields.description, 'description');
    const remoteLinks = asArray(remote);
    if (remoteLinks.length > SOURCE_REMOTE_LINKS_MAX) incomplete = true;
    for (const item of remoteLinks.slice(0, SOURCE_REMOTE_LINKS_MAX)) {
      const object = (item as { object?: { url?: unknown } } | null)?.object;
      if (typeof object?.url === 'string') take(object.url, 'remote_link');
    }
    for (const item of page.comments) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (restrictedComment(record)) continue;
      take(record.body, 'comment');
    }
    this.#o.logger.info(
      { connectionId: row.id, attachments: attachments.length, links: links.length, incomplete },
      'issue sources listed from jira',
    );
    return {
      issueKey: answeredKey,
      connectionId: row.id,
      withheld: false,
      attachments,
      links,
      incomplete,
      download,
    };
  }

  /** Text of related data read in a conversation (comments, related summaries), for `hostFromJira`. */
  readonly #relatedText = new Map<string, string[]>();

  #rememberRelated(conversationId: string, texts: string[]): void {
    const kept = [...(this.#relatedText.get(conversationId) ?? []), ...texts].slice(-200);
    this.#relatedText.set(conversationId, kept);
  }

  /**
   * Does the host of `baseUrl` appear in the Jira text this conversation read (the summary,
   * description and criteria of every issue read here, and comments / related summaries)? Then the
   * address may come from a ticket rather than from the user: the approval card says so.
   * Returns the issue key, or null. Related text is kept in memory (lost on restart).
   */
  hostFromJira(conversationId: string, baseUrl: string): string | null {
    let host: string;
    try {
      host = new URL(baseUrl).hostname.toLowerCase();
    } catch {
      return null;
    }
    if (host.length < 4) return null;
    const focus = this.#o.store.getFocus(conversationId);
    if (!focus) return null;
    const names = (texts: readonly string[]): boolean =>
      texts.some((text) => text.toLowerCase().includes(host));
    const source = this.#o.store
      .listConversationReads(conversationId, CONVERSATION_JIRA_READS_MAX)
      .map(({ readId }) => this.#o.store.getRead(readId))
      .findLast(
        (read) =>
          read !== undefined &&
          names([read.issue.summary, read.issue.description, ...read.criteria.map((c) => c.text)]),
      );
    if (source !== undefined) return source.issueKey;
    return names(this.#relatedText.get(conversationId) ?? []) ? focus.issueKey : null;
  }

  /** The agent's suggestions, assumptions and questions: stored apart from the explicit criteria. */
  propose(request: {
    conversationId: string;
    issueKey: string;
    criteria: readonly {
      kind: 'ai_suggested' | 'assumption';
      text: string;
      rationale: string | null;
    }[];
    questions: readonly {
      kind: JiraOpenQuestion['kind'];
      text: string;
      criterionId: string | null;
    }[];
  }): { criteria: JiraCriterion[]; questions: JiraOpenQuestion[] } {
    const read = this.#o.store.latestReadIn(request.conversationId, request.issueKey);
    if (read === undefined)
      throw new JiraError(
        'jira_issue_not_read',
        `${request.issueKey} bu konuşmada okunmadı. Önce jira.issue.get ile kaydı oku.`,
      );
    const existing = this.#o.store.listProposals(
      request.conversationId,
      read.connectionId,
      read.issueKey,
    );
    const now = new Date().toISOString();
    const criteria = request.criteria.map((item, index) =>
      proposalCriterion(
        read.issueKey,
        item.kind,
        sanitizeJiraText(item.text, 2000).text,
        item.rationale === null ? null : sanitizeJiraText(item.rationale, 1000).text,
        existing.length + index,
      ),
    );
    const questions: JiraOpenQuestion[] = request.questions.map((item) => {
      const text = sanitizeJiraText(item.text, 1000).text;
      return {
        id: questionId(item.kind, item.criterionId ?? '', text),
        kind: item.kind,
        text,
        criterionId: item.criterionId,
        origin: 'agent',
        quotes: [],
      };
    });
    this.#o.store.transaction(() => {
      for (const criterion of criteria)
        this.#o.store.upsertProposal({
          conversationId: request.conversationId,
          id: criterion.id,
          connectionId: read.connectionId,
          issueKey: read.issueKey,
          kind: criterion.kind as 'ai_suggested' | 'assumption',
          item: criterion,
          createdAt: now,
        });
      for (const question of questions)
        this.#o.store.upsertProposal({
          conversationId: request.conversationId,
          id: question.id,
          connectionId: read.connectionId,
          issueKey: read.issueKey,
          kind: 'question',
          item: question,
          createdAt: now,
        });
    });
    this.#publish({
      type: 'jira.context.changed',
      sessionId: request.conversationId,
      payload: { conversationId: request.conversationId },
    });
    return { criteria, questions };
  }

  context(conversationId: string): ConversationJiraContext {
    if (!this.#o.store.conversationExists(conversationId))
      throw new NotFoundError('Konuşma bulunamadı');
    const focus = this.#o.store.getFocus(conversationId) ?? null;
    const read = focus ? (this.#o.store.getRead(focus.readId) ?? null) : null;
    const proposals = focus
      ? this.#o.store.listProposals(conversationId, focus.connectionId, focus.issueKey)
      : [];
    const proposed = proposals
      .filter((p) => p.kind !== 'question')
      .map((p) => p.item as JiraCriterion);
    const questions = [
      ...(read?.questions ?? []),
      ...proposals.filter((p) => p.kind === 'question').map((p) => p.item as JiraOpenQuestion),
    ];
    const agentQuestionsAt = proposals
      .filter((p) => p.kind === 'question' && (p.item as JiraOpenQuestion).origin === 'agent')
      .reduce<string | null>(
        (latest, p) => (latest === null || p.createdAt > latest ? p.createdAt : latest),
        null,
      );
    const answers = focus
      ? this.#o.store
          .listQuestionAnswers(conversationId, focus.connectionId, focus.issueKey)
          .map((row) => ({
            questionId: row.questionId,
            issueKey: row.issueKey,
            answer: row.answer,
            answeredBy: 'user' as const,
            answeredAt: row.answeredAt,
            userMessageId: row.userMessageId,
            supersededAt: row.supersededAt ?? null,
          }))
      : [];
    return {
      conversationId,
      focus,
      read,
      proposals: proposed,
      questions,
      answers,
      agentQuestionsAt,
      reads: this.#o.store.listConversationReads(conversationId, CONVERSATION_JIRA_READS_MAX),
      runs: this.#o.store.listRunLinksOfConversation(conversationId),
      // Deterministic scope + risk of the focus read (K-121): a rule, not a model.
      analysis: read ? analyzeIssue(read, { proposals: proposed, questions }) : null,
      // FAZ7-D: finished runs of this issue and of its linked issues (JiraRegressionCandidate).
      regressionCandidates: focus
        ? this.regressionCandidatesFor(focus.issueKey, focus.connectionId)
        : [],
    };
  }

  /**
   * E-02 (K-150): the user answers an open question of the conversation's focus issue. Checked
   * before the message is sent: the question must be one of the focus issue's open questions and
   * must not have a CURRENT answer carried by another message (a retry of the same send,
   * `clientRequestId`, is let through). K-180: an answer whose message was replaced (edit and
   * resend) is superseded and does not block a new one. Returns the message the model gets: it names the issue and the question and
   * quotes the question only where the connection's policy lets Jira-derived text reach the model
   * (`local_only` + a rule-made question: id and kind only; an agent's own question is the
   * agent's text and is quoted). The user's answer is the user's own text, as in any message.
   */
  prepareQuestionAnswer(
    conversationId: string,
    questionId: string,
    answer: string,
    clientRequestId: string,
  ): { text: string; target: { connectionId: string; issueKey: string; questionId: string } } {
    const context = this.context(conversationId);
    const focus = context.focus;
    const question = context.questions.find((q) => q.id === questionId);
    if (!focus || !question)
      throw new NotFoundError('Bu konuşmanın odak kaydında böyle bir açık soru yok');
    const trimmed = answer.trim();
    if (trimmed.length > JIRA_QUESTION_ANSWER_MAX)
      throw new ValidationError([
        {
          path: 'body.text',
          message: `Yanıt en çok ${JIRA_QUESTION_ANSWER_MAX} karakter olabilir`,
        },
      ]);
    const stored = this.#o.store
      .listQuestionAnswers(conversationId, focus.connectionId, focus.issueKey)
      .find((row) => row.questionId === questionId && (row.supersededAt ?? null) === null);
    if (stored && stored.clientRequestId !== clientRequestId)
      throw new ConflictError('Bu soru zaten yanıtlandı');
    const row = this.#o.store.getConnection(focus.connectionId);
    const quote =
      question.origin === 'agent' || (row !== undefined && row.contentPolicy !== 'local_only');
    const text = [
      `Jira açık sorusuna yanıtım (${focus.issueKey}, ${question.id}, ${QUESTION_KIND_TEXT[question.kind]}):`,
      quote
        ? `Soru: ${question.text}`
        : 'Soru metni gönderilmedi: bu Jira bağlantısında içerik yalnız yereldir.',
      `Yanıt: ${trimmed}`,
    ].join('\n');
    return {
      text,
      target: { connectionId: focus.connectionId, issueKey: focus.issueKey, questionId },
    };
  }

  /** Stores the answer once its message was accepted, and tells the conversation's views. */
  recordQuestionAnswer(
    conversationId: string,
    target: { connectionId: string; issueKey: string; questionId: string },
    answer: { text: string; clientRequestId: string; userMessageId: string },
  ): void {
    // K-180: a replaced answer must be marked before the new one can be the current one.
    this.#o.store.supersedeQuestionAnswers(conversationId);
    const added = this.#o.store.insertQuestionAnswer({
      conversationId,
      ...target,
      answer: answer.text.trim(),
      clientRequestId: answer.clientRequestId,
      userMessageId: answer.userMessageId,
      answeredAt: new Date().toISOString(),
    });
    if (!added) return;
    this.#publish({
      type: 'jira.context.changed',
      sessionId: conversationId,
      payload: { conversationId },
    });
  }

  /**
   * K-180 (#190): messages of the conversation were replaced (edit and resend, K-144). The
   * Jira question answers they carried no longer answer their questions; the views are told.
   */
  answersSuperseded(conversationId: string): void {
    if (this.#o.store.supersedeQuestionAnswers(conversationId) === 0) return;
    this.#publish({
      type: 'jira.context.changed',
      sessionId: conversationId,
      payload: { conversationId },
    });
  }

  clearFocus(conversationId: string): void {
    if (!this.#o.store.clearFocus(conversationId))
      throw new NotFoundError('Konuşmanın odak kaydı yok');
    this.#publish({
      type: 'jira.context.changed',
      sessionId: conversationId,
      payload: { conversationId },
    });
  }

  getRead(id: string): JiraIssueRead {
    const read = this.#o.store.getRead(id);
    if (!read) throw new NotFoundError('Okuma kaydı bulunamadı');
    return read;
  }

  /**
   * The read's source document (K-114), built on demand from the stored read: no Jira request,
   * nothing stored or sent. A read made before the source fields existed is refused (409).
   */
  sourceDocument(readId: string): JiraSourceDocument {
    const read = this.getRead(readId);
    return toSourceDocument(read, this.getConnection(read.connectionId));
  }

  listReads(connectionId: string, issueKey: string): JiraIssueRead[] {
    this.#row(connectionId);
    return this.#o.store.listReads(connectionId, issueKey, 50);
  }

  /** `against` defaults to the latest read of the same issue. */
  diffFor(readId: string, against?: string): JiraIssueDiff {
    const from = this.getRead(readId);
    const to = against
      ? this.getRead(against)
      : (this.#o.store.latestRead(from.connectionId, from.issueKey) ?? from);
    if (to.issueKey !== from.issueKey || to.connectionId !== from.connectionId)
      throw new ConflictError('İki okuma aynı kayda ait değil');
    return diffReads(from, to);
  }

  /* --------------------------------- runs ---------------------------------- */

  /** Bus subscriber: links a new run to its conversation's issue. Never throws. */
  onEvent(event: ExecutionEvent): void {
    if (event.type !== 'run.created') return;
    try {
      this.#linkRun(event.payload.runId);
    } catch (err) {
      this.#o.logger.error(
        { err, runId: event.payload.runId },
        'run could not be linked to its jira issue',
      );
    }
  }

  #linkRun(runId: string): void {
    const { store } = this.#o;
    if (store.getRunLink(runId)) return;
    const run = this.#o.runs.getRun(runId);
    if (!run) return;
    let link = null as Parameters<JiraStore['insertRunLink']>[0] | null;
    const now = new Date().toISOString();
    if (run.rerunOf !== null) {
      // A replay tests what its source tested: same issue version.
      const source = store.getRunLink(run.rerunOf);
      if (source) link = { ...source, runId, linkedAt: now };
    } else if (run.conversationId !== null) {
      const focus = store.getFocus(run.conversationId);
      // K-459: a run named after an issue read here is that issue's (two issues in one request).
      const [named] = issueKeysIn(run.title);
      const read =
        focus &&
        ((named !== undefined ? store.latestReadIn(run.conversationId, named) : undefined) ??
          store.getRead(focus.readId));
      if (read) {
        const proposals = store
          .listProposals(run.conversationId, read.connectionId, read.issueKey)
          .filter((p) => p.kind !== 'question')
          .map((p) => p.item as JiraCriterion);
        link = {
          runId,
          connectionId: read.connectionId,
          issueKey: read.issueKey,
          readId: read.id,
          snapshot: read,
          criteria: [...read.criteria, ...proposals],
          linkedAt: now,
        };
      }
    }
    if (!link) return;
    const inserted = store.transaction(() => {
      const ok = store.insertRunLink(link);
      if (ok) store.setRunJiraKey(runId, link.issueKey);
      return ok;
    });
    if (!inserted) return;
    const published = link;
    // After the current delivery: never publish from inside another event's fan-out.
    queueMicrotask(() =>
      this.#publish({
        type: 'jira.run.linked',
        sessionId: run.conversationId,
        testRunId: runId,
        payload: { runId, readId: published.readId, issueKey: published.issueKey },
      }),
    );
  }

  async runLink(runId: string): Promise<JiraRunLink> {
    const link = this.#o.store.getRunLink(runId);
    if (!link) throw new NotFoundError('Koşu bir Jira kaydına bağlı değil');
    const latest = this.#o.store.latestRead(link.connectionId, link.issueKey);
    const newer =
      latest && latest.id !== link.snapshot.id && latest.readAt > link.snapshot.readAt
        ? latest
        : null;
    let report: RunReport | undefined;
    try {
      report = await this.#o.report?.(runId);
    } catch (err) {
      this.#o.logger.warn({ err, runId }, 'report unavailable for jira traceability');
    }
    const requirements = report?.traceability.requirements ?? [];
    const cases = report?.cases ?? [];
    // The report is the one source of the chain: with a plan its requirements, without one the
    // linked criteria themselves (`source: 'jira'`). A criterion the plan left out is
    // `not_in_plan`; the tests that still named it are shown, the report lists them as unknown
    // references.
    const planned = report?.traceability.source === 'plan';
    return {
      runId,
      connectionId: link.connectionId,
      issueKey: link.issueKey,
      linkedAt: link.linkedAt,
      snapshot: link.snapshot,
      criteria: link.criteria,
      latest: newer
        ? { readId: newer.id, readAt: newer.readAt, jiraUpdated: newer.jiraUpdated }
        : null,
      diff: newer ? diffReads(link.snapshot, newer) : null,
      traceability: link.criteria.map((criterion) => {
        const inReport = requirements.find((r) => r.id === criterion.id);
        const requirement = inReport ?? fromCases(criterion.id, cases);
        return {
          criterionId: criterion.id,
          kind: criterion.kind,
          sourceField: criterion.sourceField,
          sourceLabel: criterion.sourceLabel,
          text: criterion.text,
          status: inReport || !planned ? (requirement?.status ?? 'not_in_plan') : 'not_in_plan',
          scenarioIds: requirement?.scenarioIds ?? [],
          caseIds: requirement?.caseIds ?? [],
          assertionIds: requirement?.assertionIds ?? [],
          evidenceIds: requirement?.evidenceIds ?? [],
        };
      }),
    };
  }

  /** Re-reads the run's issue now; the run's snapshot is not touched. */
  async recheck(runId: string, signal?: AbortSignal): Promise<JiraRecheckResponse> {
    const link = this.#o.store.getRunLink(runId);
    if (!link) throw new NotFoundError('Koşu bir Jira kaydına bağlı değil');
    const read = await this.readIssue({
      ref: link.issueKey,
      connectionId: link.connectionId,
      signal,
    });
    return { read, diff: diffReads(link.snapshot, read) };
  }

  /**
   * For the report (FAZ 6): which plan requirement ids of a run are Jira criteria, with their
   * source. Empty when the run is not linked.
   */
  requirementSources(runId: string): JiraRequirementSource[] {
    const link = this.#o.store.getRunLink(runId);
    if (!link) return [];
    return link.criteria.map((criterion) => ({
      requirementId: criterion.id,
      issueKey: criterion.issueKey,
      kind: criterion.kind,
      sourceField: criterion.sourceField,
      sourceLabel: criterion.sourceLabel,
    }));
  }

  /**
   * For the report (FAZ 6): the criteria a run was linked with, as its requirement list when the
   * run has no plan. Null when the run is not linked.
   */
  requirementSet(runId: string): TraceRequirementSet | null {
    const link = this.#o.store.getRunLink(runId);
    if (!link) return null;
    return {
      issueKey: link.issueKey,
      criteria: link.criteria.map((criterion) => ({ id: criterion.id, text: criterion.text })),
      // K-441: what the linked read knew of the issue's attachments (metadata, never content).
      attachments: link.snapshot.issue.counts.attachments,
    };
  }

  /**
   * The conversation's focused issue and the criterion ids a plan for it should carry (explicit
   * criteria of the focused read, then the agent's stored proposals). Null without a focus.
   */
  focusCriteria(conversationId: string): {
    issueKey: string;
    readAt: string;
    explicitIds: string[];
    proposalIds: string[];
    contentPolicy: JiraContentPolicy;
  } | null {
    const focus = this.#o.store.getFocus(conversationId);
    if (!focus) return null;
    const read = this.#o.store.getRead(focus.readId);
    if (!read) return null;
    const proposalIds = this.#o.store
      .listProposals(conversationId, focus.connectionId, focus.issueKey)
      .filter((p) => p.kind !== 'question')
      .map((p) => (p.item as JiraCriterion).id);
    return {
      issueKey: focus.issueKey,
      readAt: read.readAt,
      explicitIds: read.criteria.map((criterion) => criterion.id),
      proposalIds,
      contentPolicy: this.contentPolicy(focus.connectionId),
    };
  }

  /**
   * Deterministic scope + risk of a read (K-121), with the agent's stored proposals and questions
   * of the conversation when there is one (the same answer `context()` gives the panel).
   */
  analysisFor(read: JiraIssueRead, conversationId?: string | null): JiraIssueAnalysis {
    const stored =
      conversationId !== undefined && conversationId !== null
        ? this.#o.store.listProposals(conversationId, read.connectionId, read.issueKey)
        : [];
    return analyzeIssue(read, {
      proposals: stored.filter((p) => p.kind !== 'question').map((p) => p.item as JiraCriterion),
      questions: [
        ...read.questions,
        ...stored.filter((p) => p.kind === 'question').map((p) => p.item as JiraOpenQuestion),
      ],
    });
  }

  /** K-428: the criteria the agent derived in this conversation for the issue that was read. */
  derivedCriteria(
    conversationId: string | null,
    read: Pick<JiraIssueRead, 'connectionId' | 'issueKey'>,
  ): JiraCriterion[] {
    if (conversationId === null) return [];
    return this.#o.store
      .listProposals(conversationId, read.connectionId, read.issueKey)
      .filter((p) => p.kind !== 'question')
      .map((p) => p.item as JiraCriterion);
  }

  /**
   * K-428: the names in an environment's vault, so the account is chosen and not asked. Null
   * without an environment or a vault, and when the vault does not answer: not knowing is no
   * reason to ask the user.
   */
  async vaultNames(environmentId: string | null): Promise<readonly string[] | null> {
    if (environmentId === null || this.#o.vaultNames === undefined) return null;
    try {
      return await this.#o.vaultNames(environmentId);
    } catch (err) {
      this.#o.logger.warn({ err, environmentId }, 'environment vault names could not be read');
      return null;
    }
  }

  /**
   * The connection's content policy (K-115, K-120). Fails closed: a connection that cannot be
   * found (deleted while a run goes on) is treated as `local_only`.
   */
  contentPolicy(connectionId: string): JiraContentPolicy {
    return this.#o.store.getConnection(connectionId)?.contentPolicy ?? 'local_only';
  }

  /**
   * The content policy of the connection a run is linked to; null when the run is not linked.
   * The report narrative (FAZ 6) asks before it sends requirement text to a model.
   */
  runContentPolicy(runId: string): JiraContentPolicy | null {
    const link = this.#o.store.getRunLink(runId);
    return link ? this.contentPolicy(link.connectionId) : null;
  }

  runLinkRow(runId: string): ReturnType<JiraStore['getRunLink']> {
    return this.#o.store.getRunLink(runId);
  }

  /**
   * Regression candidates of an issue: FINISHED runs linked to the issue itself or to its
   * subtasks and linked issues (the keys of the latest read on the same connection), newest
   * finish first, at most 50, each with its FAZ 6 verdict. Nothing is fetched from Jira. With
   * `connectionId` only that site; otherwise every connection that has the issue.
   */
  regressionCandidatesFor(issueKey: string, connectionId?: string): JiraRegressionCandidate[] {
    const connections =
      connectionId !== undefined
        ? [this.#row(connectionId).id]
        : this.#o.store.listConnections().map((row) => row.id);
    const rows: Array<{
      runId: string;
      issueKey: string;
      finishedAt: string;
      relation: JiraRegressionCandidate['relation'];
    }> = [];
    for (const id of connections) {
      const latest = this.#o.store.latestRead(id, issueKey);
      const related = latest
        ? [...latest.issue.relatedKeys.subtasks, ...latest.issue.relatedKeys.links]
        : [];
      const keys = [issueKey, ...new Set(related.filter((key) => key !== issueKey))];
      for (const row of this.#o.store.listFinishedRunLinks(
        id,
        keys,
        JIRA_REGRESSION_CANDIDATES_MAX,
      ))
        rows.push({
          ...row,
          relation: row.issueKey === issueKey ? 'same_issue' : 'linked_issue',
        });
    }
    rows.sort((a, b) =>
      a.finishedAt === b.finishedAt
        ? b.runId.localeCompare(a.runId)
        : b.finishedAt.localeCompare(a.finishedAt),
    );
    const kept = rows.slice(0, JIRA_REGRESSION_CANDIDATES_MAX);
    const runs = kept.flatMap((row) => this.#o.runs.getRun(row.runId) ?? []);
    const verdicts = this.#o.verdicts?.(runs) ?? new Map<string, ReportVerdict>();
    return kept.flatMap((row) => {
      // Without the reports module no verdict is invented: the run is left out.
      const verdict = verdicts.get(row.runId);
      return verdict === undefined
        ? []
        : [
            {
              runId: row.runId,
              key: row.issueKey,
              relation: row.relation,
              finishedAt: row.finishedAt,
              verdict,
            },
          ];
    });
  }
}

/** Subtask and linked-issue KEYS of an issue response (nothing else of them is kept). */
function relatedKeysOf(fields: Record<string, unknown>): JiraIssue['relatedKeys'] {
  const keyOf = (value: unknown): string[] => {
    const parsed = JiraIssueKey.safeParse(
      value && typeof value === 'object' ? (value as Record<string, unknown>).key : undefined,
    );
    return parsed.success ? [parsed.data] : [];
  };
  const unique = (keys: string[]): string[] => [...new Set(keys)].slice(0, 100);
  return {
    subtasks: unique(asArray(fields.subtasks).flatMap(keyOf)),
    links: unique(
      asArray(fields.issuelinks).flatMap((item) => {
        const link = (item ?? {}) as Record<string, unknown>;
        return [...keyOf(link.outwardIssue), ...keyOf(link.inwardIssue)];
      }),
    ),
  };
}

/**
 * The tests that named a criterion the report has no requirement for (the plan left it out, or
 * the report could not be built). Same status rule as the report: a "passed" without a
 * deterministic check and evidence for every passed check does not verify.
 */
function fromCases(
  criterionId: string,
  cases: RunReport['cases'],
): RunReport['traceability']['requirements'][number] | undefined {
  const linked = cases.filter((c) => c.requirementIds.includes(criterionId));
  if (linked.length === 0) return undefined;
  const status = requirementStatus(
    linked.map((c) => ({
      result: c.result,
      soundPass: c.checks.hasRequiredCheck && c.checks.evidenceLinked,
    })),
    false,
  );
  return {
    id: criterionId,
    text: '',
    testable: true,
    status,
    scenarioIds: [...new Set(linked.flatMap((c) => (c.scenarioId ? [c.scenarioId] : [])))],
    caseIds: linked.map((c) => c.id),
    assertionIds: [...new Set(linked.flatMap((c) => c.assertionIds))],
    evidenceIds: [...new Set(linked.flatMap((c) => c.evidenceIds))],
  };
}

/**
 * Field-by-field and criterion-by-criterion difference of two reads of one issue. The fields
 * added with the source identity (resolution, parent, custom fields) are compared only when both
 * reads carry them; `changed` follows `contentChanged` (K-118).
 */
export function diffReads(from: JiraIssueRead, to: JiraIssueRead): JiraIssueDiff {
  const a = from.issue;
  const b = to.issue;
  const fields: JiraIssueDiff['fields'] = [];
  const compare = (field: string, before: string | null, after: string | null): void => {
    if (before !== after) fields.push({ field, before, after });
  };
  const list = (items: readonly string[]): string => items.join(', ');
  compare('summary', a.summary, b.summary);
  compare('description', a.description, b.description);
  compare('status', a.status, b.status);
  compare('issueType', a.issueType, b.issueType);
  compare('priority', a.priority, b.priority);
  compare('labels', list(a.labels), list(b.labels));
  compare('components', list(a.components), list(b.components));
  compare('fixVersions', list(a.fixVersions), list(b.fixVersions));
  compare(
    'attachments',
    list(a.attachments.map((x) => x.filename)),
    list(b.attachments.map((x) => x.filename)),
  );
  if (a.sourceId !== null && b.sourceId !== null) {
    compare('resolution', a.resolution?.name ?? null, b.resolution?.name ?? null);
    compare('parent', a.parent?.key ?? null, b.parent?.key ?? null);
    const fieldText = (issue: JiraIssue, id: string): string | null =>
      issue.customFields.find((f) => f.id === id)?.text ?? null;
    for (const id of new Set([...a.customFields, ...b.customFields].map((f) => f.id)))
      compare(id, fieldText(a, id), fieldText(b, id));
  }
  const beforeIds = new Set(from.criteria.map((c) => c.id));
  const afterIds = new Set(to.criteria.map((c) => c.id));
  return {
    fromReadId: from.id,
    toReadId: to.id,
    fromUpdated: from.jiraUpdated,
    toUpdated: to.jiraUpdated,
    changed: contentChanged(from, to),
    fields,
    criteria: {
      added: to.criteria.filter((c) => !beforeIds.has(c.id)),
      removed: from.criteria.filter((c) => !afterIds.has(c.id)),
      unchangedIds: from.criteria.filter((c) => afterIds.has(c.id)).map((c) => c.id),
    },
  };
}
