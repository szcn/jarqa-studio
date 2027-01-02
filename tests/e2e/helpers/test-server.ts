/**
 * E2E-only server entry. It starts the REAL server (same `runServer` as main.ts) but injects a
 * scripted model runtime, so interface tests are deterministic and never spend Claude usage.
 * It lives under tests/ and is never reachable from the shipped entry point. Acceptance of the
 * real Claude integration is a separate suite (tests/real) that uses main.ts.
 *
 * The script is steered by markers in the prompt:
 *   [[slow]]            long answer, ~25 ms per chunk (to stop / refresh mid-stream)
 *   [[hang]]            a first chunk, then silence until cancelled
 *   [[markdown]]        heading, list, table, code block, link, raw HTML
 *   [[fail:<code>]]     ends with that MessageError code (e.g. rate_limited, network)
 *   [[once-fail]]       fails the first time this prompt is seen, succeeds on retry
 *   [[context]]         answers with the user prompts this provider session has seen
 *   [[busy:<ms>]]       (K-421) the provider retries a throttled call by itself: `retrying`
 *                       2 / 10, <ms> of silence, `retrying` 3 / 10, <ms> again, then whatever
 *                       the rest of the prompt asks for (`[[slow]]`, …; else the usual answer)
 *   [[usage-limit:<ISO time>]]  (K-421) the usage limit is used up: a rejected `rate_limit`
 *                       that resets at that time, then a `rate_limited` error
 * Anything else is answered with `yanıt: <prompt>`.
 *
 * FAZ 3 — agents. The server starts with a temporary library (helpers/fixture-library.ts):
 * agents `qa-orchestrator` (default of new conversations), `skill-architect`, `ui-test-expert`;
 * skills `form-validation`, `api-contract`. The scripted provider can call tools, and a marker
 * makes it call the REAL Studio tool of the answering agent (a tool the agent does not have is
 * denied, exactly as in production):
 *   [[skill-draft]]          skill.draft `login-checks` with a small valid SKILL.md
 *   [[skill-draft-v2]]       skill.draft `login-checks` again, with one more rule (a follow-up)
 *   [[skill-draft-invalid]]  skill.draft `login-checks` without a description (invalid draft)
 *   [[skill-save]]           skill.save `login-checks` (saves the conversation's valid draft)
 *   [[agent-draft]]          agent.draft `login-expert` with a small valid AGENT.md
 *   [[agent-save]]           agent.save `login-expert`
 *   [[save-approval]]        (FAZ 7.2, K-179) user.ask with ONE question carrying
 *   [[save-approval:agent]]  `approvesSave` for the `login-checks` skill draft (`:agent`: the
 *                            `login-expert` agent draft); put the draft marker first in the same
 *                            prompt. The server sets the options (Kaydet / Kaydetme) and the
 *                            card data (`targetRevision`, `currentRevision`, `tools`, `skills`).
 *                            The answer turn (the card's answer, as a message or through
 *                            `POST /api/questions/:id/answer`) is read by the option, not by
 *                            the text: "Kaydet" → the agent calls skill.save / agent.save (the
 *                            REAL gate checks the stored `approval.decision`) and says what the
 *                            tool returned; "Kaydetme" → no save, "Kaydetmedim."
 *   [[plan]]                 plan.submit with a valid two-scenario plan
 *   [[plan-knowledge]]       (FAZ 7.4) plan.submit with the same plan, scenario S1 citing the
 *                            company knowledge label K1 (`knowledgeRefs`; the server resolves it
 *                            into `knowledgeSources` only if this conversation was given K1)
 *   [[plan-invalid]]         plan.submit with a scenario marked `passed` (rejected)
 *   [[ask]]                  user.ask with one choice question and one free-text question
 *   [[skill-read:<name>]]    skill.read of that skill
 *   [[agent-run:<agentId>]]  agent.run: delegates "Alt görev" to that agent
 *   [[handoff:<agentId>]]    conversation.handoff to that agent
 *   [[tool-denied]]          asks for `Bash`, which no agent has: the call is denied
 *   [[account-acquire:<envId>:<role>]]  (K-333) account.acquire on that environment
 *   [[app-acquire:<KEY>[:<device>]]]  (mobile Bitrise) app.acquire for that issue: installed on
 *                            the device, or only downloaded without one. Beside a run marker the
 *                            build comes first, in the same turn, so the run carries it
 *                            (`appBuilds`); without a build the run does not start. A message
 *                            that is only a number ("11409", "#11409") after it is the user's
 *                            choice of a build: the same call with that `buildNumber`
 *   [[jira-propose:<KEY>]]   (FAZ 7.1) jira.criteria.propose for that issue (read in this
 *                            conversation): one assumption and two open questions (environment,
 *                            account) that the user answers in the conversation or the Jira panel
 * Several markers in one prompt run in the order above; text is streamed between the calls.
 * A delegated run (agent.run) answers `alt yanıt: <task>` and calls no tools; its usage is
 * reported (prompt and answer lengths), so `[[agent-run:<agentId>]]` already produces
 * `usage.delegated` with its per-agent split `byAgent` (K-178) on the answer.
 *
 * FAZ 6 — report narrative (`POST /api/test-runs/:id/report/narrative`): a call whose output
 * schema asks for `summary` + `recommendations` is answered from the aliases the digest REALLY
 * carries (`"ref": "C1"` test, `A1` assertion, `E1` evidence; the first of each kind present):
 * statement 1 cites the first test (+ its first assertion), statement 2 the first evidence (or
 * the test again) plus the unknown alias `Z9` (dropped and counted), statement 3 cites nothing
 * (dropped), and one recommendation cites the first test. So every run with at least one test
 * reaches `ready` (droppedStatements 1); a run with no test has nothing to cite and ends
 * `failed`, honestly. `[[narrative-fail]]` in the run's task (the user message that started the
 * run, which the digest carries) makes the answer cite nothing valid: `failed`.
 *
 * Selection (`POST /api/orchestration/select`, any call whose profile has an output schema)
 * returns a structured result choosing `ui-test-expert` + `form-validation`, with one ready,
 * one browser step (ready with the execution engine, blocked without it) and one pending step.
 * In the task text:
 *   [[select-repair]]        the first answer names an unknown agent; the repair call is valid
 *   [[select-invalid]]       every answer names an unknown agent (the request fails with 502)
 *
 * FAZ 4 — real execution. The server runs the REAL execution engine (real browser, real HTTP);
 * only the model is scripted. A run marker makes the answering agent drive a fixed sequence of
 * the real execution tools against the fixture application "Pazar"
 * (tests/fixtures/target-app, started by the test at `<baseUrl>`, e.g. http://127.0.0.1:8890).
 * `<baseUrl>` is `http(s)://host[:port]` without a trailing slash. The answering agent must
 * carry the tools (`ui-test-expert` of the fixture library does; `qa-orchestrator` does not).
 * One run marker per prompt; it wins over the FAZ 3 markers, except `[[plan]]`: beside a run
 * marker it makes the agent submit its plan (plan.submit) first, then drive the run, as a real
 * agent that plans before it runs does.
 *   [[run-login:<baseUrl>]]  run.start → test "Geçerli giriş" (open /login, observe, fill
 *                             E-posta + Parola, click "Giriş yap", assert the address contains
 *                             /listings) → test "Hatalı parola" (log out, wrong password, assert
 *                             "E-posta ya da parola hatalı") → run.finish. Both tests pass.
 *   [[run-login-fail:<baseUrl>]]  run.start → test "Geçerli giriş" (as above; passes) → test
 *                             "İlan sayfası başlığı": on /listings, browser.assert that the
 *                             page heading (h1, really "İlanlar") EQUALS "Vitrin". The assertion
 *                             fails every time (expected ≠ actual, decided by the browser) and
 *                             its step carries the screenshot the engine took → run.finish.
 *                             One passed, one failed; no verification, no defect record.
 *                             Its screenshots come after the password was typed, so they are
 *                             `sensitive` and a defect draft offers NO evidence for sharing.
 *   [[run-login-fail-verified:<baseUrl>]]  the same, then test.verify of the failed test (it
 *                             is re-executed and classified `product_defect` / `consistent`)
 *                             and a second test.verify that writes the defect record.
 *   "<KEY> için bir düzeltme test ortamına çıktı. …"  (K-448) Studio's own retest message:
 *                             the test of `run-public-fail` again, under the name the message
 *                             gives (K-456), with the heading the page has now; it passes.
 *   [[run-public-fail:<baseUrl>]]  (FAZ 7) run.start → test "Herkese açık ilan başlığı":
 *                             WITHOUT logging in, open /listings (public), observe, and
 *                             browser.assert that the heading (really "İlanlar") EQUALS
 *                             "Vitrin" → run.finish. One failed test. Nothing is typed in the
 *                             whole run, so the screenshot of the failed check is NOT
 *                             `sensitive`: a defect draft of that test carries it as shareable
 *                             evidence (`evidence[].shareable`).
 *   [[run-two:<baseUrl>]]     (K-462) one answer, two runs: the one of `run-public-fail`, which
 *                             fails, then the one of `run-api-auth`, which passes.
 *   [[run-compensated:<baseUrl>]]  (FAZ 7.2, K-136) run.start → test "Telafi edilen adım":
 *                             open /listings (public), browser.act click on a locator that is
 *                             not on the page (the step ends `failed`, a technical error; the
 *                             script goes on, as an agent that retries does), click the real
 *                             "Ara" button, browser.assert that the heading is "İlanlar"
 *                             (passes, with evidence) → run.finish. The test is `passed` and
 *                             its reason says one step ended with a technical error.
 *   [[req:<AC-id>[,<AC-id>…]]]  (FAZ 7) beside a run marker: the run's tests are opened with
 *                             these `requirementIds` (criterion ids of the linked Jira issue),
 *                             so the criterion → test → assertion → evidence trace is real.
 *   [[run-planned:<baseUrl>]]  (FAZ 6) plan.submit with three requirements and two scenarios
 *                             (R1 ← S1 "Geçerli hesapla giriş", R2 ← S2 "Hatalı parolayla
 *                             giriş", R3 "İlan listesi sayfalanır" has NO scenario) → run.start
 *                             (the snapshot records the plan `at_start`) → test "Geçerli giriş"
 *                             opened with `scenarioId: 'S1'`, `requirementIds: ['R1']` (log in,
 *                             assert /listings; passes) → run.finish. The report's traceability:
 *                             R1 `verified`, R2 `planned_not_run` (S2 `not_run`), R3
 *                             `not_covered`; coverage 1 / 3.
 *   [[run-no-browser:<baseUrl>]] (K-396) run.start → three tests closed `blocked`, each saying
 *                             that the browser could not be started → run.finish.
 *   [[run-reader:<baseUrl>]]  (K-385/K-386) run.start → three tests on three platforms, closed
 *                             with the fields written for the report's reader: "İlan sayfası
 *                             başlığı" (the page; fails on purpose), "Telefonda boş sonuç" (the
 *                             page 390 px wide; `inconclusive` with a `productQuestion`), "İlan
 *                             listesi" (GET /api/listings; passes) → run.finish.
 *   [[run-api:<baseUrl>]]     run.start → http.openapi /api/openapi.json → test "İlan listesi"
 *                             (GET /api/listings: status, fields, openapi) → test "Sağlık ucu
 *                             404 döner" (GET /api/health expecting 404: fails on purpose) →
 *                             test.verify of that test → run.finish. One passed, one failed.
 *   [[run-api-auth:<baseUrl>]]  run.start → test "Kimlikli API girişi": POST /api/login with the
 *                             fixture account as JSON (the token is extracted), then GET /api/me
 *                             with `Authorization: Bearer <token>` and the plain header
 *                             `X-Deneme: duz-deger` → run.finish. The test passes. For the API
 *                             inspector: the password, the token, the Authorization header and
 *                             the session cookie must be masked in the stored evidence.
 *   [[run-env-ask:<baseUrl>]] run.start → test "Ek ortam" → open /listings → user.ask with ONE
 *                             environment question for ENV_ASK_URL that also asks for writes
 *                             (`wantsWrites`). Its TEXT names <baseUrl>, not the address asked
 *                             for: the card must show the stored address, not the model's words.
 *                             The run waits (`waiting_for_input`). Approved → the listing is
 *                             asserted and the run finishes; denied → the engine closes the run.
 *   [[run-ask:<baseUrl>]]     run.start → test "Gizli parolayla giriş" → open /login → user.ask
 *                             for the secret `PAROLA`; the turn ends there. When the question
 *                             is answered (`POST /api/questions/:id/answer`) the next turn
 *                             fills the password as `{{secret:PAROLA}}`, logs in as
 *                             ayse@example.test, asserts /listings and finishes the run. The
 *                             test passes only when the secret given is the real password.
 *                             Answered with "bende yok" (`declined`), the next turn closes that
 *                             test as blocked, asserts /listings without a login in a second
 *                             test and finishes the run: one passed, one blocked.
 *   [[run-slow:<baseUrl>]]    run.start → test "Yavaş gözlem" → open /listings → 40 ×
 *                             (browser.observe + 250 ms) → assert → run.finish: about 12 s, to
 *                             pause, instruct, stop or refresh mid-run. Ends by itself: a test
 *                             that must stop it before its end uses `[[run-hold]]`.
 *   [[run-hold:<baseUrl>]]    run.start → test "Açık gözlem" → open /listings → browser.observe
 *                             every 400 ms until the run is stopped (at most 90 s / 300 steps,
 *                             then assert → run.finish). For stop tests: the run cannot end first.
 *   [[run-mixed:<baseUrl>]]   (FAZ 5) run.start → test "Karma akış": open /listings → 6 ×
 *                             (browser.observe + 400 ms) → 6 × (http.request GET /api/listings
 *                             + 900 ms) → 6 × (browser.observe + 400 ms) → assert → run.finish.
 *                             Browser steps, then API steps, then browser steps again in ONE
 *                             run, slow enough to pin a panel and watch the focus move. Passes.
 *   [[run-long:<baseUrl>]]    (FAZ 5) run.start → test "Uzun akış": open /listings → 300 ×
 *                             browser.observe without a pause → assert → run.finish: a long
 *                             event stream for the memory / latency measurement. Passes.
 *   [[run-unknown-env]]       run.start for http://127.0.0.1:8899, which is not a registered
 *   [[run-unknown-env:<baseUrl>]]  environment: the refusal is shown, then user.ask asks for
 *                             the environment approval (`kind: 'environment'`). After the
 *                             approval the next turn tries run.start again and finishes.
 * A run marker FAILS LOUDLY: when a tool it needs is not offered (no execution engine, or the
 * agent does not carry the tool) the reply ends with an `unsupported` error naming the tool.
 * When a tool reports an error the sequence stops, the tool's own text is shown and the run is
 * finished. The reply ends with the text `run.finish` returned (the server's results).
 *
 * FAZ 8 — task graphs and skill composition (STUDIO_E2E_FAZ8=1: `qa-orchestrator` also lists
 * `graph.submit`, `skill-architect` also `skill.compose`; helpers/faz8-fixtures.ts). The REAL
 * scheduler (paket A) and composition service (paket C) run; only the model is scripted.
 *   [[graph-plan]]            graph.submit `PLAN_GRAPH` with `start: false` (four tasks; `api-plan`
 *                             names an unknown agent, so it and `report` are blocked)
 *   [[graph-hold]]            graph.submit `HOLD_GRAPH` with `start: false` (two independent tasks)
 *   [[graph-secret]]          graph.submit `SECRET_GRAPH` with `start: false` (two independent
 *                             tasks that each ask for the same secret, #381)
 *   [[skill-draft-v3]]        skill.draft `login-checks` with two changes far apart (two hunks)
 * A graph task's run (an ephemeral delegate whose prompt starts `# Görev grafiği görevi: <id>`):
 * `hold-*` runs until the graph is cancelled; `ui-plan` calls `task.needs_input` once
 * (`GRAPH_QUESTION`, two options) and, restarted with the answer, finishes with it; `secret-*`
 * asks once for the secret `GRAPH_SECRET_NAME` (`kind: 'secret'`) and, restarted (its prompt
 * names the secret, never the value), finishes; every other
 * task finishes at once. The composer's run (`POST /api/compositions`, prompt with
 * `Bileşim kimliği (compositionId): <id>`) answers ONE `skill.compose`: six rules from the
 * `form-validation` skill, the user and the agent, two conflicts (one touching the mandatory
 * rule R1) and one not-applicable rule (`COMPOSED_RULES`).
 * The reviewer's run (paket F; `qa-reviewer`, prompt `Bağımsız QA incelemesi. Test koşusu:
 * <id>.`) reads the run (`run.read`) and submits ONE report (`review.submit`): passed tests
 * disputed, the others confirmed, one false-positive finding on the first passed test.
 *
 * STUDIO_TEST_PLAIN=1 turns tool use off: no agent with tools can run and new conversations
 * are plain chats, as in FAZ 2.
 *
 * STUDIO_TEST_PROVIDER_STATE sets the discovered state of the local provider
 * (connected | not_installed | authentication_required | disconnected | rate_limited).
 *
 * STUDIO_TEST_API_PROVIDER=1 adds a scripted `anthropic-api` provider next to it, so the
 * Connections page shows the API key form. Its state follows the in-memory credential store
 * (no key: not_configured; key stored: connected); no key ever leaves this process.
 */
