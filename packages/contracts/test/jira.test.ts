import { describe, expect, it } from 'vitest';
import {
  CreateJiraConnectionRequest,
  CreateJiraWriteApprovalRequest,
  JiraIssueRead,
  ErrorCode,
  ExecutionEvent,
  JiraCriterion,
  JiraErrorCode,
  JiraCloudId,
  JiraConnection,
  JIRA_AUTH_FOR,
  JIRA_AUTH_METHODS_FOR,
  JiraApprovalRefusalReason,
  JiraIssueKey,
  JiraWriteBlocker,
  JiraWritePreview,
  JiraWriteTarget,
  ReportTraceability,
  StudioTool,
  ToolCallRecord,
  UpdateJiraDefectDraftRequest,
  ConversationJiraContext,
  JIRA_CUSTOM_FIELDS_MAX,
  JIRA_MARKDOWN_MAX,
  JIRA_PROJECTS_MAX,
  JIRA_REGRESSION_CANDIDATES_MAX,
  JiraAgentEnvelope,
  jiraAgentSourceRef,
  JiraContentPolicy,
  JiraDefectDraft,
  JiraIssue,
  JiraParentRef,
  JiraProjectAccess,
  JiraProjectListResponse,
  JiraRegressionCandidate,
  JiraRegressionCandidateListResponse,
  JiraRiskAssessment,
  JiraSourceDocument,
  JiraSourceId,
  JiraSyncCursor,
  JiraTestScope,
  UpdateJiraConnectionRequest,
  jiraSourceId,
} from '../src/index.ts';

const HASH = 'a'.repeat(64);

