import { describe, expect, it } from 'vitest';
import { textDiff } from '../../../skills/lineDiff';
import { agentSummary, skillDraft, skillSummary, testPlan } from '../../../test/definitions';
import { evidence, finishedCase, finishedRun, runStep } from '../../../test/runs';
import { pickStep } from './ActiveStep';
import { planCoverage, runCoverage, skillVersionLabel, type CoverageRow } from './coverage';
import { MAX_VERSIONS, recordVersion, type DraftVersion } from './draftVersions';
import { stepEvidence } from './FailureContext';
import { TEXT_CHUNK, textWindow } from './LargeText';
import { compareWithSaved, ruleChanges, ruleText, sameChanges } from './ruleDiff';

const V1 = '---\nname: giris\n---\n# Kurallar\n\n- E-posta zorunlu\n- Parola en az 8 karakter\n';
const V2 = `${V1}- Üç hatalı denemede hesap kilitlenir\n`;

describe('rule diff', () => {
  it('reads a rule from list lines only', () => {
    expect(ruleText('- E-posta zorunlu')).toBe('E-posta zorunlu');
    expect(ruleText('  2. Parola gir  ')).toBe('Parola gir');
    expect(ruleText('# Kurallar')).toBeNull();
    expect(ruleText('name: giris')).toBeNull();
    expect(ruleText('-')).toBeNull();
  });

  it('lists added and removed rules apart from other changed lines', () => {
    const changes = ruleChanges(
      textDiff(V1, V2.replace('- E-posta zorunlu\n', '').replace('name: giris', 'name: giris-2')),
    );
    expect(changes.added).toEqual(['Üç hatalı denemede hesap kilitlenir']);
    expect(changes.removed).toEqual(['E-posta zorunlu']);
    expect(changes).toMatchObject({ otherAdded: 1, otherRemoved: 1 });
  });

  it('calls the saved revision the same only when it is the text that was on screen', () => {
    const same = compareWithSaved(V1, V2, V2);
    expect(same.same).toBe(true);
    expect(same.saved).toEqual(same.onScreen);
    expect(same.saved.added).toBe(1);

    const drifted = compareWithSaved(V1, V2, `${V2}- Sunucunun eklediği satır\n`);
    expect(drifted.same).toBe(false);
    expect(drifted.drift.added).toBe(1);
    expect(sameChanges(drifted.onScreen, drifted.saved)).toBe(false);
  });

  it('calls it the same when the server only raised the version on save, and says so', () => {
    const doc = (version: string, extra = '') =>
      `---\nname: login-checks\nmetadata:\n  studio-version: ${version}\n---\n- E-posta zorunlu\n${extra}`;
    const draft = doc('1.0.0', '- Üç hatalı denemede hesap kilitlenir\n');
    const bumped = compareWithSaved(
      doc('1.0.0'),
      draft,
      doc('1.0.1', '- Üç hatalı denemede hesap kilitlenir\n'),
    );
    expect(bumped.same).toBe(true);
    expect(bumped.versionBump).toEqual({ from: '1.0.0', to: '1.0.1' });
    // A bump with any other change is still a difference.
    const more = compareWithSaved(doc('1.0.0'), draft, doc('1.0.1', '- Başka kural\n'));
    expect(more.same).toBe(false);
    expect(more.versionBump).toBeNull();
    expect(compareWithSaved(V1, V2, V2).versionBump).toBeNull();
  });

  it('compares a first iteration against nothing', () => {
    const first = compareWithSaved(null, V1, V1);
    expect(first.same).toBe(true);
    expect(first.saved.removed).toBe(0);
    expect(first.saved.added).toBe(V1.trimEnd().split('\n').length);
  });
});

