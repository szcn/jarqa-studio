/**
 * E2E-only library: three tiny agents and two tiny skills, written to a temporary directory
 * by the test server. `ui-test-expert` carries the execution tools the `[[run-*]]` markers of
 * the test server call; `qa-orchestrator` can only open and close a run. The UI suite never
 * depends on the content of the real `library/`.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

function agent(options: {
  id: string;
  title: string;
  description: string;
  role: string;
  tools: string[];
  capabilities: string[];
  tasks: string[];
  skills: string[];
  body: string;
}): string {
  return `---
name: ${options.id}
description: ${options.description}
model: null
tools: [${options.tools.join(', ')}]
studio:
  title: ${options.title}
  role: ${options.role}
  version: 1.0.0
  status: enabled
  provider: null
  expertise: [E2E deneme uzmanlığı]
  capabilities: [${options.capabilities.join(', ')}]
  supported-tasks: [${options.tasks.join(', ')}]
  skills: [${options.skills.join(', ')}]
  inputs: [Görev metni]
  output-format: [Özet, Açık sorular]
  quality-criteria: [Her iddia dayanağıyla yazılır]
  evidence-requirements: [Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir]
  limits: { max-turns: 60, max-duration-ms: 600000 }
---

# ${options.title}

${options.body}
`;
}

function skill(options: {
  name: string;
  title: string;
  description: string;
  domain: string;
  tags: string;
  taskTypes: string;
  purpose: string;
}): string {
  return `---
name: ${options.name}
description: ${options.description}
metadata:
  studio-title: ${options.title}
  studio-version: 1.0.0
  studio-domain: ${options.domain}
  studio-tags: "${options.tags}"
  studio-task-types: "${options.taskTypes}"
---

# ${options.title}

## Amaç
${options.purpose}

## İş akışı
1. **Envanter** (zorunlu) — Sınanacak öğeleri listele.
2. **Senaryolar** — Olumlu ve olumsuz senaryoları yaz.

## Kurallar
- Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.
`;
}

export const FIXTURE_AGENTS: Record<string, string> = {
  'qa-orchestrator': agent({
    id: 'qa-orchestrator',
    title: 'QA Orchestrator',
    description: "Görevi anlar, uygun ajanı ve skill'i seçer, işi yönlendirir.",
    role: 'Yönlendirici',
    tools: [
      'skill.list',
      'skill.read',
      'skill.draft',
      'skill.save',
      'agent.list',
      'agent.read',
      'agent.draft',
      'agent.save',
      'agent.run',
      'conversation.handoff',
      'plan.submit',
      'user.ask',
      'run.start',
      'run.finish',
      // FAZ 7.1: available only where the Jira module is wired (`studioJira`).
      'jira.criteria.propose',
    ],
    capabilities: ['orchestration', 'task_understanding', 'test_planning'],
    tasks: ['general', 'test_plan_generation'],
    skills: [],
    body: 'Görevi çözümle, gerekiyorsa uzman ajana devret.',
  }),
  'skill-architect': agent({
    id: 'skill-architect',
    title: 'Skill Architect',
    description: 'Skill taslağı yazar, doğrular ve kullanıcı onayıyla kaydeder.',
    role: 'Skill yazarı',
    tools: ['skill.list', 'skill.read', 'skill.draft', 'skill.save', 'user.ask'],
    capabilities: ['skill_authoring'],
    tasks: ['skill_generation', 'skill_improvement', 'skill_review'],
    skills: [],
    body: 'Skill taslağını adım adım geliştir; kaydetmeden önce kullanıcıya sor.',
  }),
  'ui-test-expert': agent({
    id: 'ui-test-expert',
    title: 'UI Test Expert',
    description: 'Web arayüzleri ve API için test senaryoları tasarlar ve yürütür.',
    role: 'Web arayüzü test uzmanı',
    // Fifteen tools (the limit of a definition): everything the `[[run-*]]` markers call.
    tools: [
      'skill.list',
      'skill.read',
      'plan.submit',
      'user.ask',
      'run.start',
      'run.case',
      'run.finish',
      'browser.open',
      'browser.observe',
      'browser.act',
      'browser.assert',
      'browser.close',
      'http.request',
      'http.openapi',
      'test.verify',
    ],
    capabilities: ['ui_testing', 'test_design'],
    tasks: ['ui_test', 'test_scenario_generation'],
    skills: ['form-validation'],
    body: 'Akışı çıkar, senaryoları yaz. Yürütme araçları sunuluyorsa bir test koşusunda yürüt; sonucu sunucu türetir. Sunulmuyorsa yalnız tasarım yap.',
  }),
};

export const FIXTURE_SKILLS: Record<string, string> = {
  'form-validation': skill({
    name: 'form-validation',
    title: 'Form Validation',
    description: 'Form alanlarının doğrulama kurallarını sınar.',
    domain: 'web-ui',
    tags: 'form, doğrulama',
    taskTypes: 'ui_test, test_scenario_generation',
    purpose: 'Formların zorunlu alan, biçim ve sınır davranışını sınamak.',
  }),
  'api-contract': skill({
    name: 'api-contract',
    title: 'API Contract',
    description: 'Uç noktaların istek ve yanıt sözleşmesini sınar.',
    domain: 'api',
    tags: 'api, sözleşme',
    taskTypes: 'api_test',
    purpose: 'Uç noktaların durum kodu ve gövde sözleşmesini sınamak.',
  }),
};

/** The skill the `[[skill-draft]]` marker drafts (and `[[skill-save]]` saves). */
export const DRAFT_SKILL_NAME = 'login-checks';
export const DRAFT_SKILL = skill({
  name: DRAFT_SKILL_NAME,
  title: 'Login Checks',
  description: 'Giriş ekranının doğrulama ve hata davranışını sınar.',
  domain: 'web-ui',
  tags: 'giriş, form',
  taskTypes: 'ui_test',
  purpose: 'Giriş akışının olumlu ve olumsuz yollarını sınamak.',
});
/** The follow-up of the same draft (`[[skill-draft-v2]]`): one more rule at the end. */
export const DRAFT_SKILL_V2_RULE = 'Kilitlenen hesapla giriş denemesi ayrı senaryodur.';
export const DRAFT_SKILL_V2 = `${DRAFT_SKILL.trimEnd()}\n- ${DRAFT_SKILL_V2_RULE}\n`;
/**
 * FAZ 8 §8 (`[[skill-draft-v3]]`): the agent's next version of the same draft with TWO changes
 * far apart, so its proposal has two hunks: the description (frontmatter) and one more rule at
 * the end. The purpose line in between is left alone (a user edit there overlaps neither).
 */
