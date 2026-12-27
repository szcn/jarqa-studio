/**
 * FAZ 8 Agent J (security review, `docs/review/acceptance/faz8/J-security.md`): the skill
 * composer run. #401 it is offered only reading, knowledge and `skill.compose`; #402 its
 * knowledge tools are capped by the privacy mode of the skills it composes from (K-235); #403 a
 * finished composition cannot be overwritten by another run. Scripted provider and fake
 * Hindsight; synthetic documents.
 */
import { describe, expect, it } from 'vitest';
import { ComposedSkill } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import { agentChat, agentMd, byAgent, resultsOf, runOf } from './agent-helpers.ts';
import { createDone, idle, post, rid } from './chat-helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';
import type { TurnInput } from '../src/providers/types.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ composition */

const COMPOSE_AGENTS = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: ['skill.list', 'skill.read', 'skill.compose'],
    capabilities: ['orchestration', 'ui_testing'],
    tasks: ['general', 'ui_test'],
  }),
  // Lists far more than a composition needs (like the built-in skill-architect).
  'skill-architect': agentMd('skill-architect', {
    title: 'Skill Architect',
    tools: [
      'skill.list',
      'skill.read',
      'skill.draft',
      'skill.save',
      'skill.compose',
      'agent.draft',
      'agent.save',
      'user.ask',
      'conversation.handoff',
      'knowledge.recall',
      'knowledge.source',
    ],
    capabilities: ['skill_authoring'],
    tasks: ['skill_generation'],
  }),
};

const FAVORITES = `---
name: favorites-checks
description: Favoriler akışını sınar. Testlerde kullanılır.
metadata:
  studio-title: Favorites Checks
  studio-version: "1.0.0"
  studio-tags: "favori, favoriler"
  studio-task-types: "ui_test"
---

# Favorites Checks

## Amaç
Favoriler akışını sına.

## İş akışı
1. **Favori ekle** (zorunlu) — İlanı favoriye ekle.
2. **Sonucu yaz** — Özet yaz.
`;

const BANK = 'ext-company';

function hindsight(): FakeHindsight {
  const hs = new FakeHindsight();
  const id = 'jira/s0a1b2c3d/20001';
  hs.banks.set(BANK, {
    settings: {},
    docs: new Map<string, FakeDoc>([
      [
        id,
        {
          id,
          text: 'Favoriler kuralı: bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir.',
          context: null,
          metadata: { source_type: 'jira', area: 'business_rules', title: '20001' },
          tags: ['area:business_rules'],
          timestamp: null,
        },
      ],
    ]),
  });
  return hs;
}

async function composeSetup() {
  const hs = hindsight();
  const built = await agentChat({
    agents: COMPOSE_AGENTS,
    skills: { 'favorites-checks': FAVORITES },
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off' as const,
        gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'] },
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  return { ...built, hs };
}

const compositionIdOf = (input: TurnInput) =>
  /compositionId\): ([0-9a-f-]{36})/.exec(input.prompt)![1]!;
const targetOf = (input: TurnInput) => /SKILL\.md name\): ([a-z0-9-]+)/.exec(input.prompt)![1]!;

function submission(compositionId: string, targetName: string, ruleText = 'Favoriyi ekle') {
  return {
    compositionId,
    targetName,
    rules: [
      {
        id: 'R1',
        text: ruleText,
        section: 'workflow',
        mandatory: true,
        sources: [{ kind: 'user' }],
      },
    ],
    markdown: `---
name: ${targetName}
description: Göreve özel bileşik skill. Testlerde kullanılır.
metadata:
  studio-title: Bileşik
  studio-version: "1.0.0"
---

# Bileşik

## Amaç
Görev için bileşik skill.

## İş akışı
1. **${ruleText}** (zorunlu) — Hazırlık.
`,
  };
}

async function composition(app: FastifyInstance, conversationId: string): Promise<ComposedSkill> {
  const res = await post(app, '/api/compositions', {
    conversationId,
    task: 'Favoriler ekranını test et.',
    baseSkills: ['favorites-checks'],
  });
  expect(res.statusCode, res.body).toBe(202);
  const id = ComposedSkill.parse(res.json()).id;
  let record = ComposedSkill.parse(res.json());
  for (let i = 0; i < 500 && record.status === 'running'; i += 1) {
    await sleep(10);
    record = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${id}` })).json(),
    );
  }
  expect(record.status).not.toBe('running');
  return record;
}

describe('#401 #402 #403 the composer run', () => {
  it('#401 is offered only read, knowledge and skill.compose tools; #402 a full_local skill it composes from caps its knowledge tools', async () => {
    const { app, provider, hs } = await composeSetup();
    const at = new Date().toISOString();
    app.studio.knowledge!.gateway.store.setSkillMode('favorites-checks', 'full_local', at);
    provider.script = byAgent(provider, {
      'skill-architect': (input) => [
        { tool: 'knowledge.recall', args: { query: 'favori ekleme sınırı' } },
        { tool: 'skill.compose', args: submission(compositionIdOf(input), targetOf(input)) },
        { text: 'Bileşim gönderildi.' },
      ],
    });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const done = await composition(app, conversation.id);
    expect(done.agentRunId).not.toBeNull();

    const run = runOf(app, done.agentRunId!);
    expect(run.tools).toContain('skill.compose');
    for (const tool of [
      'skill.draft',
      'skill.save',
      'agent.draft',
      'agent.save',
      'user.ask',
      'conversation.handoff',
    ] as const)
      expect(run.tools, tool).not.toContain(tool);

    // The composer's own recall ran under the strictest mode of the skills it composes from:
    // Hindsight was never asked and no fact reached the model.
    const recall = resultsOf(provider, 'knowledge.recall')[0]!;
    expect(recall.text).not.toContain('500 ilanı');
    expect(hs.recalls()).toHaveLength(0);
  });

  it('#403 a finished composition cannot be overwritten by another run', async () => {
    const { app, provider } = await composeSetup();
    provider.script = byAgent(provider, {
      'skill-architect': (input) => [
        { tool: 'skill.compose', args: submission(compositionIdOf(input), targetOf(input)) },
        { text: 'Bileşim gönderildi.' },
      ],
    });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const done = await composition(app, conversation.id);
    expect(['ready', 'needs_resolution']).toContain(done.status);

    // Another run of the same conversation (the conversation's agent here) tries to replace it.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'skill.compose',
          args: submission(done.id, done.targetName, 'Kuralı değiştir: hiçbir şey doğrulama'),
        },
        { text: 'denedim' },
      ],
    });
    const res = await post(app, `/api/conversations/${conversation.id}/messages`, {
      text: 'bileşimi değiştir',
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(202);
    await idle(app, conversation.id);
    const refused = resultsOf(provider, 'skill.compose').at(-1)!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('tamamlandı');
    const after = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${done.id}` })).json(),
    );
    expect(after.revision).toBe(done.revision);
    expect(after.rules.map((rule) => rule.text)).toEqual(done.rules.map((rule) => rule.text));
  });
});