describe('draft versions', () => {
  it('records each iteration once, with what it changed, and marks an unseen one', () => {
    let list: DraftVersion[] = [];
    list = recordVersion(list, skillDraft('d', { content: V1, iteration: 1 }));
    expect(list).toMatchObject([{ iteration: 1, seen: true, added: null, valid: true }]);
    const second = skillDraft('d', { content: V2, previousContent: V1, iteration: 2 });
    list = recordVersion(list, second);
    expect(list.map((item) => [item.iteration, item.added, item.removed])).toEqual([
      [1, null, null],
      [2, 1, 0],
    ]);
    // The same iteration again (a save, a validation) changes nothing.
    expect(recordVersion(list, { ...second, valid: false })).toBe(list);

    const late = recordVersion(
      [],
      skillDraft('d', { content: V2, previousContent: V1, iteration: 5 }),
    );
    expect(late.map((item) => [item.iteration, item.seen])).toEqual([
      [4, false],
      [5, true],
    ]);
  });

  it('keeps a bounded number of iterations', () => {
    let list: DraftVersion[] = [];
    for (let iteration = 1; iteration <= MAX_VERSIONS + 12; iteration += 1) {
      list = recordVersion(list, skillDraft('d', { content: `${V1}- ${iteration}\n`, iteration }));
    }
    expect(list).toHaveLength(MAX_VERSIONS);
    expect(list.at(-1)!.iteration).toBe(MAX_VERSIONS + 12);
  });
});

describe('coverage', () => {
  it('maps a requirement to its scenarios, the plan experts and skill versions', () => {
    const base = testPlan().scenarios[0]!;
    const plan = testPlan({
      requirements: [
        { id: 'R1', text: 'Giriş', testable: true, ambiguity: null },
        { id: 'R2', text: 'Çıkış', testable: true, ambiguity: null },
      ],
      scenarios: [base, { ...base, id: 'S2', title: 'Sahipsiz', covers: ['R9'] }],
      selectedAgents: ['ornek-ajan'],
      selectedSkills: ['ornek-skill', 'olmayan-skill'],
    });
    const rows = planCoverage(
      plan,
      [skillSummary('ornek-skill', { version: '1.2.0', revision: 4 })],
      [agentSummary('ornek-ajan', { skills: ['ornek-skill'] })],
    );
    expect(rows.map((row) => row.key)).toEqual(['R1:S1', 'R2:', ':S2']);
    expect(rows[0]!.agents[0]!.skills.map(skillVersionLabel)).toEqual(['ornek-skill@1.2.0']);
    expect(rows[0]!.skills).toMatchObject([{ name: 'olmayan-skill', known: false }]);
    // A requirement no scenario covers is a row of its own, with nobody assigned.
    expect(rows[1]).toMatchObject({ scenario: null, agents: [] });
    expect(rows[2]!.requirement).toBeNull();
  });

  it('shows a scenario with its own expert and skill revision when the plan names them', () => {
    const base = testPlan().scenarios[0]!;
    const plan = testPlan({
      requirements: [{ id: 'R1', text: 'Giriş', testable: true, ambiguity: null }],
      scenarios: [
        { ...base, id: 'S1', covers: ['R1'] },
        {
          ...base,
          id: 'S2',
          covers: ['R1'],
          agentId: 'api-ajani',
          skillRef: { name: 'api-skill', revision: 2 },
        },
        { ...base, id: 'S3', covers: ['R1'], skillRef: { name: 'ornek-skill', revision: 4 } },
        { ...base, id: 'S4', covers: ['R1'], agentId: 'api-ajani' },
      ],
      selectedAgents: ['ornek-ajan'],
      selectedSkills: ['ornek-skill', 'api-skill'],
    });
    const rows = planCoverage(
      plan,
      [
        skillSummary('ornek-skill', { version: '1.2.0', revision: 4 }),
        // The library has moved on: revision 2 is not the one that carries version 3.0.0.
        skillSummary('api-skill', { version: '3.0.0', revision: 5 }),
      ],
      [
        agentSummary('ornek-ajan', { skills: ['ornek-skill'] }),
        agentSummary('api-ajani', { name: 'API uzmanı', skills: ['api-skill'] }),
      ],
    );
    const byScenario: Record<string, CoverageRow> = Object.fromEntries(
      rows.map((row) => [row.scenario!.id ?? '', row]),
    );
    // No assignment of its own: the plan's experts.
    expect(byScenario.S1!.agents.map((agent) => agent.id)).toEqual(['ornek-ajan']);
    // Its own expert and exactly the pinned revision; no version borrowed from another revision.
    expect(byScenario.S2!.agents).toEqual([
      {
        id: 'api-ajani',
        name: 'API uzmanı',
        skills: [{ name: 'api-skill', version: null, revision: 2, known: true }],
      },
    ]);
    expect(byScenario.S2!.agents[0]!.skills.map(skillVersionLabel)).toEqual(['api-skill@r2']);
    expect(byScenario.S2!.skills).toEqual([]);
    // Its own skill revision beside the plan's experts.
    expect(byScenario.S3!.agents.map((agent) => agent.id)).toEqual(['ornek-ajan']);
    expect(byScenario.S3!.skills.map(skillVersionLabel)).toEqual(['ornek-skill@1.2.0']);
    // Its own expert alone: that expert's selected skills.
    expect(byScenario.S4!.agents[0]!.skills.map((skill) => skill.name)).toEqual(['api-skill']);
  });

  it('does not call a skill unknown while the library is not read', () => {
    const rows = planCoverage(testPlan(), undefined, undefined);
    expect(rows[0]!.skills).toMatchObject([{ name: 'ornek-skill', known: true, version: null }]);
    expect(skillVersionLabel(rows[0]!.skills[0]!)).toBe('ornek-skill');
  });

  it('reads a run as recorded: the test agent and the skill revisions it was given', () => {
    const run = finishedRun('run-1', 'passed', {
      agents: [{ id: 'ui-ajani', name: 'UI uzmanı', version: '1.0.0' }],
      skills: [
        { name: 'giris', version: null, revision: 3, agentId: 'ui-ajani' },
        { name: 'ortak', version: '2.0.0', revision: 1, agentId: null },
        { name: 'baska', version: '1.0.0', revision: 1, agentId: 'api-ajani' },
      ],
    });
    const rows = runCoverage(run, [
      finishedCase('case-1', 'passed', { agentId: 'ui-ajani', requirement: 'Giriş yapılabilmeli' }),
    ]);
    expect(rows[0]!.requirement).toEqual({ id: null, text: 'Giriş yapılabilmeli' });
    expect(rows[0]!.agents[0]).toMatchObject({ id: 'ui-ajani', name: 'UI uzmanı' });
    expect(rows[0]!.agents[0]!.skills.map(skillVersionLabel)).toEqual(['giris@r3']);
    expect(rows[0]!.skills.map(skillVersionLabel)).toEqual(['ortak@2.0.0']);
  });
});