import '../../../apps/server/src/preflight.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { MessageErrorCode, ProviderState } from '../../../packages/contracts/src/index.ts';
import { runServer } from '../../../apps/server/src/run.ts';
import type { RunOverrides } from '../../../apps/server/src/run.ts';
import {
  callTool,
  CONNECTED,
  MemoryCredentialStore,
  ScriptedProvider,
  untilAborted,
} from '../../../apps/server/test/fake-provider.ts';
import type {
  ProviderDiscovery,
  RuntimeEvent,
  ToolResult,
  TurnInput,
} from '../../../apps/server/src/providers/types.ts';
import {
  COMPOSED_RULES,
  composedMarkdown,
  GRAPH_QUESTION,
  GRAPH_SECRET_NAME,
  GRAPH_SECRET_QUESTION,
  HOLD_GRAPH,
  PLAN_GRAPH,
  SECRET_GRAPH,
} from './faz8-fixtures.ts';
import {
  DRAFT_AGENT,
  DRAFT_AGENT_NAME,
  DRAFT_SKILL,
  DRAFT_SKILL_NAME,
  DRAFT_SKILL_V2,
  DRAFT_SKILL_V3,
  INVALID_DRAFT_SKILL,
  writeFixtureLibrary,
} from './fixture-library.ts';

// The test server never reads the repository's library: it brings its own. FAZ 7.4:
// STUDIO_E2E_KNOWLEDGE_AGENT=1 adds `knowledge-analyst`, the one fixture agent that lists
// `knowledge.recall` (so the Skill Mode knowledge step runs before its turns).
process.env.STUDIO_LIBRARY_DIR ??= writeFixtureLibrary({
  knowledgeAgent: process.env.STUDIO_E2E_KNOWLEDGE_AGENT === '1',
  faz8: process.env.STUDIO_E2E_FAZ8 === '1',
  accountAgent: process.env.STUDIO_E2E_ACCOUNT_AGENT === '1',
  mobileAgent: process.env.STUDIO_E2E_MOBILE_AGENT === '1',
  bridgeAgent: process.env.STUDIO_E2E_BRIDGE_AGENT === '1',
});

const MARKDOWN = [
  '# Test planı',
  '',
  'Kısa bir **özet** ve `satır içi kod`.',
  '',
  '- Birinci madde',
  '- İkinci madde',
  '  1. Alt adım',
  '',
  '| Adım | Beklenen |',
  '| --- | --- |',
  '| Giriş | Başarılı |',
  '| Çıkış | Oturum kapanır |',
  '',
  '```ts',
  "const sonuc: string = 'tamam';",
  'console.log(sonuc);',
  '```',
  '',
  '[Belge](https://example.com/belge) ve <script>alert(1)</script> ham HTML.',
].join('\n');

const DISCOVERY: Partial<Record<ProviderState, Partial<ProviderDiscovery>>> = {
  not_installed: {
    installed: false,
    authenticated: null,
    runtimeReachable: null,
    remedy: 'install',
    version: null,
    models: [],
    defaultModel: null,
    detail: 'Claude Code bu makinede bulunamadı (`claude` komutu PATH üzerinde yok).',
  },
  authentication_required: {
    authenticated: false,
    runtimeReachable: null,
    remedy: 'login',
    authMethod: 'none',
    models: [],
    defaultModel: null,
    detail: 'Claude Code kurulu ama giriş yapılmamış.',
  },
  disconnected: {
    runtimeReachable: false,
    remedy: 'retry',
    detail: 'Claude Code çalışma zamanına ulaşılamadı.',
  },
  rate_limited: { detail: 'Kullanım sınırına ulaşıldı.' },
};

const scenario = (id: string, title: string, state: 'designed' | 'pending' | 'blocked') => ({
  id,
  title,
  type: 'negative',
  priority: 'high',
  covers: ['R1'],
  preconditions: [],
  steps: ['Formu aç', 'Alanı boş bırakıp gönder'],
  expectedResult: 'Alanın altında hata iletisi görünür',
  state,
  stateReason: state === 'designed' ? null : 'Tarayıcı yürütme aracı bu çalıştırmada sunulmuyor',
});

const PLAN = {
  taskUnderstanding: 'Giriş formunun doğrulama davranışı sınanacak.',
  requirements: [{ id: 'R1', text: 'E-posta alanı zorunludur', testable: true, ambiguity: null }],
  scope: { inScope: ['Giriş formu'], outOfScope: ['Kayıt akışı'] },
  assumptions: ['Parola kuralı en az 8 karakter varsayıldı'],
  requiredInformation: ['Kilitlenme eşiği nedir?'],
  selectedAgents: ['ui-test-expert'],
  selectedSkills: ['form-validation'],
  scenarios: [
    scenario('S1', 'Boş e-posta ile gönderim', 'designed'),
    scenario('S2', 'Gerçek tarayıcıda doğrulama', 'blocked'),
  ],
  preconditions: ['Test ortamı erişilebilir'],
  dependencies: [],
  verificationStrategy:
    'Senaryolar elle gözden geçirilir; yürütme ayrı bir test koşusunda yapılır.',
  evidenceRequirements: ['Her senaryo için ekran görüntüsü'],
  risks: [{ text: 'Doğrulama kuralları belgelenmemiş', level: 'medium' }],
};

/** `browserAgentId`: who the browser step is given to (default: the chosen agent). */
function selection(agentId: string, browserAgentId: string = agentId) {
  return {
    taskType: 'ui_test',
    domain: 'web-ui',
    summary:
      "Giriş formunun doğrulaması için arayüz test uzmanı ve form doğrulama skill'i seçildi.",
    agents: [
      {
        id: agentId,
        reason: 'Görev bir web formunun testini istiyor.',
        responsibility: 'Senaryoları tasarlar.',
      },
    ],
    skills: [
      {
        name: 'form-validation',
        reason: 'Form kuralları bu skill ile sınanır.',
        agents: [agentId],
      },
    ],
    missingCapabilities: [
      { capability: 'browser_execution', impact: 'Senaryolar gerçek tarayıcıda yürütülemez.' },
    ],
    missingSkills: [{ name: 'login-flow', purpose: 'Oturum açma akışını uçtan uca sınar.' }],
    steps: [
      {
        title: 'Senaryoları tasarla',
        agentId,
        executability: 'ready',
        execution: 'none',
        note: null,
      },
      {
        title: 'Formu tarayıcıda dene',
        agentId: browserAgentId,
        executability: 'ready',
        execution: 'browser',
        note: null,
      },
      {
        title: 'Parola kuralını öğren',
        agentId: null,
        executability: 'pending',
        execution: 'none',
        note: 'Kullanıcıdan bekleniyor',
      },
    ],
    requiredInformation: ['Parola kuralı nedir?'],
  };
}

const selectionCalls = new Map<string, number>();

