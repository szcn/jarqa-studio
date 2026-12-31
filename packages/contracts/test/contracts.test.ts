import { describe, expect, it } from 'vitest';
import {
  ApiError,
  DEFAULT_WORKSPACE_LAYOUT,
  Draft,
  DraftId,
  ExecutionEvent,
  ExecutionStatus,
  PreferenceKey,
  ServerMessage,
  AGENT_DEFAULT_LIMITS,
  AgentDefinition,
  AgentListResponse,
  DefinitionName,
  MessagePart,
  WorkspaceDraft,
  ImportSkillRequest,
  ScenarioState,
  SkillEditOp,
  ApiAssertionSpec,
  BrowserAction,
  Evidence,
  Locator,
  RunState,
  TestResult,
  UiAssertionSpec,
  isRunTerminal,
  ExecutionState,
  Json,
  Verdict,
  WorkspaceLayout,
  WorkspacePanel,
  deriveStatus,
  isTerminalState,
  AnswerQuestionRequest,
  DEFAULT_BROWSER_CONFIG,
  EventPageResponse,
  EVENT_PAGE_MAX,
  EvidenceContentSlice,
  EvidenceListResponse,
  ListEventsQuery,
  PlanScenario,
  PreferenceScope,
  PreferencesResponse,
  RunSummary,
  WORKSPACE_DRAFT_REVISIONS_MAX,
  WORKSPACE_PREFERENCE_VALUES,
  WorkspaceDraftRevision,
  WorkspaceDraftRevisionsResponse,
  WorkspacePreferenceKey,
  WorkspacePreferences,
  WorkspacePreferenceScope,
  conversationOfPreferenceScope,
  workspacePreferenceScope,
} from '../src/index.ts';
import type { ExecutionEventInput } from '../src/index.ts';

const envelope = {
  v: 1,
  id: 'e1',
  timestamp: '2026-12-18T22:00:00.000Z',
  sequence: 1,
  sessionId: null,
  runId: null,
  agentId: null,
  stepId: null,
};

describe('ExecutionStatus', () => {
  it('istemdeki on bir durumu içerir', () => {
    expect(ExecutionStatus.options).toEqual([
      'pending',
      'running',
      'waiting_for_input',
      'paused',
      'passed',
      'failed',
      'blocked',
      'skipped',
      'inconclusive',
      'cancelled',
      'error',
    ]);
  });

  it('yaşam döngüsü ile hükmü ayırır', () => {
    expect(ExecutionState.options).not.toContain('passed');
    expect(Verdict.options).not.toContain('running');
    expect(isTerminalState('finished')).toBe(true);
    expect(isTerminalState('cancelled')).toBe(true);
    expect(isTerminalState('paused')).toBe(false);
  });

  it('gösterilen durum state ve verdict çiftinden türer', () => {
    expect(deriveStatus('running', null)).toBe('running');
    expect(deriveStatus('finished', 'passed')).toBe('passed');
    expect(deriveStatus('finished', 'failed')).toBe('failed');
    expect(deriveStatus('cancelled', 'passed')).toBe('cancelled');
    for (const state of ExecutionState.options) {
      for (const verdict of [null, ...Verdict.options]) {
        expect(ExecutionStatus.options).toContain(deriveStatus(state, verdict));
      }
    }
  });

  it('bitmiş ama hükümsüz iş asla geçti görünmez', () => {
    expect(deriveStatus('finished', null)).toBe('inconclusive');
  });

  it('koşu durumu ile test sonucu ayrı alanlardır', () => {
    expect(RunState.safeParse('passed').success).toBe(false);
    expect(RunState.safeParse('completed').success).toBe(true);
    expect(TestResult.safeParse('completed').success).toBe(false);
    expect(TestResult.options).toEqual([...Verdict.options, 'cancelled']);
    expect(isRunTerminal('paused')).toBe(false);
    expect(isRunTerminal('error')).toBe(true);
  });

  it('eylem ve doğrulama kayıtları bilinmeyen alanı reddeder', () => {
    const target = { locator: { role: 'button', name: 'Giriş yap' } };
    expect(BrowserAction.safeParse({ action: 'click', target }).success).toBe(true);
    expect(BrowserAction.safeParse({ action: 'click', target, script: 'x' }).success).toBe(false);
    expect(BrowserAction.safeParse({ action: 'eval', code: '1' }).success).toBe(false);
    expect(UiAssertionSpec.safeParse({ type: 'visible', target }).success).toBe(true);
    expect(ApiAssertionSpec.safeParse({ type: 'status', expected: 200 }).success).toBe(true);
    expect(ApiAssertionSpec.safeParse({ type: 'status', expected: 'ok' }).success).toBe(false);
    expect(Locator.safeParse({ xpath: '//a' }).success).toBe(false);
  });

  it('kanıt yolu veri dizininden çıkamaz', () => {
    const ok = Evidence.shape.relativePath;
    expect(ok.safeParse('runs/r1/screenshots/a.png').success).toBe(true);
    expect(ok.safeParse('../x').success).toBe(false);
    expect(ok.safeParse('/etc/passwd').success).toBe(false);
  });
});

