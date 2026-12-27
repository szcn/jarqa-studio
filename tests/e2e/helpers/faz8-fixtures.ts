/**
 * FAZ 8 E2E fixtures shared by the scripted test server (test-server.ts) and the specs
 * (41-faz8-graph, 42-faz8-composition). Plain data: nothing here starts a server or a browser.
 */

const graphTaskSpec = (
  id: string,
  title: string,
  kind: string,
  taskType: string,
  agentId: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  title,
  kind,
  taskType,
  agentId,
  expectedOutput: `${title}: kısa çıktı`,
  completionCriteria: [`${title} yazıldı`],
  ...over,
});

/**
 * `[[graph-plan]]`: four tasks, left planned (`start: false`). `api-plan` names an agent the
 * catalogue does not have: the server blocks it (`agent_missing`) and `report`, which depends on
 * it, too (`dependency_unrunnable`), until the user picks another agent.
 */
export const PLAN_GRAPH = {
  title: 'Giriş formu incelemesi',
  goal: 'Giriş formunun doğrulamasını gereksinim, arayüz ve API açısından incele',
  tasks: [
    graphTaskSpec(
      'req-analysis',
      'Gereksinim analizi',
      'requirement_analysis',
      'requirement_analysis',
      'skill-architect',
    ),
    graphTaskSpec('ui-plan', 'Arayüz test planı', 'ui_test_planning', 'ui_test', 'ui-test-expert', {
      dependsOn: ['req-analysis'],
      requiredSkills: ['form-validation'],
    }),
    graphTaskSpec('api-plan', 'API test planı', 'api_test_planning', 'api_test', 'api-uzmani', {
      dependsOn: ['req-analysis'],
    }),
    graphTaskSpec('report', 'Sonuç raporu', 'reporting', 'reporting', 'skill-architect', {
      dependsOn: ['ui-plan', 'api-plan'],
    }),
  ],
};

/** `[[graph-hold]]`: two independent tasks that run until the graph is cancelled. */
export const HOLD_GRAPH = {
  title: 'Paralel gözlem',
  goal: 'İki uzman aynı anda gözlem yapar',
  tasks: [
    graphTaskSpec('hold-ui', 'Arayüz gözlemi', 'other', 'ui_test', 'ui-test-expert'),
    graphTaskSpec('hold-api', 'API gözlemi', 'other', 'general', 'skill-architect'),
  ],
};

/**
 * `[[graph-secret]]` (#381, K-300): two independent tasks that both ask the user for the same
 * secret (`task.needs_input` `kind: 'secret'`, `GRAPH_SECRET_NAME`), then finish once answered.
 */
export const SECRET_GRAPH = {
  title: 'Oturumlu gözlem',
  goal: 'İki uzman test hesabıyla oturum açarak gözlem yapar',
  tasks: [
    graphTaskSpec('secret-ui', 'Oturumlu arayüz gözlemi', 'other', 'ui_test', 'ui-test-expert'),
    graphTaskSpec('secret-api', 'Oturumlu API gözlemi', 'other', 'general', 'skill-architect'),
  ],
};

/** What the `secret-*` tasks ask, and the name the secret is kept under. */
export const GRAPH_SECRET_QUESTION = 'Test hesabının parolası nedir?';
export const GRAPH_SECRET_NAME = 'TEST_PAROLA';

/** What `ui-plan` asks the user (`task.needs_input`), with two options. */
export const GRAPH_QUESTION = 'Arayüz planı hangi hesapla yapılsın?';

/** Rule texts of `[[composition]]` (the spec asserts them). */
export const COMPOSED_RULES = {
  inventory: 'Sınanacak form alanlarının envanterini çıkar',
  scenarios: 'Olumlu ve olumsuz senaryoları yaz',
  min8: 'Parola en az 8 karakter olmalı',
  min12: 'Parola en az 12 karakter olmalı',
  narrow: 'Envanteri yalnız zorunlu alanlarla sınırla',
  mobile: 'Mobil uygulamada form doğrulamasını sına',
} as const;

/** The SKILL.md the composer submits: every rule's text appears in it as is. */
export function composedMarkdown(name: string): string {
  return `---
name: ${name}
description: Giriş formu için göreve özel bileşik doğrulama skill'i.
metadata:
  studio-title: Giriş Formu Bileşik Skill
  studio-version: "1.0.0"
---

# Giriş Formu Bileşik Skill

## Amaç
Giriş formunun doğrulama davranışını sınamak.

## İş akışı
1. **Sınanacak form alanlarının envanterini çıkar** (zorunlu) — Envanter.
2. **Olumlu ve olumsuz senaryoları yaz** — Senaryolar.

## Kurallar
- Parola en az 8 karakter olmalı
- Parola en az 12 karakter olmalı
- Envanteri yalnız zorunlu alanlarla sınırla
- Mobil uygulamada form doğrulamasını sına
`;
}