/** A run that must return a structured result: the task selection. */
async function* selectionAnswer(input: TurnInput): AsyncGenerator<RuntimeEvent> {
  const task = /<task>\n([\s\S]*?)\n<\/task>/.exec(input.prompt)?.[1] ?? input.prompt;
  const seen = (selectionCalls.get(task) ?? 0) + 1;
  selectionCalls.set(task, seen);
  const invalid =
    task.includes('[[select-invalid]]') || (task.includes('[[select-repair]]') && seen === 1);
  yield { type: 'session', sessionId: null, mode: 'new' };
  yield { type: 'model', model: input.model ?? 'alpha' };
  // `[[select-no-browser]]`: the browser step is claimed "ready" for an agent that has no
  // browser tool (skill-architect); the server must mark it blocked and say why.
  const browserAgent = task.includes('[[select-no-browser]]') ? 'skill-architect' : undefined;
  yield {
    type: 'structured',
    value: selection(invalid ? 'made-up-agent' : 'ui-test-expert', browserAgent),
  };
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

const TOOL_MARKERS: Array<{
  pattern: RegExp;
  tool: string;
  args: (match: RegExpExecArray) => Record<string, unknown>;
}> = [
  {
    pattern: /\[\[skill-draft\]\]/,
    tool: 'skill.draft',
    args: () => ({ name: DRAFT_SKILL_NAME, markdown: DRAFT_SKILL }),
  },
  {
    pattern: /\[\[skill-draft-v2\]\]/,
    tool: 'skill.draft',
    args: () => ({ name: DRAFT_SKILL_NAME, markdown: DRAFT_SKILL_V2 }),
  },
  {
    pattern: /\[\[skill-draft-v3\]\]/,
    tool: 'skill.draft',
    args: () => ({ name: DRAFT_SKILL_NAME, markdown: DRAFT_SKILL_V3 }),
  },
  {
    pattern: /\[\[skill-draft-invalid\]\]/,
    tool: 'skill.draft',
    args: () => ({ name: DRAFT_SKILL_NAME, markdown: INVALID_DRAFT_SKILL }),
  },
  { pattern: /\[\[skill-save\]\]/, tool: 'skill.save', args: () => ({ name: DRAFT_SKILL_NAME }) },
  {
    pattern: /\[\[agent-draft\]\]/,
    tool: 'agent.draft',
    args: () => ({ name: DRAFT_AGENT_NAME, markdown: DRAFT_AGENT }),
  },
  { pattern: /\[\[agent-save\]\]/, tool: 'agent.save', args: () => ({ name: DRAFT_AGENT_NAME }) },
  {
    // FAZ 7.2 (K-179): the approval card; its answer turn is `saveApprovalAnswer`.
    pattern: /\[\[save-approval(?::(agent))?\]\]/,
    tool: 'user.ask',
    args: (match) => ({
      questions: [
        {
          text: 'Taslağı kaydedeyim mi?',
          approvesSave:
            match[1] === 'agent'
              ? { kind: 'agent', name: DRAFT_AGENT_NAME }
              : { kind: 'skill', name: DRAFT_SKILL_NAME },
        },
      ],
    }),
  },
  { pattern: /\[\[plan\]\]/, tool: 'plan.submit', args: () => ({ plan: PLAN }) },
  {
    pattern: /\[\[plan-knowledge\]\]/,
    tool: 'plan.submit',
    args: () => ({
      plan: {
        ...PLAN,
        scenarios: [
          {
            ...scenario('S1', 'Favori sınırı aşılınca ekleme reddedilir', 'designed'),
            knowledgeRefs: ['K1'],
          },
          scenario('S2', 'Gerçek tarayıcıda doğrulama', 'blocked'),
        ],
      },
    }),
  },
  {
    pattern: /\[\[plan-invalid\]\]/,
    tool: 'plan.submit',
    args: () => ({
      plan: {
        ...PLAN,
        scenarios: [{ ...scenario('S1', 'Geçti denen senaryo', 'designed'), state: 'passed' }],
      },
    }),
  },
  {
    pattern: /\[\[ask\]\]/,
    tool: 'user.ask',
    args: () => ({
      questions: [
        { text: 'Hangi ortamda sınanacak?', options: ['Test', 'Hazırlık', 'Canlı'] },
        { text: 'Kapsam dışında kalması gereken bir alan var mı?' },
      ],
    }),
  },
  {
    pattern: /\[\[skill-read:([a-z0-9-]+)\]\]/,
    tool: 'skill.read',
    args: (match) => ({ name: match[1] }),
  },
  {
    pattern: /\[\[agent-run:([a-z0-9-]+)\]\]/,
    tool: 'agent.run',
    args: (match) => ({ agentId: match[1], task: 'Alt görev' }),
  },
  {
    pattern: /\[\[handoff:([a-z0-9-]+)\]\]/,
    tool: 'conversation.handoff',
    args: (match) => ({ agentId: match[1], reason: 'Bu iş o ajanın uzmanlığı.' }),
  },
  { pattern: /\[\[tool-denied\]\]/, tool: 'Bash', args: () => ({ command: 'ls' }) },
  // FAZ 8 (paket A): the orchestrator writes a task graph and leaves it planned.
  {
    pattern: /\[\[graph-plan\]\]/,
    tool: 'graph.submit',
    args: () => ({ graph: PLAN_GRAPH, start: false }),
  },
  {
    pattern: /\[\[graph-hold\]\]/,
    tool: 'graph.submit',
    args: () => ({ graph: HOLD_GRAPH, start: false }),
  },
  {
    pattern: /\[\[graph-secret\]\]/,
    tool: 'graph.submit',
    args: () => ({ graph: SECRET_GRAPH, start: false }),
  },
  {
    // FAZ 7.1 (E-02): the agent stores open questions for the user instead of asking them.
    pattern: /\[\[jira-propose:([A-Z][A-Z0-9_]*-\d+)\]\]/,
    tool: 'jira.criteria.propose',
    args: (match) => ({
      issueKey: match[1],
      criteria: [{ kind: 'assumption', text: 'Giriş sayfası herkese açıktır.' }],
      questions: [
        { kind: 'environment', text: 'Hangi ortamda sınanacak: test mi, hazırlık mı?' },
        { kind: 'account', text: 'Hangi kullanıcı hesabıyla giriş yapılacak?' },
      ],
    }),
  },
  {
    // K-333: account.acquire on that environment for that role (the agent must list the tool).
    pattern: /\[\[account-acquire:([A-Za-z0-9-]{1,128}):([a-z][a-z0-9_]{0,39})\]\]/,
    tool: 'account.acquire',
    args: (match) => ({ environmentId: match[1], role: match[2] }),
  },
];

/**
 * K-179: conversations whose agent asked a `[[save-approval]]` question, and what it saves.
 * The answer turn is matched by the option (the card sends it as is), never by free text.
 */
const pendingApprovals = new Map<string, { tool: 'skill.save' | 'agent.save'; name: string }>();

/** The turn that answers a `[[save-approval]]` question; null when this turn is not one. */
function saveApprovalAnswer(input: TurnInput): AsyncGenerator<RuntimeEvent> | null {
  const pending = pendingApprovals.get(input.conversationId);
  const choice = input.prompt.trim().toLocaleLowerCase('tr');
  if (!pending || (choice !== 'kaydet' && choice !== 'kaydetme')) return null;
  pendingApprovals.delete(input.conversationId);
  return (async function* () {
    yield { type: 'session', sessionId: null, mode: 'reconstructed' };
    yield { type: 'model', model: input.model ?? 'alpha' };
    if (choice === 'kaydetme') yield { type: 'text', text: 'Kaydetmedim.' };
    else {
      const result = yield* callTool(input, pending.tool, { name: pending.name });
      yield {
        type: 'text',
        text:
          result === null
            ? `\`${pending.tool}\` aracını kullanamıyorum.`
            : result.isError
              ? `\`${pending.tool}\` hata verdi: ${result.text}`
              : (result.text.split('\n')[0] ?? ''),
      };
    }
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  })();
}

const APP_MARKER = /\[\[app-acquire:([A-Z][A-Z0-9_]{1,28}-[1-9]\d{0,9})(?::([\w.-]{1,120}))?\]\]/;
/** The answer to "which build?": a number and nothing else. */
const BUILD_CHOICE = /^\s*#?(\d{1,9})\s*$/;

/**
 * The `app.acquire` input this turn's message asks for. A bare number is the user's choice for
 * the last message that was not one, so a number that was refused can be answered again.
 */
function appRequestOf(input: TurnInput): Record<string, unknown> | null {
  const chosen = BUILD_CHOICE.exec(input.prompt)?.[1];
  const asked =
    chosen === undefined
      ? input.prompt
      : input.history.findLast((item) => item.role === 'user' && !BUILD_CHOICE.test(item.text))
          ?.text;
  const [marker, issueKey, device] = APP_MARKER.exec(asked ?? '') ?? [];
  if (marker === undefined) return null;
  return {
    issueKey,
    ...(device === undefined ? {} : { device }),
    ...(chosen === undefined ? {} : { buildNumber: Number(chosen) }),
  };
}

/** Calls the real `app.acquire` and says how it went; true when there is a build to test. */
async function* acquireApp(
  input: TurnInput,
  request: Record<string, unknown>,
): AsyncGenerator<RuntimeEvent, boolean> {
  const result = yield* callTool(input, 'app.acquire', request);
  const done = result !== null && !result.isError;
  let text = '`app.acquire` hata verdi. ';
  if (result === null) text = '`app.acquire` aracını kullanamıyorum. ';
  else if (done) text = '`app.acquire` tamamlandı. ';
  else if (result.code === 'secim_gerekli') text = 'Hangi build’i kurayım? Numarasını yaz. ';
  yield { type: 'text', text };
  return done;
}

/** An agent answer that calls the real tools its markers name, with text in between. */
async function* agentAnswer(input: TurnInput): AsyncGenerator<RuntimeEvent> {
  const calls = TOOL_MARKERS.flatMap((marker) => {
    const match = marker.pattern.exec(input.prompt);
    return match ? [{ tool: marker.tool, args: marker.args(match) }] : [];
  });
  yield {
    type: 'session',
    sessionId: null,
    mode: input.history.length > 0 ? 'reconstructed' : 'new',
  };
  yield { type: 'model', model: input.model ?? 'alpha' };
  yield { type: 'text', text: 'Başlıyorum. ' };
  for (const call of calls) {
    if (input.signal.aborted) return;
    const result = yield* callTool(input, call.tool, call.args);
    const approves = (
      call.args.questions as Array<{ approvesSave?: { kind: string; name: string } }> | undefined
    )?.[0]?.approvesSave;
    if (call.tool === 'user.ask' && approves && result !== null && !result.isError)
      pendingApprovals.set(input.conversationId, {
        tool: approves.kind === 'agent' ? 'agent.save' : 'skill.save',
        name: approves.name,
      });
    yield {
      type: 'text',
      text:
        result === null
          ? `\`${call.tool}\` aracını kullanamıyorum. `
          : result.isError
            ? `\`${call.tool}\` hata verdi. `
            : `\`${call.tool}\` tamamlandı. `,
    };
  }
  const app = appRequestOf(input);
  if (app !== null) yield* acquireApp(input, app);
  yield { type: 'text', text: 'Bitti.' };
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

/* ------------------------------------------------------------ FAZ 4: run markers */

type Events<T> = AsyncGenerator<RuntimeEvent, T>;

/** A tool the marker needs is not in the agent's profile: the turn fails, visibly. */
class MissingTool extends Error {
  readonly tool: string;
  constructor(tool: string) {
    super(
      `Betikli koşu yürütülemedi: \`${tool}\` aracı bu çalıştırmada sunulmuyor (yürütme motoru bağlı değil ya da ajan bu aracı taşımıyor).`,
    );
    this.tool = tool;
  }
}

/** A tool answered with an error: the sequence stops and the tool's own text is shown. */
class StepFailed extends Error {
  readonly tool: string;
  constructor(tool: string, text: string) {
    super(text);
    this.tool = tool;
  }
}

/** Calls the real tool. Not offered → MissingTool. */
async function* call(
  input: TurnInput,
  tool: string,
  args: Record<string, unknown>,
): Events<ToolResult> {
  if (input.signal.aborted) throw new StepFailed(tool, 'Çalıştırma durduruldu.');
  const result = yield* callTool(input, tool, args);
  if (result === null) throw new MissingTool(tool);
  return result;
}

/** Calls the real tool and expects it to succeed. */
async function* must(
  input: TurnInput,
  tool: string,
  args: Record<string, unknown>,
): Events<ToolResult> {
  const result = yield* call(input, tool, args);
  if (result.isError) throw new StepFailed(tool, result.text);
  return result;
}

const EMAIL = 'ayse@example.test';
const PASSWORD = 'Pazar123!';
const byLabel = (label: string) => ({ locator: { label, exact: true } });
const byButton = (name: string) => ({ locator: { role: 'button', name, exact: true } });
const byTestId = (testId: string) => ({ locator: { testId } });

/**
 * `[[req:AC-0123456789]]` (FAZ 7; several ids separated by commas) beside a run marker: every
 * test of that run is opened with these `requirementIds`, the way an agent that was handed the
 * criteria of a Jira issue names the criterion a test checks. The ids are the issue's own
 * criterion ids, read from the server by the spec.
 */
const REQUIREMENT_MARKER = /\[\[req:((?:AC-[a-f0-9]{10})(?:,AC-[a-f0-9]{10})*)\]\]/;
function requirementIdsOf(input: TurnInput): { requirementIds?: string[] } {
  const ids = REQUIREMENT_MARKER.exec(input.prompt)?.[1];
  return ids === undefined ? {} : { requirementIds: ids.split(',') };
}

async function* beginCase(
  input: TurnInput,
  title: string,
  kind: 'ui' | 'api',
  technique: 'positive' | 'negative' | 'exploratory',
  expected: string,
): Events<string> {
  const result = yield* must(input, 'run.case', {
    action: 'begin',
    title,
    kind,
    technique,
    requirement: 'tests/fixtures/target-app/README.md',
    expected,
    ...requirementIdsOf(input),
  });
  const id = /Test açıldı: (\S+)/.exec(result.text)?.[1];
  if (id === undefined) throw new StepFailed('run.case', `Test kimliği okunamadı: ${result.text}`);
  return id;
}

async function* endCase(input: TurnInput): Events<ToolResult> {
  return yield* must(input, 'run.case', { action: 'end' });
}

async function* act(input: TurnInput, action: Record<string, unknown>): Events<ToolResult> {
  return yield* must(input, 'browser.act', { action });
}

/** Fills the login form and submits it. */
async function* submitLogin(input: TurnInput, password: string): Events<void> {
  yield* act(input, { action: 'fill', target: byLabel('E-posta'), value: EMAIL });
  yield* act(input, { action: 'fill', target: byLabel('Parola'), value: password });
  yield* act(input, { action: 'click', target: byButton('Giriş yap') });
}

async function* assertListings(input: TurnInput): Events<void> {
  yield* act(input, { action: 'wait', until: 'url', value: '/listings', timeoutMs: 10_000 });
  yield* must(input, 'browser.assert', {
    description: 'Girişten sonra ilan sayfası açılır',
    assertion: { type: 'url', expected: '/listings', match: 'contains' },
  });
}

async function* runLogin(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar giriş testleri', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };

  yield* beginCase(input, 'Geçerli giriş', 'ui', 'positive', 'Kullanıcı ilan sayfasına yönlenir.');
  yield* must(input, 'browser.open', { url: `${base}/login` });
  yield* must(input, 'browser.observe', {});
  yield* submitLogin(input, PASSWORD);
  yield* assertListings(input);
  yield* endCase(input);
  yield { type: 'text', text: 'Geçerli giriş sınandı. ' };

  yield* beginCase(
    input,
    'Hatalı parola',
    'ui',
    'negative',
    'Giriş reddedilir ve "E-posta ya da parola hatalı" iletisi görünür.',
  );
  yield* act(input, { action: 'click', target: byButton('Çıkış yap') });
  yield* act(input, { action: 'wait', until: 'url', value: '/login', timeoutMs: 10_000 });
  yield* must(input, 'browser.observe', {});
  yield* submitLogin(input, 'YanlisParola1');
  yield* act(input, {
    action: 'wait',
    until: 'visible',
    target: byTestId('form-error'),
    timeoutMs: 10_000,
  });
  yield* must(input, 'browser.assert', {
    description: 'Hatalı parolada ret iletisi görünür',
    assertion: {
      type: 'text',
      target: byTestId('form-error'),
      expected: 'E-posta ya da parola hatalı',
      match: 'contains',
    },
  });
  yield* must(input, 'browser.assert', {
    description: 'Kullanıcı giriş sayfasında kalır',
    assertion: { type: 'url', expected: '/login', match: 'contains' },
  });
  yield* endCase(input);
  yield { type: 'text', text: 'Hatalı parola sınandı. ' };
}

/** What the listing page's heading is asserted to be; it really is "İlanlar". */
const WRONG_HEADING = 'Vitrin';

/**
 * One passing UI test, then one whose deterministic browser assertion fails: the heading of
 * /listings is compared with a text it does not have. `verify` re-executes the failed test.
 */
async function* runLoginFail(input: TurnInput, base: string, verify: boolean): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar giriş ve başlık testleri', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };

  yield* beginCase(input, 'Geçerli giriş', 'ui', 'positive', 'Kullanıcı ilan sayfasına yönlenir.');
  yield* must(input, 'browser.open', { url: `${base}/login` });
  yield* must(input, 'browser.observe', {});
  yield* submitLogin(input, PASSWORD);
  yield* assertListings(input);
  yield* endCase(input);
  yield { type: 'text', text: 'Geçerli giriş sınandı. ' };

  const failing = yield* beginCase(
    input,
    'İlan sayfası başlığı',
    'ui',
    'positive',
    `İlan sayfasının başlığı "${WRONG_HEADING}" olur.`,
  );
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  yield* must(input, 'browser.observe', {});
  // Fails on purpose, every time: a failed assertion is a result, not a tool error.
  yield* must(input, 'browser.assert', {
    description: `Sayfa başlığı "${WRONG_HEADING}" olur`,
    assertion: {
      type: 'text',
      target: { locator: { role: 'heading', name: 'İlanlar', exact: true } },
      expected: WRONG_HEADING,
      match: 'equals',
    },
  });
  yield* endCase(input);
  yield { type: 'text', text: 'İlan sayfası başlığı sınandı. ' };
  if (!verify) return;
  const verified = yield* call(input, 'test.verify', { caseId: failing, attempts: 2 });
  if (verified.isError) {
    yield { type: 'text', text: `Başarısızlık doğrulanamadı: ${verified.text}\n\n` };
    return;
  }
  yield { type: 'text', text: 'Başarısız test yeniden yürütülerek doğrulandı. ' };
  // The second call writes the defect record; the server refuses it unless the class it
  // derived is `product_defect`, and that refusal is shown, not hidden.
  const defect = yield* call(input, 'test.verify', {
    caseId: failing,
    defect: {
      title: 'İlan sayfasının başlığı beklenenden farklı',
      description: `İlan sayfasının başlığı "${WRONG_HEADING}" olmalıydı; sayfa "İlanlar" gösteriyor.`,
      preconditions: ['Kullanıcı giriş yapmış'],
      steps: ['/listings sayfasını aç', 'Sayfa başlığını oku'],
      expected: `Başlık "${WRONG_HEADING}"`,
      actual: 'Başlık "İlanlar"',
    },
  });
  yield {
    type: 'text',
    text: defect.isError ? `Hata kaydı yazılamadı: ${defect.text}\n\n` : 'Hata kaydı yazıldı. ',
  };
}

/**
 * `[[run-public-fail]]`: one UI test on the public listing page whose deterministic assertion
 * fails. No login and no typed value in the run, so its evidence is shareable.
 */
async function* runPublicFail(
  input: TurnInput,
  base: string,
  heading = WRONG_HEADING,
): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar herkese açık sayfa testi', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(
    input,
    'Herkese açık ilan başlığı',
    'ui',
    'positive',
    `Giriş yapmadan açılan ilan sayfasının başlığı "${heading}" olur.`,
  );
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  yield* must(input, 'browser.observe', {});
  // With the wrong heading it fails every time: a failed assertion is a result, not a tool error.
  yield* must(input, 'browser.assert', {
    description: `Sayfa başlığı "${heading}" olur`,
    assertion: {
      type: 'text',
      target: { locator: { role: 'heading', name: 'İlanlar', exact: true } },
      expected: heading,
      match: 'equals',
    },
  });
  yield* endCase(input);
  yield { type: 'text', text: 'Herkese açık ilan başlığı sınandı. ' };
}