describe('ExecutionEvent', () => {
  it('geçerli olayı kabul eder ve yükü tipe göre ayırır', () => {
    const parsed = ExecutionEvent.parse({
      ...envelope,
      type: 'draft.updated',
      payload: { draftId: 'new-conversation', deleted: false },
    });
    expect(parsed.type).toBe('draft.updated');
  });

  it('bilinmeyen olay tipini reddeder', () => {
    expect(ExecutionEvent.safeParse({ ...envelope, type: 'nope', payload: {} }).success).toBe(
      false,
    );
  });

  it('tipe uymayan yükü reddeder', () => {
    const result = ExecutionEvent.safeParse({
      ...envelope,
      type: 'step.completed',
      payload: { verdict: 'running' },
    });
    expect(result.success).toBe(false);
  });

  it('zarf alanları zorunludur', () => {
    const { sequence: _sequence, ...withoutSequence } = envelope;
    const result = ExecutionEvent.safeParse({
      ...withoutSequence,
      type: 'run.paused',
      payload: {},
    });
    expect(result.success).toBe(false);
  });

  it('kalp atışı olay değildir', () => {
    expect(
      ExecutionEvent.safeParse({ ...envelope, type: 'system.heartbeat', payload: {} }).success,
    ).toBe(false);
    expect(
      ServerMessage.safeParse({ kind: 'heartbeat', serverTime: envelope.timestamp }).success,
    ).toBe(true);
  });

  it('başarısız adım geçti hükmü taşıyamaz', () => {
    const base = { ...envelope, type: 'step.failed' };
    expect(ExecutionEvent.safeParse({ ...base, payload: { verdict: 'failed' } }).success).toBe(
      true,
    );
    expect(ExecutionEvent.safeParse({ ...base, payload: { verdict: 'passed' } }).success).toBe(
      false,
    );
  });

  it('zarf sürümü zorunludur', () => {
    const { v: _v, ...withoutVersion } = envelope;
    expect(
      ExecutionEvent.safeParse({ ...withoutVersion, type: 'run.paused', payload: {} }).success,
    ).toBe(false);
  });

  it('olay tipleri tekildir', () => {
    const types = ExecutionEvent.options.map((option) => option.shape.type.value);
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('WorkspaceLayout', () => {
  it('varsayılan yerleşim şemaya uyar', () => {
    expect(WorkspaceLayout.parse(DEFAULT_WORKSPACE_LAYOUT)).toEqual(DEFAULT_WORKSPACE_LAYOUT);
  });

  it('katalog dışı panel türünü reddeder (model kod ya da HTML ekleyemez)', () => {
    expect(WorkspacePanel.safeParse({ id: 'p1', kind: 'custom_html' }).success).toBe(false);
  });

  it('sohbet genişliğini 20–80 aralığında tutar', () => {
    expect(WorkspaceLayout.safeParse({ ...DEFAULT_WORKSPACE_LAYOUT, chatSize: 5 }).success).toBe(
      false,
    );
    expect(WorkspaceLayout.safeParse({ ...DEFAULT_WORKSPACE_LAYOUT, chatSize: 95 }).success).toBe(
      false,
    );
  });

  it('panel içerik taşıyamaz: bilinmeyen alan reddedilir', () => {
    expect(
      WorkspacePanel.safeParse({ id: 'p1', kind: 'test_plan', target: { html: '<script>' } })
        .success,
    ).toBe(false);
    expect(
      WorkspacePanel.safeParse({ id: 'p1', kind: 'test_plan', target: { runId: 'r1' } }).success,
    ).toBe(true);
  });

  it('FAZ 3 panel türlerini hedefleriyle kabul eder', () => {
    const panels = [
      { id: 'a1', kind: 'agent_editor', target: { agentId: 'ui-test-expert' } },
      { id: 'a2', kind: 'agent_editor', target: { draftId: 'd1' } },
      { id: 's1', kind: 'task_selection', target: { draftId: 'd2', conversationId: 'c1' } },
      { id: 'q1', kind: 'user_input_request', target: { questionId: 'q1' } },
    ];
    for (const panel of panels) expect(WorkspacePanel.safeParse(panel).success).toBe(true);
    expect(WorkspacePanel.safeParse({ id: 'x', kind: 'agent_runner' }).success).toBe(false);
  });

  it('FAZ 7 Jira panelini okuma, kayıt ve bağlantı başvurusuyla kabul eder', () => {
    const panels = [
      { id: 'j1', kind: 'jira_viewer', target: { readId: 'read-1' } },
      { id: 'j2', kind: 'jira_viewer', target: { connectionId: 'c1', issueKey: 'DEMO-1' } },
      { id: 'j3', kind: 'jira_viewer', target: { runId: 'r1', conversationId: 'k1' } },
    ];
    for (const panel of panels) expect(WorkspacePanel.safeParse(panel).success).toBe(true);
    // Anahtar biçimi denetlenir: panel hedefi içerik ya da adres taşıyamaz.
    for (const issueKey of ['demo-1', 'DEMO-0', 'https://evil.example.test/browse/DEMO-1', ''])
      expect(
        WorkspacePanel.safeParse({ id: 'j', kind: 'jira_viewer', target: { issueKey } }).success,
      ).toBe(false);
    expect(
      WorkspacePanel.safeParse({ id: 'j', kind: 'jira_viewer', target: { summary: 'x' } }).success,
    ).toBe(false);
  });

  it('yinelenen panel kimliğini ve boşa başvuruyu reddeder', () => {
    const panel = { id: 'p1', kind: 'test_plan', pinned: false, target: {} };
    expect(
      WorkspaceLayout.safeParse({ ...DEFAULT_WORKSPACE_LAYOUT, panels: [panel, panel] }).success,
    ).toBe(false);
    expect(
      WorkspaceLayout.safeParse({ ...DEFAULT_WORKSPACE_LAYOUT, activePanelId: 'yok' }).success,
    ).toBe(false);
    expect(
      WorkspaceLayout.safeParse({
        ...DEFAULT_WORKSPACE_LAYOUT,
        panels: [panel],
        activePanelId: 'p1',
        fullscreenPanelId: 'p1',
      }).success,
    ).toBe(true);
  });

  it('eski sürüm yerleşimi reddeder', () => {
    expect(WorkspaceLayout.safeParse({ ...DEFAULT_WORKSPACE_LAYOUT, version: 0 }).success).toBe(
      false,
    );
  });
});

describe('API sözleşmeleri', () => {
  it('taslak kimliği güvenli karakterlerle sınırlıdır', () => {
    expect(DraftId.safeParse('new-conversation').success).toBe(true);
    expect(DraftId.safeParse('../etc/passwd').success).toBe(false);
    expect(DraftId.safeParse('').success).toBe(false);
  });

  it('taslak uzunluk sınırını uygular', () => {
    const base = { id: 'a', updatedAt: envelope.timestamp };
    expect(Draft.safeParse({ ...base, text: 'x'.repeat(20_000) }).success).toBe(true);
    expect(Draft.safeParse({ ...base, text: 'x'.repeat(20_001) }).success).toBe(false);
  });

  it('kayıtlı olmayan taslak boş metin ve null zamanla ifade edilir', () => {
    expect(Draft.safeParse({ id: 'a', text: '', updatedAt: null }).success).toBe(true);
  });

  it('JSON derinlik sınırını yığını taşırmadan uygular', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 5000; i += 1) deep = [deep];
    expect(Json.safeParse(deep).success).toBe(false);
    expect(Json.safeParse({ a: [1, 'x', null, { b: true }] }).success).toBe(true);
    expect(Json.safeParse({ a: undefined }).success).toBe(false);
    expect(Json.safeParse(Number.NaN).success).toBe(false);
    expect(Json.safeParse(new Date()).success).toBe(false);
  });

  it('tercih anahtarı noktalı küçük harf biçimindedir', () => {
    expect(PreferenceKey.safeParse('sidebar.collapsed').success).toBe(true);
    expect(PreferenceKey.safeParse('Sidebar').success).toBe(false);
    expect(PreferenceKey.safeParse('a b').success).toBe(false);
  });

  it('hata gövdesi istek kimliği taşır', () => {
    expect(
      ApiError.safeParse({ error: { code: 'not_found', message: 'yok', requestId: 'r1' } }).success,
    ).toBe(true);
    expect(ApiError.safeParse({ error: { code: 'not_found', message: 'yok' } }).success).toBe(
      false,
    );
  });

  it('WebSocket iletisi hello ve event türlerini ayırır', () => {
    expect(
      ServerMessage.parse({
        kind: 'hello',
        serverTime: envelope.timestamp,
        bootId: 'b1',
        lastSequence: 0,
        resyncRequired: false,
      }).kind,
    ).toBe('hello');
    expect(ServerMessage.safeParse({ kind: 'event', event: { type: 'x' } }).success).toBe(false);
  });
});

describe('FAZ 3 sözleşmeleri', () => {
  it('tanım adı kuralını uygular', () => {
    expect(DefinitionName.safeParse('professional-qa').success).toBe(true);
    expect(DefinitionName.safeParse('Professional QA').success).toBe(false);
    expect(DefinitionName.safeParse('../etc').success).toBe(false);
  });

  it('ajan tanımı yalnız katalogdaki araçları kabul eder', () => {
    const agent = {
      id: 'ui-test-expert',
      name: 'UI Test Expert',
      description: 'Arayüz testleri tasarlar',
      role: 'UI test uzmanı',
      expertise: [],
      instructions: '# Yöntem',
      capabilities: ['ui_testing'],
      supportedTasks: ['ui_test'],
      allowedTools: ['skill.read'],
      skills: ['professional-qa'],
      provider: null,
      model: null,
      inputs: [],
      outputFormat: [],
      qualityCriteria: [],
      evidenceRequirements: [],
      limits: AGENT_DEFAULT_LIMITS,
      version: '1.0.0',
      status: 'enabled',
    };
    expect(AgentDefinition.safeParse(agent).success).toBe(true);
    expect(AgentDefinition.safeParse({ ...agent, allowedTools: ['Bash'] }).success).toBe(false);
    expect(AgentDefinition.safeParse({ ...agent, skills: ['../x'] }).success).toBe(false);
  });

  it('devir parçası nedeni taşır; ajanlar ve neden null olabilir', () => {
    const part = { type: 'handoff', fromAgentId: 'qa-orchestrator', toAgentId: 'skill-architect' };
    expect(MessagePart.parse({ ...part, reason: 'Skill yazımı' })).toEqual({
      ...part,
      reason: 'Skill yazımı',
    });
    expect(MessagePart.safeParse({ ...part, toAgentId: null, reason: null }).success).toBe(true);
    expect(MessagePart.safeParse(part).success).toBe(false);
    expect(MessagePart.safeParse({ ...part, reason: 'x'.repeat(401) }).success).toBe(false);
    expect(
      MessagePart.safeParse({ ...part, fromAgentId: 'Not A Name', reason: null }).success,
    ).toBe(false);
  });

  it('ajan listesi varsayılan ajanı ister (null olabilir)', () => {
    expect(
      AgentListResponse.safeParse({ items: [], tools: [], defaultAgentId: null }).success,
    ).toBe(true);
    expect(
      AgentListResponse.parse({ items: [], tools: [], defaultAgentId: 'qa-orchestrator' })
        .defaultAgentId,
    ).toBe('qa-orchestrator');
    expect(AgentListResponse.safeParse({ items: [], tools: [] }).success).toBe(false);
  });

  it('taslağın ileti bağı verilmezse null olur', () => {
    const draft = {
      id: '11111111-1111-4111-8111-111111111111',
      conversationId: '22222222-2222-4222-8222-222222222222',
      kind: 'plan',
      name: null,
      title: 'Test planı',
      content: '{}',
      previousContent: null,
      baseRevision: null,
      issues: [],
      valid: true,
      status: 'draft',
      iteration: 1,
      savedRevision: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(WorkspaceDraft.parse(draft).messageId).toBeNull();
    const messageId = '33333333-3333-4333-8333-333333333333';
    expect(WorkspaceDraft.parse({ ...draft, messageId }).messageId).toBe(messageId);
  });

  it('çalıştırılmamış senaryo geçti durumunu alamaz', () => {
    expect(ScenarioState.safeParse('passed').success).toBe(false);
    expect(ScenarioState.options).toEqual(['designed', 'pending', 'blocked']);
  });

  it('içe aktarma isteği markdown ya da paketten tam olarak birini ister', () => {
    expect(ImportSkillRequest.safeParse({ markdown: '# x' }).success).toBe(true);
    expect(ImportSkillRequest.safeParse({}).success).toBe(false);
  });

  it('görsel düzenleyici işlemi bilinmeyen alanı reddeder', () => {
    expect(SkillEditOp.safeParse({ op: 'set_metadata', field: 'title', value: 'Ad' }).success).toBe(
      true,
    );
    expect(SkillEditOp.safeParse({ op: 'set_metadata', field: 'hooks', value: 'x' }).success).toBe(
      false,
    );
  });
});

describe('FAZ 2 sözleşmeleri', () => {
  const now = '2026-12-19T07:00:00.000Z';
  const conversation = {
    id: 'c1',
    title: 'Deneme',
    titleSource: 'auto',
    providerKind: 'claude-local',
    model: null,
    agentId: null,
    activeMessageId: null,
    messageCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };

  it('konuşma ve ileti şemaları geçerli örneği kabul eder', async () => {
    const c = await import('../src/index.ts');
    expect(c.Conversation.parse(conversation).id).toBe('c1');
    const message = c.Message.parse({
      id: 'm1',
      conversationId: 'c1',
      role: 'assistant',
      status: 'streaming',
      parts: [
        { type: 'text', text: 'mer' },
        { type: 'text', text: 'haba' },
      ],
      replyTo: 'm0',
      model: null,
      error: null,
      stopReason: null,
      usage: null,
      supersededAt: null,
      sessionMode: null,
      agentId: null,
      agentRunId: null,
      createdAt: now,
      completedAt: null,
    });
    expect(c.messageText(message)).toBe('merhaba');
  });

  it('gönderim isteği boş metni ve geçersiz yinelenmezlik anahtarını reddeder', async () => {
    const c = await import('../src/index.ts');
    expect(
      c.SendMessageRequest.safeParse({ text: '   ', clientRequestId: 'abcdefgh' }).success,
    ).toBe(false);
    expect(c.SendMessageRequest.safeParse({ text: 'selam', clientRequestId: 'kısa' }).success).toBe(
      false,
    );
    expect(c.SendMessageRequest.parse({ text: ' selam ', clientRequestId: 'abcdefgh' }).text).toBe(
      'selam',
    );
  });

  it('güncelleme isteği boş gövdeyi ve bilinmeyen alanı reddeder', async () => {
    const c = await import('../src/index.ts');
    expect(c.UpdateConversationRequest.safeParse({}).success).toBe(false);
    expect(c.UpdateConversationRequest.safeParse({ baska: 1 }).success).toBe(false);
    expect(c.UpdateConversationRequest.parse({ archived: true }).archived).toBe(true);
  });

  it('akış parçası taşıma iletisidir, olay değildir', async () => {
    const c = await import('../src/index.ts');
    const delta = {
      kind: 'delta',
      conversationId: 'c1',
      messageId: 'm1',
      partIndex: 0,
      offset: 3,
      text: 'haba',
    };
    expect(c.ServerMessage.parse(delta).kind).toBe('delta');
    const types = c.ExecutionEvent.options.map((o) => o.shape.type.value as string);
    expect(types).not.toContain('message.delta');
    for (const t of [
      'conversation.created',
      'message.created',
      'message.started',
      'message.completed',
      'message.failed',
      'message.cancelled',
      'runtime.connected',
      'runtime.disconnected',
      'runtime.rate_limited',
      'session.resumed',
      'tool.started',
      'tool.completed',
      'tool.failed',
    ])
      expect(types).toContain(t);
  });

  it('#653: yeniden deneme olayı ve kullanım sınırı nedeni sözleşmededir', async () => {
    const c = await import('../src/index.ts');
    const retrying = {
      v: 1,
      id: 'e1',
      timestamp: now,
      sequence: 4,
      sessionId: 'c1',
      runId: null,
      agentId: null,
      stepId: null,
      type: 'message.retrying',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        agentId: null,
        agentRunId: null,
        attempt: 2,
        maxAttempts: 10,
        delayMs: 2000,
        status: null,
      },
    };
    expect(c.ExecutionEvent.safeParse(retrying).success).toBe(true);
    for (const bad of [{ attempt: 0 }, { maxAttempts: 1.5 }, { delayMs: -1 }, { status: '429' }])
      expect(
        c.ExecutionEvent.safeParse({ ...retrying, payload: { ...retrying.payload, ...bad } })
          .success,
      ).toBe(false);

    const refused = { code: 'rate_limited', message: 'Kullanım sınırı doldu.', retryable: true };
    // Eklemeli alan: taşımayan eski kayıt aynen okunur.
    expect(c.MessageError.parse(refused)).toEqual(refused);
    expect(c.MessageError.parse({ ...refused, usageLimit: { resetsAt: now } }).usageLimit).toEqual({
      resetsAt: now,
    });
    expect(c.MessageError.parse({ ...refused, usageLimit: { resetsAt: null } }).usageLimit).toEqual(
      { resetsAt: null },
    );
    expect(
      c.MessageError.safeParse({ ...refused, usageLimit: { resetsAt: '17:00' } }).success,
    ).toBe(false);

    const issue = { code: 'usage_limit', caseIds: [], text: 'Koşu, Claude kullanım sınırına…' };
    expect(c.ReportEnvironmentIssue.parse(issue)).toEqual(issue);
  });

  it('gevşek zarf bilinmeyen türdeki olayın sırasını okur', async () => {
    const c = await import('../src/index.ts');
    const parsed = c.EventEnvelope.parse({
      v: 1,
      id: 'e1',
      timestamp: now,
      sequence: 9,
      sessionId: null,
      runId: null,
      agentId: null,
      stepId: null,
      type: 'gelecek.olay',
      payload: { x: 1 },
    });
    expect(parsed.sequence).toBe(9);
  });

  it('canlı kare: `browserOpen` eklemedir; taşımayan eski yük "açık" sayılır', async () => {
    const c = await import('../src/index.ts');
    const frame = {
      runId: 'r1',
      sequence: 4,
      capturedAt: '2026-12-19T10:00:00.000Z',
      url: 'http://127.0.0.1:8896/',
      title: 'Sayfa',
    };
    const viewport = { width: 1280, height: 800 };
    expect(c.LiveFrame.parse({ ...frame, viewport }).browserOpen).toBe(true);
    expect(c.LiveFrame.parse({ ...frame, viewport, browserOpen: false }).browserOpen).toBe(false);
    const event = (payload: object) =>
      c.ExecutionEvent.parse({ ...envelope, type: 'run.frame', payload });
    expect(event(frame).payload).toMatchObject({ browserOpen: true, sensitive: false });
    expect(event({ ...frame, browserOpen: false }).payload).toMatchObject({ browserOpen: false });
  });

  it('konuşma taslağı kimliği taslak kimliği şemasına uyar', async () => {
    const c = await import('../src/index.ts');
    expect(
      c.DraftId.safeParse(c.conversationDraftId('0534cfe9-4381-4327-99ff-7410ab9ab7df')).success,
    ).toBe(true);
  });
});

describe('FAZ 5 sözleşmeleri', () => {
  const at = '2026-12-19T10:00:00.000Z';

  describe('olay kimlikleri', () => {
    it('zarfın yeni kimlikleri verilmezse null olur (FAZ 5 öncesi kayıtlar geçerli kalır)', () => {
      const old = ExecutionEvent.parse({
        ...envelope,
        type: 'run.state',
        payload: {
          runId: 'r1',
          conversationId: null,
          state: 'running',
          pausePending: false,
          result: null,
        },
      });
      expect(old).toMatchObject({
        testRunId: null,
        agentRunId: null,
        caseId: null,
        messageId: null,
      });
      // Yükteki yeni alanlar isteğe bağlıdır: eski yükte yoktur, yenisinde null olabilir.
      expect(old.payload).not.toHaveProperty('agentRunId');
    });

    it('yeni kimlikleri taşıyan olayları kabul eder', () => {
      const ids = { testRunId: 'r1', agentRunId: 'ar1', caseId: 'k1', messageId: 'm1' };
      const samples = [
        ['run.created', { runId: 'r1', conversationId: 'c1', agentRunId: 'ar1' }],
        [
          'run.state',
          {
            runId: 'r1',
            conversationId: 'c1',
            state: 'paused',
            pausePending: false,
            result: null,
            agentRunId: null,
          },
        ],
        [
          'run.case.updated',
          { runId: 'r1', caseId: 'k1', state: 'running', result: null, agentId: 'ui-test-expert' },
        ],
        [
          'run.step.updated',
          { runId: 'r1', stepId: 's1', caseId: 'k1', index: 0, status: 'running', agentId: null },
        ],
        [
          'run.assertion.recorded',
          { runId: 'r1', caseId: 'k1', assertionId: 'a1', status: 'failed', stepId: 's1' },
        ],
        [
          'run.evidence.added',
          {
            runId: 'r1',
            evidenceId: 'e1',
            type: 'screenshot',
            caseId: 'k1',
            stepId: 's1',
            agentId: 'ui-test-expert',
          },
        ],
        [
          'message.started',
          {
            conversationId: 'c1',
            messageId: 'm1',
            agentId: 'ui-test-expert',
            agentRunId: 'ar1',
            replyTo: null,
            providerKind: 'claude-local',
          },
        ],
        [
          'message.cancelled',
          {
            conversationId: 'c1',
            messageId: 'm1',
            agentId: null,
            agentRunId: null,
            reason: 'user',
          },
        ],
        [
          'question.answered',
          {
            questionId: 'q1',
            conversationId: 'c1',
            status: 'answered',
            testRunId: 'r1',
            messageId: 'm1',
            answerMessageId: 'm2',
          },
        ],
        [
          'workspace.draft.updated',
          {
            draftId: 'd1',
            conversationId: 'c1',
            kind: 'skill',
            iteration: 1,
            status: 'draft',
            messageId: 'm1',
          },
        ],
        ['preferences.updated', { scope: 'workspace:c1', key: 'followMode' }],
      ] as const;
      for (const [type, payload] of samples) {
        const parsed = ExecutionEvent.parse({ ...envelope, ...ids, type, payload });
        expect(parsed, type).toMatchObject({ ...ids, payload });
      }
    });

    it('kimlik alanları yanlış türde olamaz', () => {
      const state = {
        runId: 'r1',
        conversationId: null,
        state: 'running',
        pausePending: false,
        result: null,
      };
      expect(
        ExecutionEvent.safeParse({ ...envelope, testRunId: 7, type: 'run.state', payload: state })
          .success,
      ).toBe(false);
      expect(
        ExecutionEvent.safeParse({
          ...envelope,
          type: 'run.state',
          payload: { ...state, agentRunId: '' },
        }).success,
      ).toBe(false);
      expect(
        ExecutionEvent.safeParse({
          ...envelope,
          type: 'run.step.updated',
          payload: {
            runId: 'r1',
            stepId: 's1',
            caseId: null,
            index: 0,
            status: 'running',
            agentId: 'Not A Name',
          },
        }).success,
      ).toBe(false);
    });

    it('yayın girdisinde yeni alanlar verilmeyebilir', () => {
      const input: ExecutionEventInput = {
        type: 'question.asked',
        payload: { questionId: 'q1', conversationId: 'c1', messageId: 'm1' },
      };
      const explicit: ExecutionEventInput = {
        type: 'run.created',
        testRunId: 'r1',
        agentRunId: 'ar1',
        caseId: null,
        messageId: null,
        payload: { runId: 'r1', conversationId: null },
      };
      expect([input.type, explicit.type]).toEqual(['question.asked', 'run.created']);
    });
  });

  describe('olay sayfası', () => {
    it('sorguyu ayrıştırır, varsayılanları uygular, sınırları denetler', () => {
      expect(ListEventsQuery.parse({ scope: 'run', id: 'r1' })).toEqual({
        scope: 'run',
        id: 'r1',
        after: 0,
        limit: 200,
      });
      expect(
        ListEventsQuery.parse({ scope: 'agentRun', id: 'a', after: '41', limit: '500' }),
      ).toMatchObject({ after: 41, limit: EVENT_PAGE_MAX });
      for (const bad of [
        { scope: 'step', id: 'x' },
        { scope: 'run' },
        { scope: 'run', id: '' },
        { scope: 'run', id: 'x', limit: '0' },
        { scope: 'run', id: 'x', limit: String(EVENT_PAGE_MAX + 1) },
        { scope: 'run', id: 'x', after: '-1' },
        { scope: 'run', id: 'x', after: '1.5' },
      ])
        expect(ListEventsQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    });

    it('yanıt, akıştaki zarfla aynı olayları taşır', () => {
      const event = {
        ...envelope,
        type: 'conversation.updated',
        payload: { conversationId: 'c1' },
      };
      const page = EventPageResponse.parse({
        items: [event],
        lastSequence: 1,
        hasMore: false,
        resyncRequired: false,
      });
      expect(ServerMessage.parse({ kind: 'event', event }).kind).toBe('event');
      expect(page.items[0]).toEqual(ExecutionEvent.parse(event));
      expect(
        EventPageResponse.safeParse({ items: [], lastSequence: 0, hasMore: false }).success,
      ).toBe(false);
      expect(
        EventPageResponse.safeParse({
          items: [{ ...event, type: 'unknown.type' }],
          lastSequence: 1,
          hasMore: false,
          resyncRequired: false,
        }).success,
      ).toBe(false);
    });
  });

  describe('soru yanıtı', () => {
    it('clientRequestId isteğe bağlıdır; biçimi ileti gönderimindekiyle aynıdır', () => {
      const answers = [{ id: 'q1', value: 'x' }];
      expect(AnswerQuestionRequest.parse({ answers })).not.toHaveProperty('clientRequestId');
      expect(
        AnswerQuestionRequest.parse({
          answers,
          clientRequestId: 'b2a3c1de-0000-4000-8000-00000001',
        }).clientRequestId,
      ).toBe('b2a3c1de-0000-4000-8000-00000001');
      for (const clientRequestId of ['short', 'has space 12345', 'x'.repeat(65), 7])
        expect(AnswerQuestionRequest.safeParse({ answers, clientRequestId }).success).toBe(false);
      // Sıkı nesne: bilinmeyen alan hâlâ reddedilir.
      expect(AnswerQuestionRequest.safeParse({ answers, requestId: 'abcdefgh' }).success).toBe(
        false,
      );
    });
  });

  describe('kanıt sayfalama ve dilimleme', () => {
    it('kanıt listesi eski biçimi de sayfalı biçimi de kabul eder', () => {
      expect(EvidenceListResponse.parse({ items: [] })).toEqual({ items: [] });
      expect(
        EvidenceListResponse.parse({ items: [], hasMore: true, nextCursor: 'e9' }),
      ).toMatchObject({ hasMore: true, nextCursor: 'e9' });
      expect(EvidenceListResponse.parse({ items: [], hasMore: false, nextCursor: null })).toEqual({
        items: [],
        hasMore: false,
        nextCursor: null,
      });
    });

    it('içerik dilimi konumlarını ve metni taşır', () => {
      const slice = {
        evidenceId: 'e1',
        mediaType: 'application/json',
        offset: 0,
        length: 12,
        totalBytes: 40,
        nextOffset: 12,
        hasMore: true,
        text: '{"a":"şu"}',
      };
      expect(EvidenceContentSlice.parse(slice)).toEqual(slice);
      expect(
        EvidenceContentSlice.parse({ ...slice, nextOffset: null, hasMore: false }).nextOffset,
      ).toBeNull();
      for (const bad of [{ offset: -1 }, { length: 1.5 }, { text: undefined }, { nextOffset: -3 }])
        expect(EvidenceContentSlice.safeParse({ ...slice, ...bad }).success).toBe(false);
    });
  });

  describe('çalışma alanı tercihleri', () => {
    it('kapsam: genel kapsamlar ve workspace:<konuşma>', () => {
      expect(PreferenceScope.parse('app')).toBe('app');
      expect(PreferenceScope.parse('workspace')).toBe('workspace');
      const scope = workspacePreferenceScope('b2a3c1de-0000-4000-8000-000000000001');
      expect(PreferenceScope.parse(scope)).toBe(scope);
      expect(WorkspacePreferenceScope.parse(scope)).toBe(scope);
      expect(conversationOfPreferenceScope(scope)).toBe('b2a3c1de-0000-4000-8000-000000000001');
      expect(conversationOfPreferenceScope('workspace')).toBeNull();
      expect(conversationOfPreferenceScope('app')).toBeNull();
      for (const bad of ['workspace:', 'run:r1', 'workspace:a/b', 'workspace:a b', 'other', 7])
        expect(PreferenceScope.safeParse(bad).success, String(bad)).toBe(false);
      expect(PreferencesResponse.parse({ scope, values: { followMode: 'auto' } }).scope).toBe(
        scope,
      );
    });

    it('anahtar kümesi kapalıdır ve her anahtarın şeması vardır', () => {
      expect(WorkspacePreferenceKey.options).toEqual([
        'followMode',
        'pinnedPanel',
        'layout',
        'watchedAgentRunId',
      ]);
      expect(Object.keys(WORKSPACE_PREFERENCE_VALUES).sort()).toEqual(
        [...WorkspacePreferenceKey.options].sort(),
      );
      const { followMode, pinnedPanel, layout, watchedAgentRunId } = WORKSPACE_PREFERENCE_VALUES;
      expect(followMode.safeParse('auto').success).toBe(true);
      expect(followMode.safeParse('manual').success).toBe(true);
      expect(followMode.safeParse('off').success).toBe(false);
      expect(pinnedPanel.safeParse('live_browser').success).toBe(true);
      expect(pinnedPanel.safeParse('api_inspector:step-12').success).toBe(true);
      expect(pinnedPanel.safeParse(null).success).toBe(true);
      expect(pinnedPanel.safeParse('').success).toBe(false);
      expect(pinnedPanel.safeParse('<img onerror=x>').success).toBe(false);
      expect(layout.safeParse({ sizes: [40, 60], nested: { a: null } }).success).toBe(true);
      expect(layout.safeParse([1]).success).toBe(false);
      expect(layout.safeParse({ fn: () => 1 }).success).toBe(false);
      expect(watchedAgentRunId.safeParse('ar1').success).toBe(true);
      expect(watchedAgentRunId.safeParse(null).success).toBe(true);
      expect(watchedAgentRunId.safeParse('').success).toBe(false);
    });

    it('değerler nesnesi bilinmeyen anahtarı reddeder; her anahtar isteğe bağlıdır', () => {
      expect(WorkspacePreferences.parse({})).toEqual({});
      expect(
        WorkspacePreferences.parse({ followMode: 'manual', pinnedPanel: null, layout: {} }),
      ).toEqual({ followMode: 'manual', pinnedPanel: null, layout: {} });
      expect(WorkspacePreferences.safeParse({ theme: 'dark' }).success).toBe(false);
    });
  });

  describe('plan senaryosu ve panel hedefi', () => {
    const scenario = {
      id: 'S1',
      title: 'Boş e-posta',
      type: 'negative',
      priority: 'high',
      covers: ['R1'],
      preconditions: [],
      steps: ['Formu boş gönder'],
      expectedResult: 'Hata görünür',
      state: 'designed',
      stateReason: null,
    };

    it('eski senaryo geçerli kalır: agentId ve skillRef null olur', () => {
      expect(PlanScenario.parse(scenario)).toMatchObject({ agentId: null, skillRef: null });
    });

    it('senaryo kendi ajanını ve skill revizyonunu taşıyabilir', () => {
      const parsed = PlanScenario.parse({
        ...scenario,
        agentId: 'ui-test-expert',
        skillRef: { name: 'form-validation', revision: 3 },
      });
      expect(parsed.agentId).toBe('ui-test-expert');
      expect(parsed.skillRef).toEqual({ name: 'form-validation', revision: 3 });
      for (const bad of [
        { agentId: 'Not A Name' },
        { skillRef: { name: 'form-validation' } },
        { skillRef: { name: 'form-validation', revision: 0 } },
        { skillRef: { name: 'Bad Name', revision: 1 } },
        { skillRef: 'form-validation' },
      ])
        expect(PlanScenario.safeParse({ ...scenario, ...bad }).success, JSON.stringify(bad)).toBe(
          false,
        );
    });

    it('panel hedefi assertionId taşıyabilir; bilinmeyen alan hâlâ reddedilir', () => {
      const panel = WorkspacePanel.parse({
        id: 'p1',
        kind: 'failure_analysis',
        target: { runId: 'r1', caseId: 'k1', assertionId: 'a1' },
      });
      expect(panel.target).toEqual({ runId: 'r1', caseId: 'k1', assertionId: 'a1' });
      expect(WorkspacePanel.parse({ id: 'p1', kind: 'failure_analysis' }).target).toEqual({});
      for (const target of [{ assertionId: '' }, { assertionId: 7 }, { assertion: 'a1' }])
        expect(
          WorkspacePanel.safeParse({ id: 'p1', kind: 'failure_analysis', target }).success,
        ).toBe(false);
    });
  });

  describe('taslak sürümleri', () => {
    it('sürüm listesi yanıtını ayrıştırır', () => {
      const revision = {
        draftId: 'd1',
        iteration: 3,
        content: '# Taslak',
        valid: false,
        issueCount: 2,
        updatedAt: at,
      };
      expect(WorkspaceDraftRevisionsResponse.parse({ items: [revision] }).items[0]).toEqual(
        WorkspaceDraftRevision.parse(revision),
      );
      expect(WorkspaceDraftRevisionsResponse.parse({ items: [] })).toEqual({ items: [] });
      expect(WORKSPACE_DRAFT_REVISIONS_MAX).toBe(20);
      for (const bad of [{ iteration: 0 }, { issueCount: -1 }, { valid: 'yes' }, { content: null }])
        expect(WorkspaceDraftRevision.safeParse({ ...revision, ...bad }).success).toBe(false);
      expect(WorkspaceDraftRevisionsResponse.safeParse({}).success).toBe(false);
    });
  });

  describe('koşu özeti', () => {
    const run = {
      id: 'r1',
      conversationId: 'c1',
      agentRunId: 'ar1',
      title: 'Giriş',
      task: 'Girişi sına',
      mode: 'agent',
      rerunOf: null,
      state: 'completed',
      pausePending: false,
      stateReason: null,
      result: 'failed',
      agents: [{ id: 'ui-test-expert', name: 'UI uzmanı', version: '1.0.0' }],
      skills: [{ name: 'form-validation', version: '1.0.0', revision: 1 }],
      environment: {
        id: 'env1',
        name: 'Mağaza',
        baseUrl: 'http://shop.test',
        kind: 'test',
        allowWrites: true,
      },
      browser: DEFAULT_BROWSER_CONFIG,
      limits: { maxDurationMs: 1_800_000, maxSteps: 400, maxEvidenceBytes: 200_000_000 },
      counts: {
        total: 1,
        passed: 0,
        failed: 1,
        blocked: 0,
        skipped: 0,
        inconclusive: 0,
        error: 0,
        cancelled: 0,
        open: 0,
      },
      currentAgentId: null,
      currentCaseId: null,
      currentStep: null,
      summary: 'bitti',
      hasSensitiveEvidence: false,
      createdAt: at,
      startedAt: at,
      finishedAt: at,
      durationMs: 0,
    };
    const summary = {
      run,
      final: true,
      counts: run.counts,
      durationMs: 0,
      environmentName: 'Mağaza',
      cases: [
        {
          id: 'k1',
          index: 0,
          title: 'Hatalı giriş',
          kind: 'ui',
          technique: 'negative',
          agentId: 'ui-test-expert',
          state: 'finished',
          result: 'failed',
          reason: null,
          classification: 'product_defect',
          reproducibility: 'consistent',
          hasDefect: true,
          hasSideEffects: false,
          counts: { steps: 3, assertions: 1, passed: 0, failed: 1 },
          evidenceCount: 2,
          durationMs: 1200,
        },
      ],
      steps: { total: 3, failed: 0 },
      assertions: { total: 1, passed: 0, failed: 1, inconclusive: 0, error: 0, aiJudgements: 0 },
      evidence: {
        total: 2,
        totalBytes: 2048,
        missing: 0,
        sensitive: 0,
        byType: { screenshot: 1, http_exchange: 1 },
      },
      skills: run.skills,
      agents: [{ id: 'ui-test-expert', name: 'UI uzmanı', version: '1.0.0', cases: 1, steps: 3 }],
    };

    it('tam bir özeti kabul eder', () => {
      const parsed = RunSummary.parse(summary);
      expect(parsed.cases[0]).toMatchObject({ classification: 'product_defect', hasDefect: true });
      expect(parsed.evidence.byType).toEqual({ screenshot: 1, http_exchange: 1 });
      expect(parsed.skills[0]!.agentId).toBeNull();
    });

    it('süren koşu, doğrulanmamış test ve kanıtsız koşu geçerlidir', () => {
      const live = RunSummary.parse({
        ...summary,
        final: false,
        durationMs: null,
        cases: [
          {
            ...summary.cases[0],
            state: 'running',
            result: null,
            classification: null,
            reproducibility: null,
            hasDefect: false,
            durationMs: null,
          },
        ],
        evidence: { total: 0, totalBytes: 0, missing: 0, sensitive: 0, byType: {} },
      });
      expect(live.cases[0]!.result).toBeNull();
    });

    it('bilinmeyen kanıt türünü, sınıfı ve eksik alanı reddeder', () => {
      expect(
        RunSummary.safeParse({
          ...summary,
          evidence: { ...summary.evidence, byType: { video: 1 } },
        }).success,
      ).toBe(false);
      expect(
        RunSummary.safeParse({
          ...summary,
          cases: [{ ...summary.cases[0], classification: 'user_error' }],
        }).success,
      ).toBe(false);
      const { environmentName: _dropped, ...withoutEnvironment } = summary;
      expect(RunSummary.safeParse(withoutEnvironment).success).toBe(false);
    });
  });
});