describe('FAZ 7 Jira sözleşmeleri', () => {
  it('Cloud yalnız e-posta + API belirteciyle, Data Center yalnız PAT ile kabul edilir', () => {
    const cloud = {
      baseUrl: 'https://ornek.atlassian.net',
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'Salt okunur',
      email: 'qa@example.test',
      token: 'ATATT-test-token-123',
    };
    expect(CreateJiraConnectionRequest.safeParse(cloud).success).toBe(true);
    expect(CreateJiraConnectionRequest.safeParse({ ...cloud, authMethod: 'pat' }).success).toBe(
      false,
    );
    const { email: _email, ...noEmail } = cloud;
    expect(CreateJiraConnectionRequest.safeParse(noEmail).success).toBe(false);
    expect(
      CreateJiraConnectionRequest.safeParse({
        ...noEmail,
        deployment: 'data_center',
        authMethod: 'pat',
      }).success,
    ).toBe(true);
    // Bilinmeyen alan (ör. "password") reddedilir; belirteçte boşluk olmaz.
    expect(CreateJiraConnectionRequest.safeParse({ ...cloud, password: 'x' }).success).toBe(false);
    expect(
      CreateJiraConnectionRequest.safeParse({ ...cloud, token: 'iki parça belirteç' }).success,
    ).toBe(false);
  });

  it('Cloud kapsamlı belirteç (scoped_api_token): e-posta zorunlu, Data Center ile olmaz', () => {
    const scoped = {
      baseUrl: 'https://ornek.atlassian.net',
      deployment: 'cloud',
      authMethod: 'scoped_api_token',
      accountLabel: 'Salt okunur (kapsamlı)',
      email: 'qa@example.test',
      token: 'ATATT-scoped-test-123',
    };
    expect(CreateJiraConnectionRequest.safeParse(scoped).success).toBe(true);
    const { email: _email, ...noEmail } = scoped;
    expect(CreateJiraConnectionRequest.safeParse(noEmail).success).toBe(false);
    expect(
      CreateJiraConnectionRequest.safeParse({ ...scoped, deployment: 'data_center' }).success,
    ).toBe(false);
    // cloudId istemciden gelmez: sunucu çözer.
    expect(
      CreateJiraConnectionRequest.safeParse({
        ...scoped,
        cloudId: '0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69',
      }).success,
    ).toBe(false);
    expect(JIRA_AUTH_METHODS_FOR.cloud).toEqual(['api_token', 'scoped_api_token']);
    expect(JIRA_AUTH_METHODS_FOR.data_center).toEqual(['pat']);
    expect(JIRA_AUTH_FOR.cloud).toBe('api_token');
  });

  it('bağlantı: yol, cloudId ve API kökü eklemelidir; cloudId kanonik UUID', () => {
    const connection = {
      id: '11111111-1111-4111-8111-111111111111',
      baseUrl: 'https://ornek.atlassian.net',
      deployment: 'cloud',
      authMethod: 'scoped_api_token',
      apiVersion: '3',
      accountLabel: 'x',
      credentialStored: true,
      writes: 'disabled',
      criteriaFields: [],
      status: {
        state: 'scope_missing',
        checkedAt: null,
        detail: null,
        httpStatus: 401,
        retryAfterSec: null,
        lastConnectedAt: null,
        remoteDisplayName: null,
      },
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    // Eski yanıt (yeni alanlar yok) hâlâ geçerli.
    expect(JiraConnection.safeParse(connection).success).toBe(true);
    const routed = {
      ...connection,
      apiRoute: 'cloud_gateway',
      cloudId: '0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69',
      apiBaseUrl: 'https://api.atlassian.com/ex/jira/0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69',
    };
    expect(JiraConnection.safeParse(routed).success).toBe(true);
    for (const bad of ['0b6c1f5e3a3d4c8e9a512f2d3c4b5a69', '../../admin', 'x'.repeat(36)])
      expect(JiraConnection.safeParse({ ...routed, cloudId: bad }).success).toBe(false);
    expect(JiraConnection.safeParse({ ...routed, apiRoute: 'other' }).success).toBe(false);
    expect(JiraCloudId.safeParse('0B6C1F5E-3A3D-4C8E-9A51-2F2D3C4B5A69').success).toBe(true);
    expect(JiraErrorCode.options).toEqual(
      expect.arrayContaining(['jira_scope_missing', 'jira_cloud_id_unresolved']),
    );
  });

  it('kayıt anahtarı biçimi', () => {
    expect(JiraIssueKey.safeParse('MOB-1245').success).toBe(true);
    expect(JiraIssueKey.safeParse('A_B2-7').success).toBe(true);
    expect(JiraIssueKey.safeParse('mob-1').success).toBe(false);
    expect(JiraIssueKey.safeParse('M-1').success).toBe(false);
    expect(JiraIssueKey.safeParse('MOB-0').success).toBe(false);
  });

  it('kriter kimliği AC- + 10 onaltılık hanedir ve tür üç değerden biridir', () => {
    const base = {
      id: 'AC-0123456789',
      issueKey: 'MOB-1',
      kind: 'explicit',
      sourceField: 'description',
      sourceLabel: 'Açıklama',
      text: 'x',
      order: 0,
      rationale: null,
    };
    expect(JiraCriterion.safeParse(base).success).toBe(true);
    expect(JiraCriterion.safeParse({ ...base, id: 'AC-1' }).success).toBe(false);
    expect(JiraCriterion.safeParse({ ...base, kind: 'guess' }).success).toBe(false);
  });

  it('yazma hedefi işleme göre zorunlu alan ister', () => {
    expect(JiraWriteTarget.safeParse({ connectionId: 'c', operation: 'comment' }).success).toBe(
      false,
    );
    expect(
      JiraWriteTarget.safeParse({ connectionId: 'c', operation: 'comment', issueKey: 'MOB-1' })
        .success,
    ).toBe(true);
    expect(
      JiraWriteTarget.safeParse({ connectionId: 'c', operation: 'create_issue', projectKey: 'MOB' })
        .success,
    ).toBe(true);
    expect(
      CreateJiraWriteApprovalRequest.safeParse({
        connectionId: 'c',
        operation: 'comment',
        issueKey: 'MOB-1',
        contentHash: 'kısa',
      }).success,
    ).toBe(false);
    expect(
      CreateJiraWriteApprovalRequest.safeParse({
        connectionId: 'c',
        operation: 'comment',
        issueKey: 'MOB-1',
        contentHash: HASH,
      }).success,
    ).toBe(true);
    expect(UpdateJiraDefectDraftRequest.safeParse({ status: 'published' }).success).toBe(false);
  });

  it('hata kodları API hata koduna, araçlar kataloğa, olaylar birliğe eklidir', () => {
    for (const code of JiraErrorCode.options) expect(ErrorCode.options).toContain(code);
    for (const tool of ['jira.issue.get', 'jira.issue.related', 'jira.criteria.propose'])
      expect(StudioTool.options).toContain(tool);
    const envelope = {
      v: 1,
      id: 'e1',
      timestamp: '2026-12-19T10:00:00.000Z',
      sequence: 1,
      sessionId: null,
      runId: null,
      agentId: null,
      stepId: null,
    };
    expect(
      ExecutionEvent.safeParse({
        ...envelope,
        type: 'jira.issue.read',
        payload: {
          readId: 'r',
          connectionId: 'c',
          issueKey: 'MOB-1',
          conversationId: null,
          changedSincePrevious: false,
        },
      }).success,
    ).toBe(true);
    // Olay yükü metin taşımaz: bilinmeyen alan atılır, içerik olay günlüğüne girmez.
    const parsed = ExecutionEvent.parse({
      ...envelope,
      type: 'jira.connection.changed',
      payload: { connectionId: 'c', deleted: false, token: 'gizli' },
    });
    expect(JSON.stringify(parsed)).not.toContain('gizli');
  });
});

describe('inceleme düzeltmeleri', () => {
  it('yazma onayı isteği hedef kuralını paylaşır (#12)', () => {
    const base = { connectionId: 'c1', contentHash: 'a'.repeat(64) };
    expect(
      CreateJiraWriteApprovalRequest.safeParse({ ...base, operation: 'comment' }).success,
    ).toBe(false);
    expect(
      CreateJiraWriteApprovalRequest.safeParse({
        ...base,
        operation: 'create_issue',
        issueKey: 'MOB-1',
      }).success,
    ).toBe(false);
    expect(
      CreateJiraWriteApprovalRequest.safeParse({ ...base, operation: 'comment', issueKey: 'MOB-1' })
        .success,
    ).toBe(true);
  });

  it('eklemeli alanlar: focusChangedFrom varsayılanı null, ortam kartı fromJiraText isteğe bağlı', () => {
    expect(JiraIssueRead.shape.focusChangedFrom.parse(undefined)).toBeNull();
  });
});

describe('gerçek koşu düzeltmeleri (eklemeli)', () => {
  const envelope = {
    v: 1,
    id: 'e1',
    timestamp: '2026-12-19T10:00:00.000Z',
    sequence: 1,
    sessionId: null,
    runId: 'r',
    agentId: 'qa-orchestrator',
    stepId: null,
  };

  it('ortam adayı adres ve yazma iznini isteğe bağlı taşır; eski okuma yine geçerli', () => {
    const candidates = JiraIssueRead.shape.environment.shape.candidates;
    const old = { id: 'e', name: 'Pazar', kind: 'local' };
    expect(candidates.parse([old])).toEqual([old]);
    const now = { ...old, baseUrl: 'http://127.0.0.1:8891', allowWrites: true };
    expect(candidates.parse([now])).toEqual([now]);
  });

  it('araç çağrısı ve tool.failed yalnız biçimli hata kodu taşır', () => {
    const call = {
      id: 't1',
      tool: 'jira.issue.get',
      status: 'failed',
      summary: 'Jira kaydı DENIED-1',
      detail: 'Araç çağrısı başarısız oldu [jira_forbidden]',
      startedAt: '2026-12-19T10:00:00.000Z',
      finishedAt: '2026-12-19T10:00:01.000Z',
    };
    expect(ToolCallRecord.parse(call).code).toBeUndefined();
    expect(ToolCallRecord.parse({ ...call, code: 'jira_forbidden' }).code).toBe('jira_forbidden');
    expect(ToolCallRecord.safeParse({ ...call, code: 'Jira: izin yok' }).success).toBe(false);
    const failed = (payload: Record<string, unknown>) =>
      ExecutionEvent.safeParse({
        ...envelope,
        type: 'tool.failed',
        payload: {
          conversationId: null,
          messageId: null,
          runId: 'r',
          toolUseId: 't1',
          tool: 'jira.issue.get',
          testRunId: null,
          message: 'Araç çağrısı başarısız oldu',
          ...payload,
        },
      }).success;
    expect(failed({})).toBe(true);
    expect(failed({ code: 'jira_unavailable' })).toBe(true);
    expect(failed({ code: 'token=abc' })).toBe(false);
  });

  it("izlenebilirlik kaynağı 'jira' olabilir", () => {
    expect(ReportTraceability.shape.source.options).toEqual([
      'plan',
      'jira',
      'case_requirements',
      'none',
    ]);
  });
});

describe('FAZ7-D eklemeleri', () => {
  it('kaydın alt iş / bağlı kayıt anahtarları eklemeli; yalnız geçerli anahtar', () => {
    const base = {
      connectionId: 'c1',
      key: 'MOB-1245',
      projectKey: 'MOB',
      url: 'https://ornek.atlassian.net/browse/MOB-1245',
      summary: 's',
      description: '',
      descriptionFormat: 'none',
      status: null,
      issueType: null,
      priority: null,
      labels: [],
      components: [],
      fixVersions: [],
      created: null,
      updated: '2026-12-19T10:00:00.000+0000',
      attachments: [],
      counts: { subtasks: 1, links: 1, attachments: 0 },
      redactions: 0,
      truncated: false,
    };
    expect(JiraIssue.parse(base).relatedKeys).toEqual({ subtasks: [], links: [] });
    const keys = { subtasks: ['MOB-1246'], links: ['WEB-7'] };
    expect(JiraIssue.parse({ ...base, relatedKeys: keys }).relatedKeys).toEqual(keys);
    expect(
      JiraIssue.safeParse({ ...base, relatedKeys: { subtasks: ['kötü'], links: [] } }).success,
    ).toBe(false);
  });

  it('taslağın ön koşulları eklemeli (eski taslakta boş), en çok 2000', () => {
    expect(JiraDefectDraft.shape.preconditions.parse(undefined)).toBe('');
    expect(JiraDefectDraft.shape.preconditions.safeParse('a'.repeat(2001)).success).toBe(false);
  });
});

describe('onay reddi nedenleri (eklemeli)', () => {
  it('öncelik sırası sözleşmede; önizleme engel kodları eski yanıtta boş dizi', () => {
    expect(JiraApprovalRefusalReason.options).toEqual([
      'unsettled',
      'draft_closed',
      'stale_approval',
      'writes_disabled',
      'credential_missing',
      // K-122, appended last: the precedence of the others is unchanged.
      'site_write_locked',
    ]);
    expect(JiraWriteBlocker.options).not.toContain('stale_approval');
    expect(JiraWriteBlocker.options).toContain('site_write_locked');
    const preview = {
      draftId: 'd1',
      target: {
        connectionId: 'c1',
        operation: 'comment',
        issueKey: 'DEMO-1',
        projectKey: null,
        issueType: null,
      },
      siteOrigin: 'https://example.atlassian.net',
      method: 'POST',
      path: '/rest/api/3/issue/DEMO-1/comment',
      body: '{}',
      contentHash: 'a'.repeat(64),
      idempotencyKey: 'b'.repeat(16),
      writesEnabled: false,
      blockers: ['Bu bağlantıda dış yazma kapalı.'],
    };
    expect(JiraWritePreview.parse(preview).blockerReasons).toEqual([]);
    expect(
      JiraWritePreview.parse({ ...preview, blockerReasons: ['writes_disabled'] }).blockerReasons,
    ).toEqual(['writes_disabled']);
    expect(
      JiraWritePreview.safeParse({ ...preview, blockerReasons: ['stale_approval'] }).success,
    ).toBe(false);
  });
});

describe('FAZ 7 güncel istem (eklemeli sözleşmeler)', () => {
  const issue = {
    connectionId: 'c1',
    key: 'MOB-1245',
    projectKey: 'MOB',
    url: 'https://ornek.atlassian.net/browse/MOB-1245',
    summary: 'Giriş',
    description: 'Açıklama',
    descriptionFormat: 'adf',
    status: 'Açık',
    issueType: 'Story',
    priority: 'High',
    labels: [],
    components: [],
    fixVersions: [],
    created: null,
    updated: '2026-12-19T10:00:00.000+0000',
    attachments: [],
    counts: { subtasks: 0, links: 0, attachments: 0 },
    redactions: 0,
    truncated: false,
  };
  const read = {
    id: 'r1',
    connectionId: 'c1',
    issueKey: 'MOB-1245',
    conversationId: null,
    readAt: '2026-12-19T10:00:00.000Z',
    jiraUpdated: issue.updated,
    contentHash: HASH,
    issue,
    criteria: [],
    questions: [],
    environment: { status: 'not_requested', requested: null, environmentId: null, candidates: [] },
    previousReadId: null,
    changedSincePrevious: false,
  };
  const revision = {
    jiraUpdated: issue.updated,
    contentHash: HASH,
    readId: 'r1',
    previousReadId: null,
    hashVersion: 2,
  };
  const accessScope = {
    connectionId: 'c1',
    siteOrigin: 'https://ornek.atlassian.net',
    projectKey: 'MOB',
    securityLevel: null,
    commentVisibilityFiltered: true,
  };

  it('eski (0011 öncesi) okuma yeni alanların varsayılanlarıyla okunur', () => {
    const parsed = JiraIssueRead.parse(read);
    expect(parsed.revision).toBeNull();
    expect(parsed.issue).toMatchObject({
      issueId: null,
      sourceId: null,
      project: null,
      resolution: null,
      resolutionDate: null,
      parent: null,
      customFields: [],
      descriptionMarkdown: '',
      accessScope: null,
    });
  });

  it('yeni okuma kimlik, proje, çözüm, üst kayıt, özel alan ve erişim kapsamı taşır', () => {
    const full = {
      ...issue,
      issueId: '10042',
      sourceId: 'jira:ornek.atlassian.net:10042',
      project: { key: 'MOB', id: '10000', name: 'Mobil' },
      resolution: { name: 'Done' },
      resolutionDate: '2026-12-19T11:00:00.000+0000',
      parent: { key: 'MOB-1', isEpic: true },
      customFields: [{ id: 'customfield_10050', name: 'Hedef sürüm notu', text: 'x' }],
      descriptionMarkdown: '## Kabul kriterleri\n- a',
      accessScope,
    };
    expect(JiraIssue.parse(full)).toMatchObject(full);
    expect(JiraIssueRead.parse({ ...read, issue: full, revision }).revision).toEqual(revision);
    // K-118: a revision without a hash version (stored before it existed) is version 1.
    const { hashVersion: _v, ...unversioned } = revision;
    expect(
      JiraIssueRead.parse({ ...read, issue: full, revision: unversioned }).revision?.hashVersion,
    ).toBe(1);
    expect(JiraIssue.safeParse({ ...full, issueId: 'MOB-1245' }).success).toBe(false);
    expect(JiraIssue.safeParse({ ...full, sourceId: 'MOB-1245' }).success).toBe(false);
    expect(
      JiraIssue.safeParse({
        ...full,
        customFields: [{ id: 'summary', name: 'Özet', text: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      JiraIssue.safeParse({
        ...full,
        customFields: Array.from({ length: JIRA_CUSTOM_FIELDS_MAX + 1 }, (_, i) => ({
          id: `customfield_${10000 + i}`,
          name: 'a',
          text: 'b',
        })),
      }).success,
    ).toBe(false);
    expect(
      JiraIssue.safeParse({ ...full, descriptionMarkdown: 'a'.repeat(JIRA_MARKDOWN_MAX + 1) })
        .success,
    ).toBe(false);
    // DC Epic Link yalnız anahtar verir: özet isteğe bağlıdır.
    expect(JiraParentRef.safeParse({ key: 'MOB-1', isEpic: true }).success).toBe(true);
    expect(JiraParentRef.safeParse({ key: 'MOB-1' }).success).toBe(false);
  });

  it('kaynak kimliği kararlı biçimdedir: cloudId yeğlenir, yoksa host', () => {
    expect(jiraSourceId({ cloudId: null, host: 'Ornek.Atlassian.net' }, '10042')).toBe(
      'jira:ornek.atlassian.net:10042',
    );
    expect(jiraSourceId({ cloudId: null, host: 'jira.ornek.com:8443' }, '7')).toBe(
      'jira:jira.ornek.com:8443:7',
    );
    const cloudId = 'A1B2C3D4-0000-4000-8000-00000000000F';
    expect(jiraSourceId({ cloudId, host: 'ornek.atlassian.net' }, '10042')).toBe(
      `jira:${cloudId.toLowerCase()}:10042`,
    );
    expect(() => jiraSourceId({ cloudId: null, host: 'ornek.atlassian.net' }, 'MOB-1')).toThrow();
    expect(JiraSourceId.safeParse('jira:ornek.atlassian.net:').success).toBe(false);
    expect(JiraSourceId.safeParse('jira:ornek/x:1').success).toBe(false);
  });

  it('bağlantı: içerik politikası varsayılanı external_model_allowed, iki değer; ek alanlar en çok 20', () => {
    const connection = {
      id: 'c1',
      baseUrl: 'https://ornek.atlassian.net',
      deployment: 'cloud',
      authMethod: 'api_token',
      apiVersion: '3',
      accountLabel: 'x',
      credentialStored: true,
      writes: 'disabled',
      criteriaFields: [],
      status: {
        state: 'connected',
        checkedAt: null,
        detail: null,
        httpStatus: null,
        retryAfterSec: null,
        lastConnectedAt: null,
        remoteDisplayName: null,
      },
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    };
    const parsed = JiraConnection.parse(connection);
    expect(parsed.contentPolicy).toBe('external_model_allowed');
    expect(parsed.extraFields).toEqual([]);
    expect(JiraContentPolicy.options).toEqual(['external_model_allowed', 'local_only']);
    expect(JiraConnection.parse({ ...connection, contentPolicy: 'local_only' }).contentPolicy).toBe(
      'local_only',
    );
    expect(UpdateJiraConnectionRequest.safeParse({ contentPolicy: 'local_only' }).success).toBe(
      true,
    );
    expect(JiraConnection.safeParse({ ...connection, contentPolicy: 'external' }).success).toBe(
      false,
    );
    const many = Array.from({ length: 21 }, (_, i) => `customfield_${i + 1}`);
    expect(JiraConnection.safeParse({ ...connection, extraFields: many }).success).toBe(false);
    expect(UpdateJiraConnectionRequest.safeParse({ extraFields: many.slice(0, 20) }).success).toBe(
      true,
    );
    expect(UpdateJiraConnectionRequest.safeParse({ extraFields: ['description'] }).success).toBe(
      false,
    );
    expect(UpdateJiraConnectionRequest.safeParse({ contentPolicy: 'external' }).success).toBe(
      false,
    );
  });

  it('proje listesi en çok 50; truncated varsayılanı false', () => {
    const item = { key: 'MOB', id: '10000', name: 'Mobil' };
    expect(JiraProjectListResponse.parse({ items: [item] }).truncated).toBe(false);
    expect(
      JiraProjectListResponse.safeParse({
        items: Array.from({ length: JIRA_PROJECTS_MAX + 1 }, () => item),
      }).success,
    ).toBe(false);
    expect(JiraProjectAccess.safeParse({ ...item, id: 'abc' }).success).toBe(false);
  });

  it('kaynak belgesi ve eşitleme imleci', () => {
    const doc = {
      sourceId: 'jira:ornek.atlassian.net:10042',
      system: 'jira',
      issueId: '10042',
      key: 'MOB-1245',
      project: { key: 'MOB', id: '10000', name: 'Mobil' },
      url: issue.url,
      title: 'Giriş',
      updatedAt: issue.updated,
      revision,
      accessScope,
      markdown: '# MOB-1245 Giriş',
      fields: {
        type: 'Story',
        status: 'Açık',
        priority: null,
        labels: [],
        components: [],
        resolution: null,
        parent: null,
      },
      acceptanceCriteria: [{ id: 'AC-0123456789', text: 'a', origin: 'explicit' }],
      links: {
        subtasks: [],
        related: [{ key: 'MOB-2', relation: 'blocks', direction: 'outward' }],
      },
      contentPolicy: 'local_only',
    };
    expect(JiraSourceDocument.parse(doc)).toEqual(doc);
    expect(JiraSourceDocument.safeParse({ ...doc, system: 'confluence' }).success).toBe(false);
    expect(JiraSourceDocument.safeParse({ ...doc, issueId: null }).success).toBe(false);
    expect(
      JiraSyncCursor.safeParse({ projectKey: 'MOB', updatedSince: null, pageToken: null }).success,
    ).toBe(true);
    expect(
      JiraSyncCursor.safeParse({ projectKey: 'mob', updatedSince: null, pageToken: null }).success,
    ).toBe(false);
  });

  it('ajan zarfı içeriksizdir: bilinmeyen alan ve içerik reddedilir', () => {
    const envelope = {
      key: 'MOB-1245',
      readId: 'r1',
      sourceRef: null,
      criteria: [{ id: 'AC-0123456789', origin: 'explicit', field: 'customfield_10050' }],
      counts: { criteria: 1, comments: null, subtasks: 0, links: 2, attachments: 0 },
      questions: [{ id: 'Q-0123456789', kind: 'environment', criterionId: null }],
      environment: read.environment,
      contentWithheld: true,
      policy: 'local_only',
    };
    expect(JiraAgentEnvelope.parse(envelope)).toEqual(envelope);
    expect(JiraAgentEnvelope.safeParse({ ...envelope, summary: 'Giriş' }).success).toBe(false);
    expect(
      JiraAgentEnvelope.safeParse({
        ...envelope,
        criteria: [{ ...envelope.criteria[0], text: 'Kullanıcı giriş yapar' }],
      }).success,
    ).toBe(false);
    expect(
      JiraAgentEnvelope.safeParse({
        ...envelope,
        criteria: [{ ...envelope.criteria[0], field: 'Kabul Kriterleri' }],
      }).success,
    ).toBe(false);
    expect(
      JiraAgentEnvelope.safeParse({
        ...envelope,
        questions: [{ ...envelope.questions[0], text: 'Hangi ortam?' }],
      }).success,
    ).toBe(false);
    expect(JiraAgentEnvelope.safeParse({ ...envelope, contentWithheld: false }).success).toBe(
      false,
    );
    // #140: the site never travels in the envelope; only a connection alias does.
    expect(
      JiraAgentEnvelope.safeParse({ ...envelope, sourceId: 'jira:jira.sirket.local:10001' })
        .success,
    ).toBe(false);
    expect(
      JiraAgentEnvelope.safeParse({ ...envelope, sourceRef: 'jira:jira.sirket.local:10001' })
        .success,
    ).toBe(false);
    expect(jiraAgentSourceRef('22222222-2222-4222-8222-222222222222', '10001')).toBe(
      'jira:conn-22222222:10001',
    );
    expect(() => jiraAgentSourceRef('jira.sirket.local', '10001')).toThrow();
  });

  it('hata taslağı ön koşul taşır (varsayılan boş, en çok 2000); yama gövdesi kabul eder', () => {
    const draft = {
      id: 'd1',
      runId: 'r',
      caseId: 'c',
      connectionId: null,
      issueKey: null,
      title: 't',
      environment: 'e',
      steps: [],
      expected: 'x',
      actual: 'y',
      reproduction: 'z',
      evidence: [],
      status: 'draft',
      contentHash: HASH,
      published: null,
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    };
    expect(JiraDefectDraft.parse(draft).preconditions).toBe('');
    expect(JiraDefectDraft.safeParse({ ...draft, preconditions: 'a'.repeat(2001) }).success).toBe(
      false,
    );
    expect(UpdateJiraDefectDraftRequest.parse({ preconditions: 'Hesap açık' })).toEqual({
      preconditions: 'Hesap açık',
    });
  });

  it('kapsam, risk ve regresyon adayı; bağlam varsayılanları', () => {
    const scope = {
      inScope: [
        { source: 'criterion', ref: 'AC-0123456789', text: 'a', criterionIds: ['AC-0123456789'] },
      ],
      outOfScope: [
        { source: 'attachment', ref: 'ek', text: 'Ek içeriği indirilmez', criterionIds: [] },
      ],
      basis: [{ source: 'component', detail: 'Ödeme' }],
    };
    expect(JiraTestScope.parse(scope)).toEqual(scope);
    const risk = { level: 'high', factors: [{ code: 'priority', weight: 30, detail: 'High' }] };
    expect(JiraRiskAssessment.parse(risk)).toEqual(risk);
    expect(JiraRiskAssessment.safeParse({ ...risk, level: 'critical' }).success).toBe(false);
    expect(
      JiraRiskAssessment.safeParse({
        level: 'low',
        factors: [{ code: 'x', weight: 1, detail: '' }],
      }).success,
    ).toBe(false);
    expect(
      JiraRiskAssessment.safeParse({
        level: 'low',
        factors: [{ code: 'priority', weight: 101, detail: '' }],
      }).success,
    ).toBe(false);
    const candidate = {
      runId: 'run1',
      key: 'MOB-2',
      relation: 'linked_issue',
      finishedAt: '2026-12-19T10:00:00.000Z',
      verdict: 'passed',
    };
    expect(JiraRegressionCandidateListResponse.parse({ items: [candidate] }).items).toHaveLength(1);
    expect(JiraRegressionCandidate.safeParse({ ...candidate, relation: 'same_epic' }).success).toBe(
      false,
    );
    expect(
      JiraRegressionCandidateListResponse.safeParse({
        items: Array.from({ length: JIRA_REGRESSION_CANDIDATES_MAX + 1 }, () => candidate),
      }).success,
    ).toBe(false);
    const context = ConversationJiraContext.parse({
      conversationId: 'k1',
      focus: null,
      read: null,
      proposals: [],
      questions: [],
      runs: [],
    });
    expect(context.analysis).toBeNull();
    expect(context.regressionCandidates).toEqual([]);
    expect(
      ConversationJiraContext.parse({
        ...context,
        analysis: { readId: 'r1', scope, risk },
      }).analysis?.risk.level,
    ).toBe('high');
  });
});