/**
 * `[[run-compensated]]` (K-136): a technical step failure that a later passed deterministic
 * check makes up for. The click on a locator the page does not have is called with `call`, not
 * `must`: its error is the point, and the script goes on the way an agent that retries does.
 */
async function* runCompensated(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar telafi edilen adım testi', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(
    input,
    'Telafi edilen adım',
    'ui',
    'positive',
    'İlan sayfası açılır ve başlığı "İlanlar" olur.',
  );
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  const missed = yield* call(input, 'browser.act', {
    // No shorter wait can be asked for: the engine looks for the element for its own ~5 s.
    action: { action: 'click', target: byTestId('boyle-bir-dugme-yok') },
  });
  // A click that worked would make the run a clean pass and the marker a lie: fail loudly.
  if (!missed.isError)
    throw new StepFailed('browser.act', 'Var olmayan bulucuya tıklama hata vermedi.');
  yield { type: 'text', text: 'İlk tıklama teknik hatayla bitti; doğru bulucuyla sürdürüyorum. ' };
  yield* act(input, { action: 'click', target: byButton('Ara') });
  yield* must(input, 'browser.assert', {
    description: 'Sayfa başlığı "İlanlar" olur',
    assertion: {
      type: 'text',
      target: { locator: { role: 'heading', name: 'İlanlar', exact: true } },
      expected: 'İlanlar',
      match: 'equals',
    },
  });
  yield* endCase(input);
  yield { type: 'text', text: 'Telafi edilen adım sınandı. ' };
}

/**
 * `[[run-reader]]`: what an agent writes for the report's reader (`summary`, `actual`, `steps`,
 * `testType`, `productQuestion`). The platforms are not in it: Studio knows them.
 */
async function* runReader(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar ilan sayfası testleri', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(
    input,
    'İlan sayfası başlığı',
    'ui',
    'positive',
    `Sayfanın başlığı "${WRONG_HEADING}" olur.`,
  );
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  // Fails on purpose, every time: a failed assertion is a result, not a tool error.
  yield* must(input, 'browser.assert', {
    description: `Sayfa başlığı "${WRONG_HEADING}" olur`,
    assertion: {
      type: 'text',
      target: { locator: { role: 'heading', name: 'İlanlar', exact: true } },
      expected: WRONG_HEADING,
      match: 'equals',
    },
  });
  yield* must(input, 'run.case', {
    action: 'end',
    testType: 'tasarım',
    summary: 'Sayfanın başlığı beklenenden farklı.',
    actual: 'Başlıkta `İlanlar` yazıyor.',
    steps: ['İlan sayfasını giriş yapmadan aç.', 'Sayfanın başlığını oku.'],
  });

  yield* beginCase(input, 'Telefonda boş sonuç', 'ui', 'exploratory', 'Beklenti yazılı değil.');
  yield* act(input, { action: 'viewport', viewport: { width: 390, height: 844 } });
  yield* must(input, 'browser.observe', {});
  yield* must(input, 'run.case', {
    action: 'end',
    outcome: 'inconclusive',
    reason: 'Boş sonuçta ne görüneceği yazılı değil.',
    testType: 'fonksiyonel',
    productQuestion: 'Sonuç yokken öneri gösterilsin mi?',
  });

  yield* beginCase(input, 'İlan listesi', 'api', 'positive', '200 döner; toplam 35 ilan vardır.');
  yield* must(input, 'http.request', {
    description: 'İlanların ilk sayfası',
    request: { method: 'GET', url: `${base}/api/listings` },
    assertions: [
      { type: 'status', expected: 200 },
      { type: 'field_equals', path: 'total', expected: 35 },
    ],
  });
  yield* must(input, 'run.case', { action: 'end', testType: 'fonksiyonel' });
  yield { type: 'text', text: 'Üç test sınandı. ' };
}

