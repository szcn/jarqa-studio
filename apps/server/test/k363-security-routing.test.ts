/**
 * K-363: a security job that must be EXECUTED is split by the orchestrator: the security expert
 * designs, the API / UI expert executes, and the user is not asked who should run it.
 *
 * The routing itself is the model's decision, so it is measured with a real agent (see
 * docs/DECISIONS.md K-363). What can be checked without a model is checked here: the premise
 * (the security expert has no execution tool, the executors do) and that the rule the
 * orchestrator reads says what was decided.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LIBRARY = path.resolve(import.meta.dirname, '../../../library/agents');
const read = (agent: string): string => readFileSync(path.join(LIBRARY, agent, 'AGENT.md'), 'utf8');

function toolsOf(agent: string): string[] {
  const line = read(agent)
    .split('\n')
    .find((l) => l.startsWith('tools: ['));
  if (!line) throw new Error('no tools line: ' + agent);
  return line
    .slice(line.indexOf('[') + 1, line.lastIndexOf(']'))
    .split(',')
    .map((t) => t.trim());
}

const EXECUTION = /^(run\.|http\.|browser\.|test\.compare)/;

describe('K-363: security work is designed by the security expert and executed by API / UI', () => {
  it('premise: the security expert cannot execute; the API and UI experts can', () => {
    expect(toolsOf('security-qa-expert').filter((t) => EXECUTION.test(t))).toEqual([]);
    expect(toolsOf('api-test-expert').some((t) => t.startsWith('http.'))).toBe(true);
    expect(toolsOf('ui-test-expert').some((t) => t.startsWith('browser.'))).toBe(true);
    for (const agent of ['api-test-expert', 'ui-test-expert'])
      expect(toolsOf(agent)).toContain('run.start');
  });

  it('the skill-mode rule: design + dependent execution in a graph, without asking', () => {
    const md = read('qa-orchestrator');
    const skill = md.slice(md.indexOf('## Skill kipi (K-330)'), md.indexOf('## 1. Talebi'));
    const rule = skill.split('\n').find((l) => l.includes('(K-363)'));
    expect(rule).toBeDefined();
    // Who does what.
    expect(rule).toContain('security-qa-expert yalnız TASARLAR');
    expect(rule).toContain('`kind: risk_assessment`, `taskType: security_review`');
    expect(rule).toContain('api-test-expert (`kind: execution`, `taskType: api_test`)');
    expect(rule).toContain('ui-test-expert (`kind: execution`, `taskType: ui_test`)');
    expect(rule).toContain('`dependsOn` tasarım');
    // No question, also when the user names the security expert.
    expect(rule).toContain('SORMA');
    expect(rule).toContain('Kullanıcı ajanı adıyla istese de');
    // Until a tag field exists the security runs are recognisable by name.
    expect(rule).toContain('açtığın her testin adını "Güvenlik:" ile başlat');
    // K-364: and by tag, which the report and the matrix show and filter.
    expect(rule).toContain("`run.case` `begin` çağrısında `tags: ['security']`");
    expect(rule).toContain('`etiketler: ["security"]`');
    // A review without execution stays a single agent; the defensive scope does not change.
    expect(rule).toContain('tek ajan yeter: security-qa-expert');
    expect(rule).toContain('Savunma amaçlı ve yetkili kapsam kuralı değişmez');
    // The single-agent shortcut no longer covers "security only".
    expect(skill).not.toContain('ya da yalnız güvenlik) tek-ajan kısayolu');
  });

  it('the classification table and the agent mapping say the same', () => {
    const md = read('qa-orchestrator');
    expect(md).toContain(
      '| Güvenlik denetimini çalıştır (istek gönder, ekranda dene) | `security_review` + `api_test` / `ui_test` |',
    );
    const mapping = md.slice(md.indexOf('## Ajan seçimi ve görev dağıtımı'));
    expect(mapping).toContain('güvenlik → `security-qa-expert` (yalnız tasarım ve inceleme');
    expect(mapping).toContain('kullanıcıya sorulmaz');
  });
});