export const DRAFT_SKILL_V3_DESCRIPTION =
  'Giriş ekranının doğrulama, kilitlenme ve hata davranışını sınar.';
export const DRAFT_SKILL_V3_RULE = 'Üç hatalı denemeden sonra hesap kilitlenir.';
export const DRAFT_SKILL_V3 = `${DRAFT_SKILL.replace(
  'description: Giriş ekranının doğrulama ve hata davranışını sınar.',
  `description: ${DRAFT_SKILL_V3_DESCRIPTION}`,
).trimEnd()}\n- ${DRAFT_SKILL_V3_RULE}\n`;
/** No description: `description.missing`, so the draft is invalid. */
export const INVALID_DRAFT_SKILL = `---\nname: ${DRAFT_SKILL_NAME}\n---\n\n# Login Checks\n\n## Amaç\nEksik ön bilgi.\n`;

/** The agent the `[[agent-draft]]` marker drafts. */
export const DRAFT_AGENT_NAME = 'login-expert';
export const DRAFT_AGENT = agent({
  id: DRAFT_AGENT_NAME,
  title: 'Login Expert',
  description: 'Giriş akışlarının testlerini tasarlar.',
  role: 'Giriş akışı uzmanı',
  tools: ['skill.list', 'skill.read', 'user.ask'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
  skills: ['form-validation'],
  body: 'Giriş akışını adım adım çıkar.',
});

/**
 * FAZ 7.4: the one fixture agent that lists `knowledge.recall`, so the Skill Mode knowledge step
 * (the context contributor) runs before each of its turns. Only with `knowledgeAgent` (the
 * other specs list the three agents above and nothing else).
 */
export const KNOWLEDGE_AGENT_ID = 'knowledge-analyst';
export const KNOWLEDGE_AGENT = agent({
  id: KNOWLEDGE_AGENT_ID,
  title: 'Knowledge Analyst',
  description: 'Şirket bilgisine dayanarak test planı hazırlar.',
  role: 'Bilgiye dayalı test tasarımcısı',
  tools: ['knowledge.recall', 'knowledge.source', 'plan.submit', 'user.ask'],
  capabilities: ['test_planning'],
  tasks: ['test_plan_generation'],
  skills: [],
  body: 'Şirket bilgisini kaynak etiketiyle kullan; planda knowledgeRefs yaz.',
});

/**
 * K-333 (`accountAgent`, STUDIO_E2E_ACCOUNT_AGENT=1): an executor that lists `account.acquire`
 * (the suite runs with guards on, where a definition's own list decides).
 */
export const ACCOUNT_AGENT_ID = 'account-tester';
export const ACCOUNT_AGENT = agent({
  id: ACCOUNT_AGENT_ID,
  title: 'Account Tester',
  description: 'Gerekince test sitesinden test hesabı edinir ve onunla test eder.',
  role: 'Test hesabı edinen yürütücü',
  tools: ['user.ask', 'run.start', 'run.case', 'run.finish', 'account.acquire'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
  skills: [],
  body: 'Kasada uygun hesap yoksa account.acquire ile edin; parolayı yalnız kasa başvurusuyla kullan.',
});

/**
 * Mobile Bitrise (`mobileAgent`, STUDIO_E2E_MOBILE_AGENT=1): the one fixture agent that lists
 * `app.acquire`, with the tools a `[[run-login:…]]` beside it calls.
 */
export const MOBILE_AGENT_ID = 'mobile-tester';
export const MOBILE_AGENT = agent({
  id: MOBILE_AGENT_ID,
  title: 'Mobile Tester',
  description: "Jira işinin mobil test build'ini kurar ve onu test eder.",
  role: 'Mobil uygulama yürütücüsü',
  tools: [
    'user.ask',
    'run.start',
    'run.case',
    'run.finish',
    'browser.open',
    'browser.observe',
    'browser.act',
    'browser.assert',
    'app.acquire',
  ],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
  skills: [],
  body: "Testten önce app.acquire ile işin build'ini kur; hangi build olduğu belirsizse kullanıcıya sor.",
});

/**
 * K-466 (`bridgeAgent`, STUDIO_E2E_BRIDGE_AGENT=1): the agent whose run gets a device of the
 * person's own computer through the device bridge.
 */
export const BRIDGE_AGENT_ID = 'mobile-test-expert';
const BRIDGE_AGENT = agent({
  id: BRIDGE_AGENT_ID,
  title: 'Mobile Test Expert',
  description: 'Mobil uygulamayı kişinin kendi cihazında test eder.',
  role: 'Mobil uygulama yürütücüsü',
  tools: ['run.start', 'run.case', 'run.finish'],
  capabilities: ['mobile_testing'],
  tasks: ['ui_test'],
  skills: [],
  body: 'İstenen testi kişinin cihazında koş.',
});

/** FAZ 8 §12 (paket F): the independent reviewer (`DEFAULT_REVIEWER_ID`), only with `faz8`. */
export const REVIEWER_ID = 'qa-reviewer';
export const REVIEWER_AGENT = agent({
  id: REVIEWER_ID,
  title: 'QA Reviewer',
  description: 'Bitmiş bir test koşusunu bağımsız olarak inceler.',
  role: 'Bağımsız QA inceleyici',
  tools: ['run.read', 'review.submit', 'review.reverify'],
  capabilities: ['independent_review'],
  tasks: ['qa_review'],
  skills: [],
  body: 'Koşuyu oku, denetim listesini uygula, raporu bir kez gönder.',
});

/**
 * FAZ 8 (`faz8`, STUDIO_E2E_FAZ8=1): `qa-orchestrator` may also submit a task graph
 * (`graph.submit`), `skill-architect` may compose a skill (`skill.compose`, the composer of
 * paket C), and the reviewer `qa-reviewer` (paket F) exists. Off for every other spec, whose
 * agents keep exactly the tools above.
 */
function withFaz8(agents: Record<string, string>): Record<string, string> {
  const add = (markdown: string, tool: string) =>
    markdown.replace(/^tools: \[(.*)\]$/m, (_line, list: string) => `tools: [${list}, ${tool}]`);
  return {
    ...agents,
    'qa-orchestrator': add(agents['qa-orchestrator']!, 'graph.submit'),
    'skill-architect': add(agents['skill-architect']!, 'skill.compose'),
    [REVIEWER_ID]: REVIEWER_AGENT,
  };
}

export function writeFixtureLibrary(
  options: {
    knowledgeAgent?: boolean;
    faz8?: boolean;
    accountAgent?: boolean;
    mobileAgent?: boolean;
    bridgeAgent?: boolean;
  } = {},
): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-e2e-library-'));
  const base = {
    ...FIXTURE_AGENTS,
    ...(options.knowledgeAgent ? { [KNOWLEDGE_AGENT_ID]: KNOWLEDGE_AGENT } : {}),
    ...(options.accountAgent ? { [ACCOUNT_AGENT_ID]: ACCOUNT_AGENT } : {}),
    ...(options.mobileAgent ? { [MOBILE_AGENT_ID]: MOBILE_AGENT } : {}),
    ...(options.bridgeAgent ? { [BRIDGE_AGENT_ID]: BRIDGE_AGENT } : {}),
  };
  const agents = options.faz8 ? withFaz8(base) : base;
  for (const [id, markdown] of Object.entries(agents)) {
    mkdirSync(path.join(dir, 'agents', id), { recursive: true });
    writeFileSync(path.join(dir, 'agents', id, 'AGENT.md'), markdown);
  }
  for (const [name, markdown] of Object.entries(FIXTURE_SKILLS)) {
    mkdirSync(path.join(dir, 'skills', name), { recursive: true });
    writeFileSync(path.join(dir, 'skills', name, 'SKILL.md'), markdown);
  }
  return dir;
}