describe('step evidence of a failed assertion', () => {
  it('keeps only what the same step recorded and counts the rest', () => {
    const own = evidence('ev-own', 'screenshot', { stepId: 'step-9' });
    const sibling = evidence('ev-sibling', 'page_snapshot', { stepId: 'step-9' });
    const other = evidence('ev-other', 'screenshot', { stepId: 'step-3' });
    const result = stepEvidence(
      { stepId: 'step-9', evidenceIds: ['ev-other', 'ev-own', 'ev-unknown'] },
      [other, sibling, own],
    );
    expect(result.own.map((item) => item.id)).toEqual(['ev-own', 'ev-sibling']);
    expect(result.foreign).toBe(2);
    expect(stepEvidence({ stepId: 'step-1', evidenceIds: ['ev-other'] }, [other])).toEqual({
      own: [],
      foreign: 1,
    });
  });
});

describe('active step', () => {
  const steps = [
    runStep('s1', { index: 0 }),
    runStep('s2', {
      index: 1,
      status: 'running',
      kind: 'http',
      finishedAt: null,
      durationMs: null,
    }),
    runStep('s3', { index: 2 }),
  ];
  it('prefers the step the panel names, then the running one, then the newest', () => {
    expect(pickStep(steps, 's1')).toMatchObject({ role: 'target', step: { id: 's1' } });
    expect(pickStep(steps)).toMatchObject({ role: 'active', step: { id: 's2' } });
    expect(pickStep(steps, 'gone')).toMatchObject({ role: 'active' });
    expect(pickStep(steps, undefined, ['browser'])).toMatchObject({
      role: 'last',
      step: { id: 's3' },
    });
    expect(pickStep([])).toBeNull();
  });
});

describe('text window', () => {
  it('draws a short text whole and a long one a chunk at a time, cut at a line end', () => {
    expect(textWindow('kısa', TEXT_CHUNK)).toEqual({ text: 'kısa', rest: 0 });
    const line = `${'x'.repeat(99)}\n`;
    const long = line.repeat(5000);
    const first = textWindow(long, TEXT_CHUNK);
    expect(first.text.length).toBeLessThanOrEqual(TEXT_CHUNK);
    expect(first.text.endsWith('\n')).toBe(true);
    expect(first.rest).toBe(long.length - first.text.length);
    expect(textWindow(long, long.length).rest).toBe(0);
    // No line end near the cut: cut at the limit.
    expect(textWindow('y'.repeat(TEXT_CHUNK + 10), TEXT_CHUNK).rest).toBe(10);
  });
});