/**
 * `[[run-no-browser]]` (K-396): what a run looks like when the test browser cannot be started.
 * The agent opens no page: every test is closed `blocked` with the same cause in its own words,
 * and the expected result is still the task's.
 */
const NO_BROWSER = 'Tarayıcı başlatılamadı (Chromium: "No usable sandbox"); sayfa açılamadı.';
async function* runNoBrowser(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar ilan akışı', baseUrl: base });
  const tests: readonly (readonly [string, string])[] = [
    ['T1 İlan listesi açılır', 'İlan listesi 20 ilanla açılır.'],
    ['T2 İlan ayrıntısı açılır', 'İlana basınca ayrıntı sayfası açılır, fiyat görünür.'],
    ['T3 Giriş yapılır', 'Doğru bilgilerle girişten sonra kullanıcının adı görünür.'],
  ];
  for (const [title, expected] of tests) {
    yield* beginCase(input, title, 'ui', 'positive', expected);
    yield* must(input, 'run.case', {
      action: 'end',
      outcome: 'blocked',
      reason: NO_BROWSER,
      actual: NO_BROWSER,
      summary: 'Tarayıcı açılmadığı için koşulamadı.',
      testType: 'fonksiyonel',
    });
  }
  yield {
    type: 'text',
    text: 'Test tarayıcısı açılmadı; bu bir ortam sorunu, 3 senaryo koşulmadı. ',
  };
}

const planScenario = (
  id: string,
  title: string,
  type: 'positive' | 'negative',
  covers: string[],
  steps: string[],
  expectedResult: string,
) => ({
  id,
  title,
  type,
  priority: 'high',
  covers,
  preconditions: [],
  steps,
  expectedResult,
  state: 'designed',
  stateReason: null,
});

/** `[[run-planned]]`: one requirement verified, one planned but not run, one not covered. */
const PLANNED_PLAN = {
  taskUnderstanding: 'Pazar uygulamasında giriş ve ilan listesi gereksinimleri sınanacak.',
  requirements: [
    {
      id: 'R1',
      text: 'Geçerli hesapla giriş yapan kullanıcı ilan sayfasına yönlenir.',
      testable: true,
      ambiguity: null,
    },
    {
      id: 'R2',
      text: 'Hatalı parolada giriş reddedilir ve uyarı görünür.',
      testable: true,
      ambiguity: null,
    },
    {
      id: 'R3',
      text: 'İlan listesi sayfalara bölünür (sayfa başına 10 ilan).',
      testable: true,
      ambiguity: null,
    },
  ],
  scope: { inScope: ['Giriş formu', 'İlan listesi'], outOfScope: ['Kayıt akışı'] },
  assumptions: [],
  requiredInformation: [],
  selectedAgents: ['ui-test-expert'],
  selectedSkills: ['form-validation'],
  scenarios: [
    planScenario(
      'S1',
      'Geçerli hesapla giriş',
      'positive',
      ['R1'],
      ['/login sayfasını aç', 'Geçerli e-posta ve parolayı gir', 'Giriş yap'],
      'İlan sayfası açılır',
    ),
    planScenario(
      'S2',
      'Hatalı parolayla giriş',
      'negative',
      ['R2'],
      ['/login sayfasını aç', 'Yanlış parola gir', 'Giriş yap'],
      '"E-posta ya da parola hatalı" iletisi görünür',
    ),
  ],
  preconditions: ['Test ortamı erişilebilir'],
  dependencies: [],
  verificationStrategy: 'Gerçek tarayıcıda deterministik doğrulama ve ekran görüntüsü kanıtı.',
  evidenceRequirements: ['Her doğrulamada ekran görüntüsü'],
  risks: [],
};

async function* runPlanned(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'plan.submit', { plan: PLANNED_PLAN });
  yield { type: 'text', text: 'Plan gönderildi. ' };
  yield* must(input, 'run.start', { title: 'Pazar planlı giriş testi', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  const opened = yield* must(input, 'run.case', {
    action: 'begin',
    title: 'Geçerli giriş',
    kind: 'ui',
    technique: 'positive',
    requirement: 'R1: Geçerli hesapla giriş yapan kullanıcı ilan sayfasına yönlenir.',
    expected: 'Kullanıcı ilan sayfasına yönlenir.',
    scenarioId: 'S1',
    requirementIds: ['R1'],
  });
  if (!/Test açıldı: \S+/.test(opened.text))
    throw new StepFailed('run.case', `Test kimliği okunamadı: ${opened.text}`);
  yield* must(input, 'browser.open', { url: `${base}/login` });
  yield* must(input, 'browser.observe', {});
  yield* submitLogin(input, PASSWORD);
  yield* assertListings(input);
  yield* endCase(input);
  yield { type: 'text', text: 'S1 sınandı; S2 bu koşuda yürütülmedi. ' };
}

/** `POST …/report/narrative`: statements that cite the digest's aliases (see the header). */
const isNarrativeSchema = (schema: unknown): boolean => {
  const properties = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return properties !== undefined && 'summary' in properties && 'recommendations' in properties;
};

async function* narrativeAnswer(input: TurnInput): AsyncGenerator<RuntimeEvent> {
  yield { type: 'session', sessionId: null, mode: 'new' };
  yield { type: 'model', model: input.model ?? 'alpha' };
  const failing = input.prompt.includes('[[narrative-fail]]');
  // The aliases the digest carries: only those can be cited.
  const first = (letter: string): string | null =>
    new RegExp(`"ref":\\s*"(${letter}\\d+)"`).exec(input.prompt)?.[1] ?? null;
  const testRef = first('C');
  const checkRef = first('A');
  const evidenceRef = first('E');
  const refs = (...items: (string | null)[]): string[] =>
    items.filter((item): item is string => item !== null);
  yield {
    type: 'structured',
    value:
      failing || testRef === null
        ? { summary: [{ text: 'Dayanaksız bir cümle.', refs: ['Z1'] }], recommendations: [] }
        : {
            summary: [
              {
                text: 'İlk test kayıtlı doğrulamasıyla sonuçlandı.',
                refs: refs(testRef, checkRef),
              },
              {
                text: 'Testin kanıtı kayıtta duruyor.',
                refs: refs(evidenceRef ?? testRef, 'Z9'),
              },
              { text: 'Başvurusuz bir cümle (atılmalı).', refs: [] },
            ],
            recommendations: [
              { text: 'Sonucu kanıtıyla birlikte gözden geçirin.', refs: [testRef] },
            ],
          },
  };
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

async function* runApi(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar API testleri', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* must(input, 'http.openapi', { url: `${base}/api/openapi.json` });

  yield* beginCase(
    input,
    'İlan listesi',
    'api',
    'positive',
    '200 döner; ilk sayfada 10 ilan, toplam 35 ilan vardır; gövde sözleşmeye uyar.',
  );
  yield* must(input, 'http.request', {
    description: 'İlanların ilk sayfası',
    request: { method: 'GET', url: `${base}/api/listings` },
    assertions: [
      { type: 'status', expected: 200 },
      { type: 'field_type', path: 'items', expected: 'array' },
      { type: 'array_length', path: 'items', expected: 10 },
      { type: 'field_equals', path: 'total', expected: 35 },
      { type: 'openapi' },
    ],
  });
  yield* endCase(input);
  yield { type: 'text', text: 'İlan listesi sınandı. ' };

  // Wrong on purpose: the health endpoint answers 200, so this test fails, every time.
  const failing = yield* beginCase(
    input,
    'Sağlık ucu 404 döner',
    'api',
    'negative',
    'GET /api/health 404 döner.',
  );
  yield* must(input, 'http.request', {
    description: 'Sağlık ucu',
    request: { method: 'GET', url: `${base}/api/health` },
    assertions: [{ type: 'status', expected: 404 }],
  });
  yield* endCase(input);
  // The verification reports its class in the result text; a refusal is shown, not hidden.
  const verified = yield* call(input, 'test.verify', { caseId: failing, attempts: 2 });
  yield {
    type: 'text',
    text: verified.isError
      ? `Başarısızlık doğrulanamadı: ${verified.text}\n\n`
      : 'Başarısız test yeniden yürütülerek doğrulandı. ',
  };
}

async function* runApiAuth(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar kimlikli API testleri', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(
    input,
    'Kimlikli API girişi',
    'api',
    'positive',
    'Giriş 200 döner; belirteçle /api/me oturum sahibini verir.',
  );
  yield* must(input, 'http.request', {
    description: 'API ile giriş',
    request: {
      method: 'POST',
      url: `${base}/api/login`,
      json: { email: EMAIL, password: PASSWORD },
      extract: [{ name: 'belirtec', path: 'token' }],
    },
    assertions: [{ type: 'status', expected: 200 }],
  });
  yield* must(input, 'http.request', {
    description: 'Oturum sahibi',
    request: {
      method: 'GET',
      url: `${base}/api/me`,
      headers: { Authorization: 'Bearer {{var:belirtec}}', 'X-Deneme': 'duz-deger' },
    },
    assertions: [
      { type: 'status', expected: 200 },
      { type: 'field_equals', path: 'email', expected: EMAIL },
    ],
  });
  yield* endCase(input);
  yield { type: 'text', text: 'Kimlikli API girişi sınandı. ' };
}

const SECRET_NAME = 'PAROLA';

async function* runAsk(input: TurnInput, base: string): Events<'waiting'> {
  yield* must(input, 'run.start', { title: 'Pazar gizli girdiyle giriş', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(
    input,
    'Gizli parolayla giriş',
    'ui',
    'positive',
    'Kullanıcı ilan sayfasına yönlenir.',
  );
  yield* must(input, 'browser.open', { url: `${base}/login` });
  yield* must(input, 'user.ask', {
    questions: [
      {
        text: `${EMAIL} hesabının parolası gerekiyor.`,
        kind: 'secret',
        secretName: SECRET_NAME,
      },
    ],
  });
  yield { type: 'text', text: 'Parolayı gizli girdi olarak bekliyorum.' };
  return 'waiting';
}

/** The turn after the secret was given: the value is only ever referred to by name. */
async function* runAskAnswered(input: TurnInput): Events<void> {
  yield* must(input, 'browser.observe', {});
  yield* submitLogin(input, `{{secret:${SECRET_NAME}}}`);
  yield* assertListings(input);
  yield* endCase(input);
  yield { type: 'text', text: 'Gizli parolayla giriş sınandı. ' };
}

/**
 * How the line starts that tells the agent about a secret the user does not have (`declined`;
 * `runtime.ts`), the counterpart of `Gizli girdi verildi: <AD>`.
 */
const SECRET_NOT_GIVEN = `Gizli girdi verilmedi: ${SECRET_NAME}`;

/** The turn after "bende yok": what needs the login is blocked, the rest of the run goes on. */
async function* runAskDeclined(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.case', {
    action: 'end',
    outcome: 'blocked',
    reason: `${SECRET_NAME} verilmedi; giriş yapılamadı.`,
  });
  yield { type: 'text', text: 'Parola verilmedi, giriş testi engelli. ' };
  yield* beginCase(
    input,
    'Girişsiz ilan listesi',
    'ui',
    'positive',
    'İlan listesi giriş yapmadan görünür.',
  );
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  yield* must(input, 'browser.assert', {
    description: 'İlan listesi görünür',
    assertion: { type: 'visible', target: byTestId('results') },
  });
  yield* endCase(input);
  yield { type: 'text', text: 'Giriş gerektirmeyen test sürdü. ' };
}

const SLOW_OBSERVATIONS = 40;
const SLOW_PAUSE_MS = 250;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

async function* runSlow(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar yavaş gözlem', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(input, 'Yavaş gözlem', 'ui', 'exploratory', 'İlan listesi görünür kalır.');
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  for (let i = 1; i <= SLOW_OBSERVATIONS; i += 1) {
    yield* must(input, 'browser.observe', { include: ['forms'], maxChars: 2000 });
    yield { type: 'text', text: `Gözlem ${i}/${SLOW_OBSERVATIONS}. ` };
    await pause(SLOW_PAUSE_MS, input.signal);
  }
  yield* must(input, 'browser.assert', {
    description: 'İlan listesi görünür',
    assertion: { type: 'visible', target: byTestId('results') },
  });
  yield* endCase(input);
}

/**
 * A run that stays open until it is stopped: a stop test must never race the run's own end
 * (`[[run-slow]]` ends after ~12 s; a stop click that is lost or late then sees `completed`).
 * A step every 400 ms, so the panel stays live; the upper bound (90 s, or 300 observations so
 * the engine's 400-step cap is never reached) only keeps a forgotten run from running forever and
 * is beyond any stop test's own timeout.
 */
const HOLD_PAUSE_MS = 400;
const HOLD_LIMIT_MS = 90_000;
const HOLD_MAX_OBSERVATIONS = 300;
async function* runHold(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar açık gözlem', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(input, 'Açık gözlem', 'ui', 'exploratory', 'İlan listesi görünür kalır.');
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  const until = Date.now() + HOLD_LIMIT_MS;
  for (let i = 1; i <= HOLD_MAX_OBSERVATIONS && Date.now() < until; i += 1) {
    // Stopped: `call` refuses the next step and the turn ends without a further step.
    yield* must(input, 'browser.observe', { include: ['forms'], maxChars: 2000 });
    if (i === 1 || i % 20 === 0) yield { type: 'text', text: `Gözlem ${i}. ` };
    await pause(HOLD_PAUSE_MS, input.signal);
  }
  yield* must(input, 'browser.assert', {
    description: 'İlan listesi görünür',
    assertion: { type: 'visible', target: byTestId('results') },
  });
  yield* endCase(input);
}

/* FAZ 5: browser steps, API steps and browser steps again, in one run. */
const MIXED_OBSERVATIONS = 6;
const MIXED_REQUESTS = 6;
async function* runMixed(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar karma akış', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(input, 'Karma akış', 'ui', 'exploratory', 'Liste ve API aynı ilanları verir.');
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  const observe = async function* (): Events<void> {
    for (let i = 1; i <= MIXED_OBSERVATIONS; i += 1) {
      yield* must(input, 'browser.observe', { include: ['forms'], maxChars: 2000 });
      await pause(400, input.signal);
    }
  };
  yield* observe();
  yield { type: 'text', text: 'Arayüz gözlendi. ' };
  for (let i = 1; i <= MIXED_REQUESTS; i += 1) {
    yield* must(input, 'http.request', {
      description: `İlanların ilk sayfası (${i}/${MIXED_REQUESTS})`,
      request: { method: 'GET', url: `${base}/api/listings` },
      assertions: [{ type: 'status', expected: 200 }],
    });
    await pause(900, input.signal);
  }
  yield { type: 'text', text: 'API sınandı. ' };
  yield* observe();
  yield* must(input, 'browser.assert', {
    description: 'İlan listesi görünür',
    assertion: { type: 'visible', target: byTestId('results') },
  });
  yield* endCase(input);
}

/* FAZ 5: a long event stream (for the memory and interaction latency measurement). */
const LONG_OBSERVATIONS = 300;
async function* runLong(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Pazar uzun akış', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(input, 'Uzun akış', 'ui', 'exploratory', 'İlan listesi görünür kalır.');
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  for (let i = 1; i <= LONG_OBSERVATIONS; i += 1) {
    yield* must(input, 'browser.observe', { include: ['forms'], maxChars: 2000 });
  }
  yield* must(input, 'browser.assert', {
    description: 'İlan listesi görünür',
    assertion: { type: 'visible', target: byTestId('results') },
  });
  yield* endCase(input);
}

/** The fixture application's own address (`TARGET_URL` of helpers/faz4.ts). */
const UNKNOWN_ENV = `http://127.0.0.1:${process.env.STUDIO_E2E_TARGET_PORT ?? 8899}`;
const FIX_DEPLOYED = 'için bir düzeltme test ortamına çıktı.';

async function* runUnknownEnv(input: TurnInput, base: string): Events<'waiting' | 'started'> {
  const started = yield* call(input, 'run.start', { title: 'Kayıtsız ortam', baseUrl: base });
  if (!started.isError) {
    yield { type: 'text', text: 'Ortam zaten onaylı; koşu açıldı. ' };
    return 'started';
  }
  yield { type: 'text', text: `Koşu açılamadı:\n\n${started.text}\n\n` };
  yield* must(input, 'user.ask', {
    questions: [
      {
        text: `${base} adresindeki ortamda test yürütmeme izin veriyor musunuz?`,
        kind: 'environment',
        baseUrl: base,
      },
    ],
  });
  yield { type: 'text', text: 'Ortam onayını bekliyorum.' };
  return 'waiting';
}

async function* runUnknownEnvAnswered(input: TurnInput, base: string): Events<void> {
  yield* must(input, 'run.start', { title: 'Onaylanan ortam', baseUrl: base });
  yield { type: 'text', text: 'Ortam onaylandı; koşu açıldı. ' };
}

/** The address `run-env-ask` asks for: the spare fixture port, where nothing listens. */
const ENV_ASK_URL = `http://127.0.0.1:${process.env.STUDIO_E2E_SPARE_PORT ?? 8898}`;

async function* runEnvAsk(input: TurnInput, base: string): Events<'waiting'> {
  yield* must(input, 'run.start', { title: 'Pazar ek ortam onayı', baseUrl: base });
  yield { type: 'text', text: 'Koşu açıldı. ' };
  yield* beginCase(input, 'Ek ortam', 'ui', 'exploratory', 'İlan listesi görünür kalır.');
  yield* must(input, 'browser.open', { url: `${base}/listings` });
  yield* must(input, 'user.ask', {
    questions: [
      {
        text: `${base} ile aynı uygulamanın ödeme servisi; izin veriyor musunuz?`,
        kind: 'environment',
        baseUrl: ENV_ASK_URL,
        wantsWrites: true,
      },
    ],
  });
  yield { type: 'text', text: 'Ek ortam için onay bekliyorum.' };
  return 'waiting';
}

async function* runEnvAskAnswered(input: TurnInput): Events<void> {
  yield* must(input, 'browser.assert', {
    description: 'İlan listesi görünür',
    assertion: { type: 'visible', target: byTestId('results') },
  });
  yield* endCase(input);
  yield { type: 'text', text: 'Ek ortam onaylandı; test sürdü. ' };
}

const RUN_MARKER =
  /\[\[run-(login-fail-verified|login-fail|login|public-fail|two|compensated|api-auth|api|ask|slow|hold|unknown-env|env-ask|mixed|long|planned|reader|no-browser)(?::(https?:\/\/[^\]\s]+))?\]\]/;

interface RunMarker {
  name:
    | 'login'
    | 'login-fail'
    | 'login-fail-verified'
    | 'public-fail'
    | 'public-fixed'
    | 'two'
    | 'compensated'
    | 'api'
    | 'api-auth'
    | 'ask'
    | 'slow'
    | 'hold'
    | 'unknown-env'
    | 'env-ask'
    | 'mixed'
    | 'long'
    | 'planned'
    | 'reader'
    | 'no-browser';
  base: string;
  /** The marker is in an earlier user message and this prompt answers its question. */
  answered: boolean;
  /** The answer says that the user does not have the secret (`ask` only). */
  declined?: boolean;
}

function parseRunMarker(text: string): { name: RunMarker['name']; base: string | null } | null {
  const match = RUN_MARKER.exec(text);
  if (!match) return null;
  return {
    name: match[1] as RunMarker['name'],
    base: match[2] !== undefined ? match[2].replace(/\/+$/, '') : null,
  };
}

/**
 * The run marker this turn serves: one in the prompt, or — when the prompt is the answer to a
 * secret / environment question — the one in the latest earlier user message that has any.
 */
function runMarkerOf(input: TurnInput): RunMarker | 'malformed' | null {
  const here = parseRunMarker(input.prompt);
  if (here !== null) {
    const base = here.base ?? (here.name === 'unknown-env' ? UNKNOWN_ENV : null);
    return base === null ? 'malformed' : { name: here.name, base, answered: false };
  }
  if (/\[\[run-[a-z-]*/.test(input.prompt)) return 'malformed';
  // K-448: Studio's own message after a fix was deployed: the fixed application passes.
  if (input.prompt.includes(FIX_DEPLOYED))
    return { name: 'public-fixed', base: UNKNOWN_ENV, answered: false };
  const secretGiven = input.prompt.includes(`Gizli girdi verildi: ${SECRET_NAME}`);
  const secretDeclined = input.prompt.includes(SECRET_NOT_GIVEN);
  const approved = input.prompt.includes('Ortam onaylandı: ');
  if (!secretGiven && !secretDeclined && !approved) return null;
  const earlier = input.history
    .filter((item) => item.role === 'user')
    .map((item) => parseRunMarker(item.text))
    .filter((marker) => marker !== null)
    .at(-1);
  if (earlier === undefined) return null;
  if (earlier.name === 'ask' && (secretGiven || secretDeclined) && earlier.base !== null)
    return { name: 'ask', base: earlier.base, answered: true, declined: secretDeclined };
  if (earlier.name === 'env-ask' && approved && earlier.base !== null)
    return { name: 'env-ask', base: earlier.base, answered: true };
  if (earlier.name === 'unknown-env' && approved)
    return { name: 'unknown-env', base: earlier.base ?? UNKNOWN_ENV, answered: true };
  return null;
}

/** What `run.finish` reported, without the closing instruction that is meant for a model. */
const reported = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.startsWith('Yanıtında '))
    .join('\n')
    .trimEnd();

/** Closes the run and ends the reply with what the server derived. */
async function* finishRun(input: TurnInput, summary: string): Events<void> {
  const finished = yield* call(input, 'run.finish', { summary });
  yield { type: 'text', text: `\n\n${reported(finished.text)}` };
}

const BROWSER_TOOLS = ['browser.open', 'browser.observe', 'browser.act', 'browser.assert'];
/** Every tool a marker calls: checked before the first call, so nothing is left half-done. */
const NEEDS: Record<RunMarker['name'], string[]> = {
  login: ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  'login-fail': ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  'login-fail-verified': ['run.start', 'run.case', 'run.finish', 'test.verify', ...BROWSER_TOOLS],
  'public-fail': ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  'public-fixed': ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  two: ['run.start', 'run.case', 'run.finish', 'http.request', ...BROWSER_TOOLS],
  compensated: ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  api: ['run.start', 'run.case', 'run.finish', 'http.openapi', 'http.request', 'test.verify'],
  'api-auth': ['run.start', 'run.case', 'run.finish', 'http.request'],
  ask: ['run.start', 'run.case', 'run.finish', 'user.ask', ...BROWSER_TOOLS],
  slow: ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  hold: ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  'unknown-env': ['run.start', 'run.finish', 'user.ask'],
  'env-ask': ['run.start', 'run.case', 'run.finish', 'user.ask', ...BROWSER_TOOLS],
  mixed: ['run.start', 'run.case', 'run.finish', 'http.request', ...BROWSER_TOOLS],
  long: ['run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  planned: ['plan.submit', 'run.start', 'run.case', 'run.finish', ...BROWSER_TOOLS],
  reader: ['run.start', 'run.case', 'run.finish', 'http.request', ...BROWSER_TOOLS],
  'no-browser': ['run.start', 'run.case', 'run.finish'],
};

async function* runAnswer(input: TurnInput, marker: RunMarker): AsyncGenerator<RuntimeEvent> {
  yield {
    type: 'session',
    sessionId: null,
    mode: input.history.length > 0 ? 'reconstructed' : 'new',
  };
  yield { type: 'model', model: input.model ?? 'alpha' };
  const { base } = marker;
  let started = false;
  try {
    // Checked first, so a missing engine or a missing tool never leaves a half-done run.
    const offered = new Set(input.profile?.tools.map((tool) => tool.id));
    const missing = NEEDS[marker.name].find((tool) => !offered.has(tool));
    const planFirst = !marker.answered && /\[\[plan\]\]/.test(input.prompt);
    if (planFirst && !offered.has('plan.submit')) throw new MissingTool('plan.submit');
    const app = marker.answered ? null : appRequestOf(input);
    if (app !== null && !offered.has('app.acquire')) throw new MissingTool('app.acquire');
    if (missing !== undefined) throw new MissingTool(missing);
    yield { type: 'text', text: 'Başlıyorum. ' };
    // Plan first, when asked to: the plan comes to the front before the run begins.
    if (planFirst) {
      yield* must(input, 'plan.submit', { plan: PLAN });
      yield { type: 'text', text: 'Planı gönderdim. ' };
    }
    // The build before the run, as an agent does: the run this turn opens next carries it.
    if (app !== null && !(yield* acquireApp(input, app))) {
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      return;
    }
    let waiting = false;
    if (marker.name === 'login') {
      started = true;
      yield* runLogin(input, base);
    } else if (marker.name === 'login-fail' || marker.name === 'login-fail-verified') {
      started = true;
      yield* runLoginFail(input, base, marker.name === 'login-fail-verified');
    } else if (marker.name === 'public-fail' || marker.name === 'public-fixed') {
      started = true;
      yield* runPublicFail(input, base, marker.name === 'public-fixed' ? 'İlanlar' : undefined);
    } else if (marker.name === 'two') {
      started = true;
      yield* runPublicFail(input, base);
      yield* finishRun(input, 'İlk koşu tamamlandı.');
      yield* runApiAuth(input, base);
    } else if (marker.name === 'compensated') {
      started = true;
      yield* runCompensated(input, base);
    } else if (marker.name === 'api') {
      started = true;
      yield* runApi(input, base);
    } else if (marker.name === 'api-auth') {
      started = true;
      yield* runApiAuth(input, base);
    } else if (marker.name === 'slow') {
      started = true;
      yield* runSlow(input, base);
    } else if (marker.name === 'hold') {
      started = true;
      yield* runHold(input, base);
    } else if (marker.name === 'mixed') {
      started = true;
      yield* runMixed(input, base);
    } else if (marker.name === 'long') {
      started = true;
      yield* runLong(input, base);
    } else if (marker.name === 'planned') {
      started = true;
      yield* runPlanned(input, base);
    } else if (marker.name === 'no-browser') {
      started = true;
      yield* runNoBrowser(input, base);
    } else if (marker.name === 'reader') {
      started = true;
      yield* runReader(input, base);
    } else if (marker.name === 'ask') {
      started = true;
      if (marker.declined) yield* runAskDeclined(input, base);
      else if (marker.answered) yield* runAskAnswered(input);
      else waiting = (yield* runAsk(input, base)) === 'waiting';
    } else if (marker.name === 'env-ask') {
      started = true;
      if (marker.answered) yield* runEnvAskAnswered(input);
      else waiting = (yield* runEnvAsk(input, base)) === 'waiting';
    } else if (marker.answered) {
      yield* runUnknownEnvAnswered(input, base);
      started = true;
    } else {
      const outcome = yield* runUnknownEnv(input, base);
      started = outcome === 'started';
      waiting = outcome === 'waiting';
    }
    if (!waiting) yield* finishRun(input, 'Betikli koşu tamamlandı.');
  } catch (err) {
    if (err instanceof MissingTool) {
      yield {
        type: 'error',
        error: { code: 'unsupported', message: err.message, retryable: false },
      };
      return;
    }
    if (!(err instanceof StepFailed)) throw err;
    if (input.signal.aborted) return;
    yield {
      type: 'text',
      text: `\n\n\`${err.tool}\` hata verdi; koşu yarıda kesildi:\n\n${err.message}`,
    };
    // Whatever was opened is closed; a run that never started has nothing to finish.
    if (started && input.profile?.tools.some((tool) => tool.id === 'run.finish')) {
      const finished = yield* callTool(input, 'run.finish', {
        summary: `Betikli koşu yarıda kesildi: ${err.tool} hata verdi.`,
      });
      if (finished !== null && !finished.isError)
        yield { type: 'text', text: `\n\n${reported(finished.text)}` };
    }
  }
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

/* ------------------------------------------------------------ FAZ 8: graphs, compositions */

const GRAPH_TASK_PROMPT = /^# Görev grafiği görevi: ([a-z][a-z0-9_-]{0,39})$/m;
const COMPOSE_PROMPT = /^Bileşim kimliği \(compositionId\): ([0-9a-f-]{36})$/m;
const COMPOSE_TARGET = /^Hedef skill adı \(targetName ve SKILL\.md name\): ([a-z0-9-]+)$/m;

/**
 * A graph task's run (paket A): an ephemeral delegated run whose prompt starts with the task.
 * `hold-*` runs until cancelled; `ui-plan` asks the user once (`task.needs_input`), then, given
 * the answer, finishes with it; every other task finishes at once with a short output.
 */
async function* graphTaskAnswer(input: TurnInput, taskId: string): AsyncGenerator<RuntimeEvent> {
  yield { type: 'session', sessionId: null, mode: 'new' };
  yield { type: 'model', model: input.model ?? 'alpha' };
  if (taskId.startsWith('hold-')) {
    yield { type: 'text', text: `${taskId} gözlem yapıyor. ` };
    await untilAborted(input.signal);
    return;
  }
  const answered = /^Kullanıcının yanıtı:\n([\s\S]*?)(?:\n\n|$)/m.exec(input.prompt)?.[1];
  if (taskId.startsWith('secret-') && answered === undefined) {
    // #381 (K-300): the password of the test account, as a secret input of the graph.
    const result = yield* callTool(input, 'task.needs_input', {
      reason: 'Oturum için test hesabının parolası gerekiyor.',
      questions: [
        {
          id: 'parola',
          text: GRAPH_SECRET_QUESTION,
          kind: 'secret',
          secretName: GRAPH_SECRET_NAME,
        },
      ],
      partialOutput: 'Oturum gerektirmeyen adımlar gözlendi.',
    });
    yield {
      type: 'text',
      text:
        result === null
          ? '`task.needs_input` sunulmadı.'
          : result.isError
            ? `task.needs_input hata verdi: ${result.text}`
            : 'Kullanıcıdan gizli girdi istendi.',
    };
  } else if (taskId === 'ui-plan' && answered === undefined) {
    const result = yield* callTool(input, 'task.needs_input', {
      reason: 'Planın hangi hesapla yapılacağı bilinmiyor.',
      questions: [{ text: GRAPH_QUESTION, options: ['Ayşe (standart)', 'Ali (yönetici)'] }],
      partialOutput: 'Form alanlarının envanteri çıkarıldı.',
    });
    yield {
      type: 'text',
      text:
        result === null
          ? '`task.needs_input` sunulmadı.'
          : result.isError
            ? `task.needs_input hata verdi: ${result.text}`
            : 'Kullanıcıdan bilgi istendi.',
    };
  } else {
    yield {
      type: 'text',
      text: `${taskId} tamamlandı.${answered === undefined ? '' : ` Yanıt: ${answered.trim()}`}`,
    };
  }
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

/**
 * The independent reviewer's run (paket F, `POST /api/test-runs/:id/reviews`): it reads the run
 * (`run.read`), then submits ONE report (`review.submit`): every passed test disputed (the
 * server shows its reviewed result as inconclusive next to the engine's), every other test
 * confirmed, and one false-positive finding on the first passed test. Everything is checked and
 * derived on the server.
 */
async function* reviewAnswer(input: TurnInput, runId: string): AsyncGenerator<RuntimeEvent> {
  yield { type: 'session', sessionId: null, mode: 'new' };
  yield { type: 'model', model: input.model ?? 'alpha' };
  const read = yield* callTool(input, 'run.read', { runId, include: ['summary', 'cases'] });
  const cases = [
    ...(read?.text ?? '').matchAll(/^- (\S+) #\d+ ".*" · .* · sonuç (\w+|-) · /gm),
  ].map((match) => ({ id: match[1]!, result: match[2]! }));
  const passed = cases.filter((item) => item.result === 'passed');
  const result = yield* callTool(input, 'review.submit', {
    testRunId: runId,
    checked: ['assertion_validity', 'evidence_completeness', 'false_positive'],
    findings: passed.slice(0, 1).map((item) => ({
      id: 'F1',
      check: 'false_positive',
      severity: 'high',
      title: 'Geçen test yanlış pozitif olabilir',
      detail:
        'Doğrulama yalnız adresin değiştiğine bakıyor; oturumun açıldığı ayrıca doğrulanmadı.',
      caseIds: [item.id],
    })),
    cases: cases.map((item) =>
      item.result === 'passed'
        ? { caseId: item.id, verdict: 'disputed', reason: 'Doğrulama iddiayı tam karşılamıyor.' }
        : { caseId: item.id, verdict: 'confirmed', reason: 'Başarısızlık kanıtla destekleniyor.' },
    ),
    summary: 'Bir test yanlış pozitif olabilir; başarısız test doğrulandı.',
  });
  yield {
    type: 'text',
    text:
      result === null
        ? '`review.submit` sunulmadı.'
        : result.isError
          ? `review.submit reddedildi: ${result.text}`
          : 'İnceleme gönderildi.',
  };
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

/**
 * The composer's ONE structured answer (`skill.compose`, paket C): six rules sourced from the
 * `form-validation` skill (its mandatory step 1 kept as the mandatory R1), the user's task and
 * the agent itself; two conflicts (R3 ↔ R4 two values, R1 ↔ R5 a scope that would narrow the
 * mandatory rule) and one rule not applicable here (no mobile target). The server resolves and
 * checks everything (`composition/service.ts`).
 */
async function* composeAnswer(
  input: TurnInput,
  compositionId: string,
): AsyncGenerator<RuntimeEvent> {
  const targetName = COMPOSE_TARGET.exec(input.prompt)?.[1] ?? 'bilesik-skill';
  yield { type: 'session', sessionId: null, mode: 'new' };
  yield { type: 'model', model: input.model ?? 'alpha' };
  const rule = (
    id: string,
    text: string,
    section: string,
    sources: Array<Record<string, unknown>>,
    mandatory = false,
  ) => ({ id, text, section, mandatory, sources, mergedFrom: [] });
  const result = yield* callTool(input, 'skill.compose', {
    compositionId,
    targetName,
    rules: [
      rule(
        'R1',
        COMPOSED_RULES.inventory,
        'workflow',
        [{ kind: 'skill', name: 'form-validation', stepIndex: 0 }],
        true,
      ),
      rule('R2', COMPOSED_RULES.scenarios, 'workflow', [
        { kind: 'skill', name: 'form-validation', stepIndex: 1 },
      ]),
      rule('R3', COMPOSED_RULES.min8, 'rules', [{ kind: 'user' }]),
      rule('R4', COMPOSED_RULES.min12, 'rules', [{ kind: 'agent' }]),
      rule('R5', COMPOSED_RULES.narrow, 'rules', [{ kind: 'agent' }]),
      rule('R6', COMPOSED_RULES.mobile, 'rules', [{ kind: 'user' }]),
    ],
    conflicts: [
      {
        id: 'C1',
        ruleIds: ['R3', 'R4'],
        kind: 'value_mismatch',
        summary: 'Parola uzunluğu için iki farklı değer.',
      },
      {
        id: 'C2',
        ruleIds: ['R1', 'R5'],
        kind: 'scope_mismatch',
        summary: 'Envanterin kapsamı daraltılmak isteniyor.',
      },
    ],
    notApplicable: [
      { ruleId: 'R6', code: 'platform_unsupported', detail: 'Yerel mobil hedef yok' },
    ],
    markdown: composedMarkdown(targetName),
  });
  yield {
    type: 'text',
    text:
      result === null
        ? '`skill.compose` sunulmadı.'
        : result.isError
          ? `skill.compose reddedildi: ${result.text}`
          : 'Bileşim gönderildi.',
  };
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
}

const provider = new ScriptedProvider('claude-local');
provider.toolUse = process.env.STUDIO_TEST_PLAIN !== '1';
const state = ProviderState.catch('connected').parse(process.env.STUDIO_TEST_PROVIDER_STATE);
provider.discovery = { ...CONNECTED, state, ...DISCOVERY[state] };

const failedOnce = new Set<string>();
provider.script = async function* (input) {
  const prompt = input.prompt;
  if (isNarrativeSchema(input.profile?.outputSchema)) return yield* narrativeAnswer(input);
  if (input.profile?.outputSchema !== undefined) return yield* selectionAnswer(input);
  // FAZ 8: the independent reviewer's run (paket F).
  const reviewRun = /^Bağımsız QA incelemesi\. Test koşusu: (\S+)\. /m.exec(prompt)?.[1];
  if (input.profile !== undefined && reviewRun !== undefined)
    return yield* reviewAnswer(input, reviewRun);
  // FAZ 8: a graph task's run, and the composer's one structured answer.
  if (input.profile !== undefined && input.ephemeral) {
    const graphTask = GRAPH_TASK_PROMPT.exec(prompt)?.[1];
    if (graphTask !== undefined) return yield* graphTaskAnswer(input, graphTask);
    const composition = COMPOSE_PROMPT.exec(prompt)?.[1];
    if (composition !== undefined) return yield* composeAnswer(input, composition);
  }
  // A delegated run: its own context, only the task text.
  if (
    input.profile !== undefined &&
    input.ephemeral &&
    input.history.length === 0 &&
    prompt === 'Alt görev'
  )
    return yield* provider.echo(input, `alt yanıt: ${prompt}`);
  if (input.profile !== undefined && !input.ephemeral) {
    const runMarker = runMarkerOf(input);
    if (runMarker === 'malformed') {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield {
        type: 'error',
        error: {
          code: 'unsupported',
          message:
            'Betikli koşu işareti okunamadı. Biçim: [[run-login:http://127.0.0.1:8890]] (login | login-fail | login-fail-verified | public-fail | compensated | api | api-auth | ask | env-ask | slow | unknown-env).',
          retryable: false,
        },
      };
      return;
    }
    if (runMarker !== null) return yield* runAnswer(input, runMarker);
  }
  if (input.profile !== undefined && !input.ephemeral) {
    const approvalAnswer = saveApprovalAnswer(input);
    if (approvalAnswer !== null) return yield* approvalAnswer;
  }
  if (
    input.profile !== undefined &&
    (TOOL_MARKERS.some((marker) => marker.pattern.test(prompt)) || appRequestOf(input) !== null)
  )
    return yield* agentAnswer(input);
  const fail = /\[\[fail:([a-z_]+)\]\]/.exec(prompt);
  if (fail) {
    yield { type: 'session', sessionId: null, mode: 'new' };
    const code = MessageErrorCode.catch('internal').parse(fail[1]);
    yield {
      type: 'error',
      error: { code, message: `Betikli hata: ${code}`, retryable: code !== 'refusal' },
    };
    return;
  }
  const busy = /\[\[busy:(\d+)\]\]/.exec(prompt);
  if (busy) {
    const waitMs = Number(busy[1]);
    for (const attempt of [2, 3]) {
      yield { type: 'retrying', attempt, maxAttempts: 10, delayMs: waitMs, status: 529 };
      await pause(waitMs, input.signal);
      if (input.signal.aborted) return;
    }
  }
  const usageLimit = /\[\[usage-limit:([^\]]+)\]\]/.exec(prompt);
  if (usageLimit) {
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield {
      type: 'rate_limit',
      status: 'rejected',
      limitType: 'five_hour',
      resetsAt: new Date(usageLimit[1] ?? '').toISOString(),
    };
    yield {
      type: 'error',
      error: { code: 'rate_limited', message: 'Betikli hata: rate_limited', retryable: true },
    };
    return;
  }
  if (prompt.includes('[[once-fail]]') && !failedOnce.has(prompt)) {
    failedOnce.add(prompt);
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield { type: 'text', text: 'yarım ' };
    yield {
      type: 'error',
      error: { code: 'network', message: 'Betikli ağ hatası', retryable: true },
    };
    return;
  }
  if (prompt.includes('[[hang]]')) {
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield { type: 'text', text: 'bekliyor… ' };
    await untilAborted(input.signal);
    return;
  }
  if (prompt.includes('[[slow]]')) {
    provider.chunkDelayMs = 25;
    try {
      yield* provider.echo(
        input,
        Array.from({ length: 120 }, (_, i) => `satır ${i + 1}`).join('\n'),
      );
    } finally {
      provider.chunkDelayMs = 0;
    }
    return;
  }
  if (prompt.includes('[[markdown]]')) return yield* provider.echo(input, MARKDOWN);
  if (prompt.includes('[[context]]')) {
    const seen = input.session.id !== null ? (provider.sessions.get(input.session.id) ?? []) : [];
    const known = [
      ...new Set([...seen, ...input.history.filter((h) => h.role === 'user').map((h) => h.text)]),
    ];
    return yield* provider.echo(input, `bildiklerim: ${known.join(' | ') || '(yok)'}`);
  }
  yield* provider.echo(input);
};

const credentials = new MemoryCredentialStore();
const providers = [provider];
if (process.env.STUDIO_TEST_API_PROVIDER === '1') {
  const apiProvider = new ScriptedProvider('anthropic-api');
  apiProvider.discover = async (): Promise<ProviderDiscovery> => {
    const stored = (await credentials.get()) !== null;
    return stored
      ? { ...CONNECTED, authMethod: 'api_key', subscriptionType: null, credentialStored: true }
      : {
          ...CONNECTED,
          state: 'not_configured',
          authenticated: false,
          runtimeReachable: null,
          remedy: 'add_key',
          version: null,
          authMethod: 'none',
          subscriptionType: null,
          models: [],
          defaultModel: null,
          detail: null,
        };
  };
  providers.push(apiProvider);
}

/*
 * FAZ 7.3 — company knowledge. This entry never talks to a real Hindsight, never reads the OS
 * keychain and never asks Docker: when a spec turns the module on (STUDIO_KNOWLEDGE_ENABLED=1,
 * STUDIO_KNOWLEDGE_URL any loopback origin, STUDIO_KNOWLEDGE_ROOTS a temp directory), the server
 * gets the in-process fake of the Hindsight API (apps/server/test/knowledge-fakes.ts) through an
 * injected `fetch`. No port is opened and the URL is never dialled.
 *   STUDIO_E2E_KNOWLEDGE_PROFILE    what the profile probe "observes": local | subscription |
 *                                   unknown (default subscription)
 *   STUDIO_E2E_KNOWLEDGE_RETAIN_MS  each retain answers after this many ms (to stop a run midway)
 *   STUDIO_E2E_KNOWLEDGE_REJECT     a retain whose document id contains this text is refused
 *                                   with 400 (a document-level error; the run goes on)
 *   STUDIO_E2E_KNOWLEDGE_CONTROL    (FAZ 7.4) a JSON file the spec rewrites while the server runs,
 *                                   read on every call to the fake: `recallDelayMs` (each recall
 *                                   waits this long unless aborted: a slow Hindsight) and `down`
 *                                   (every call fails as an unreachable Hindsight would). The fake
 *                                   writes back to `<file>.seen.json` how many recall requests to
 *                                   Hindsight were aborted while on their way (`recallsAborted`):
 *                                   a cancel that really closed the request (K-240)
 * Injected through `RunOverrides.knowledge` (run.ts), the same seam the server tests use.
 */
async function knowledgeOverrides(): Promise<RunOverrides['knowledge']> {
  const { FAKE_KEY, FakeHindsight, FakeProbe } =
    await import('../../../apps/server/test/knowledge-fakes.ts');
  const fake = new FakeHindsight();
  const probe = new FakeProbe();
  const observed = process.env.STUDIO_E2E_KNOWLEDGE_PROFILE;
  probe.observed =
    observed === 'local' || observed === 'unknown' || observed === 'subscription'
      ? observed
      : 'subscription';
  const retainMs = Number(process.env.STUDIO_E2E_KNOWLEDGE_RETAIN_MS ?? 0);
  const reject = process.env.STUDIO_E2E_KNOWLEDGE_REJECT ?? '';
  const controlFile = process.env.STUDIO_E2E_KNOWLEDGE_CONTROL ?? '';
  const control = (): { recallDelayMs?: number; down?: boolean } => {
    if (controlFile === '') return {};
    try {
      return JSON.parse(readFileSync(controlFile, 'utf8')) as {
        recallDelayMs?: number;
        down?: boolean;
      };
    } catch {
      return {};
    }
  };
  // K-240: the recall requests Hindsight saw aborted (the gateway let go of them).
  let recallsAborted = 0;
  const seen = (): void => {
    if (controlFile === '') return;
    try {
      writeFileSync(`${controlFile}.seen.json`, JSON.stringify({ recallsAborted }));
    } catch {
      // A test helper: nothing to do when the temp directory refuses it.
    }
  };
  return {
    apiKey: async () => FAKE_KEY,
    profileProbe: probe,
    // No backoff waits in a test: a retry is immediate.
    sleep: async () => {},
    fetch: async (input, init) => {
      const now = control();
      if (now.down === true) throw new TypeError('fetch failed');
      fake.recallDelayMs = Math.max(0, Number(now.recallDelayMs ?? 0));
      // Only an abort while the recall is on its way, and not the client's own time limit (its
      // timer also fires after an answer): the gateway letting go of a cancelled question.
      let answered = false;
      if (init.method === 'POST' && new URL(input).pathname.endsWith('/memories/recall'))
        init.signal?.addEventListener(
          'abort',
          () => {
            const reason = init.signal?.reason as { name?: string } | undefined;
            if (answered || reason?.name === 'TimeoutError') return;
            recallsAborted += 1;
            seen();
          },
          { once: true },
        );
      const retain = init.method === 'POST' && new URL(input).pathname.endsWith('/memories');
      if (retain) {
        if (retainMs > 0) await new Promise((resolve) => setTimeout(resolve, retainMs));
        const body = typeof init.body === 'string' ? init.body : '';
        const ids = (JSON.parse(body) as { items?: { document_id?: string }[] }).items?.map(
          (item) => item.document_id ?? '',
        );
        if (reject !== '' && ids?.some((id) => id.includes(reject)))
          return new Response(JSON.stringify({ detail: 'rejected' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
      }
      try {
        return await fake.fetch(input, init);
      } finally {
        answered = true;
      }
    },
  };
}
const knowledge = await knowledgeOverrides();

/*
 * FAZ 7 — Jira. With STUDIO_E2E_JIRA=1 (set by `startBackend({ jira })`, which also starts the
 * mock Jira and points STUDIO_JIRA_GATEWAY_BASE at it) the server runs in Jira test mode and
 * keeps Jira tokens in memory: the OS keychain is never touched by a test. Without it the
 * server is started exactly as before.
 */
if (process.env.STUDIO_E2E_JIRA === '1') {
  const { MemoryJiraSecrets } = await import('../../fixtures/jira-mock/secrets.ts');
  const gatewayBase = process.env.STUDIO_JIRA_GATEWAY_BASE;
  await runServer({
    providers,
    credentials,
    knowledge,
    environmentSecrets: new MemoryJiraSecrets(),
    jira: {
      secrets: new MemoryJiraSecrets(),
      testMode: true,
      ...(gatewayBase ? { gatewayBase } : {}),
    },
  });
} else if (process.env.STUDIO_E2E_MEMORY_SECRETS === '1') {
  // K-332 UI: environment and MCP connection secrets in memory; the OS keychain is never touched.
  const { MemoryJiraSecrets } = await import('../../fixtures/jira-mock/secrets.ts');
  await runServer({
    providers,
    credentials,
    knowledge,
    environmentSecrets: new MemoryJiraSecrets(),
    // K-448: a retest is over when its conversation is quiet on two looks.
    fixTickMs: 500,
  });
} else {
  await runServer({ providers, credentials, knowledge });
}
