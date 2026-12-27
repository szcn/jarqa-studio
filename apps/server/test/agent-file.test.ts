import { describe, expect, it } from 'vitest';
import { AGENT_DEFAULT_LIMITS, AgentDefinition } from '@studio/contracts';
import {
  agentVersionOf,
  applyDefinition,
  bumpPatch,
  parseAgentFile,
  patchAgentFile,
  serializeAgentFile,
} from '../src/agents/agent-file.ts';
import { agentMd } from './agent-helpers.ts';

const DOC_EXAMPLE = `---
name: ui-test-expert
description: Web arayüzleri için kullanıcı akışı, form, durum geçişi ve erişilebilirlik testleri tasarlar.
model: null
tools: [skill.list, skill.read, user.ask]
studio:
  title: UI Test Expert
  role: Web arayüzü test uzmanı
  version: 1.2.0
  status: enabled
  provider: null
  expertise: [Kullanıcı akışları, Form doğrulama]
  capabilities: [ui_testing, test_design]
  supported-tasks: [ui_test, test_scenario_generation]
  skills: [ui-functional-testing, form-validation]
  inputs: [Test edilecek ekran ya da akışın tanımı]
  output-format: [Senaryo tablosu, Varsayımlar, Açık sorular]
  quality-criteria: [Her senaryonun doğrulanabilir bir beklenen sonucu var]
  evidence-requirements: [Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir]
  limits: { max-turns: 20, max-duration-ms: 600000 }
---

# Yöntem

Önce akışı çıkar, sonra senaryoları yaz.
`;

const codes = (markdown: string, options = {}) =>
  parseAgentFile(markdown, options).issues.map((issue) => `${issue.severity}:${issue.code}`);

describe('parseAgentFile', () => {
  it('reads the documented format into an AgentDefinition', () => {
    const parsed = parseAgentFile(DOC_EXAMPLE, { expectedId: 'ui-test-expert' });
    expect(parsed.issues).toEqual([]);
    expect(parsed.valid).toBe(true);
    expect(AgentDefinition.parse(parsed.definition)).toEqual({
      id: 'ui-test-expert',
      name: 'UI Test Expert',
      description:
        'Web arayüzleri için kullanıcı akışı, form, durum geçişi ve erişilebilirlik testleri tasarlar.',
      role: 'Web arayüzü test uzmanı',
      expertise: ['Kullanıcı akışları', 'Form doğrulama'],
      instructions: '# Yöntem\n\nÖnce akışı çıkar, sonra senaryoları yaz.',
      capabilities: ['ui_testing', 'test_design'],
      supportedTasks: ['ui_test', 'test_scenario_generation'],
      allowedTools: ['skill.list', 'skill.read', 'user.ask'],
      skills: ['ui-functional-testing', 'form-validation'],
      provider: null,
      model: null,
      inputs: ['Test edilecek ekran ya da akışın tanımı'],
      outputFormat: ['Senaryo tablosu', 'Varsayımlar', 'Açık sorular'],
      qualityCriteria: ['Her senaryonun doğrulanabilir bir beklenen sonucu var'],
      evidenceRequirements: ['Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir'],
      limits: { maxTurns: 20, maxDurationMs: 600000 },
      version: '1.2.0',
      status: 'enabled',
    });
    expect(agentVersionOf(DOC_EXAMPLE)).toBe('1.2.0');
  });

  it('applies defaults for optional fields', () => {
    const parsed = parseAgentFile('---\nname: mini\ndescription: Küçük ajan\n---\nYönerge.\n');
    expect(parsed.valid).toBe(true);
    expect(parsed.definition).toMatchObject({
      id: 'mini',
      name: 'mini',
      role: 'mini',
      allowedTools: [],
      skills: [],
      limits: AGENT_DEFAULT_LIMITS,
      version: '1.0.0',
      status: 'enabled',
      model: null,
      provider: null,
    });
  });

  it('reports a missing or unreadable frontmatter and returns no definition', () => {
    expect(parseAgentFile('# yalnız gövde')).toMatchObject({ definition: null, valid: false });
    expect(codes('# yalnız gövde')).toEqual(['error:frontmatter.missing']);
    const broken = parseAgentFile('---\nname: [a\ndescription: x\n---\ngövde');
    expect(broken.definition).toBeNull();
    expect(broken.issues[0]).toMatchObject({ code: 'frontmatter.invalid_yaml', severity: 'error' });
    expect(broken.issues[0]!.line).toBeGreaterThan(1);
    expect(codes('---\n- a\n- b\n---\ngövde')).toEqual(['error:frontmatter.invalid_yaml']);
  });

  it('reports each documented error code', () => {
    expect(codes('---\ndescription: x\n---\ngövde')).toContain('error:name.missing');
    expect(codes(agentMd('Bad_Name'))).toContain('error:name.invalid');
    expect(codes(agentMd('a-b'), { expectedId: 'c-d' })).toContain('error:name.mismatch');
    expect(codes('---\nname: a\n---\ngövde')).toContain('error:description.missing');
    expect(codes(agentMd('a', { capabilities: ['flying'] }))).toContain(
      'error:capabilities.unknown',
    );
    expect(codes(agentMd('a', { tasks: ['cooking'] }))).toContain('error:tasks.unknown');
    expect(codes(agentMd('a', { skills: ['../etc'] }))).toContain('error:skills.invalid_name');
    expect(codes(agentMd('a', { version: '1.0' }))).toContain('error:version.invalid');
    expect(codes(agentMd('a', { status: 'sleeping' }))).toContain('error:status.invalid');
    expect(codes(agentMd('a', { body: '   ' }))).toContain('error:instructions.empty');
    expect(codes(agentMd('a').replace('max-turns: 12', 'max-turns: 500'))).toContain(
      'error:limits.invalid',
    );
    expect(
      codes(agentMd('a').replace('limits: { max-turns: 12, max-duration-ms: 60000 }', 'limits: 5')),
    ).toContain('error:limits.invalid');
  });

  it('refuses every tool outside the Studio catalogue, so Bash can never be granted', () => {
    for (const tool of [
      'Bash',
      'Read',
      'Write',
      'WebFetch',
      'mcp__studio__skill_read',
      'skill.delete',
    ]) {
      const parsed = parseAgentFile(agentMd('a', { tools: ['skill.read', tool] }));
      expect(parsed.valid, tool).toBe(false);
      expect(parsed.issues.map((issue) => issue.code)).toContain('tools.unknown');
      // Even the best-effort definition never carries the unknown tool.
      expect(parsed.definition?.allowedTools ?? []).toEqual(['skill.read']);
    }
    // The portable inline form is read the same way.
    const inline = parseAgentFile(agentMd('a').replace('tools: []', 'tools: skill.read, Bash'));
    expect(inline.valid).toBe(false);
    expect(inline.definition?.allowedTools).toEqual(['skill.read']);
  });

  it('warns about assigned skills that cannot be used, without invalidating the agent', () => {
    const parsed = parseAgentFile(agentMd('a', { skills: ['known', 'gone', 'broken', 'old'] }), {
      skillLookup: (name) =>
        name === 'known'
          ? 'ok'
          : name === 'gone'
            ? 'missing'
            : name === 'broken'
              ? 'invalid'
              : 'archived',
    });
    expect(parsed.valid).toBe(true);
    expect(parsed.issues.map((issue) => `${issue.severity}:${issue.code}`)).toEqual([
      'warning:skills.missing',
      'warning:skills.missing',
      'warning:skills.missing',
    ]);
    expect(parsed.definition?.skills).toEqual(['known', 'gone', 'broken', 'old']);
  });

  it('lists unknown frontmatter keys', () => {
    const parsed = parseAgentFile(
      agentMd('a', { extra: 'color: blue\n', studioExtra: '  owner: qa-team\n' }),
    );
    expect(parsed.valid).toBe(true);
    expect(parsed.unknownKeys).toEqual(['color', 'studio.owner']);
  });

  it('reports limits of the contract that no specific code covers', () => {
    const parsed = parseAgentFile(agentMd('a', { description: 'x'.repeat(601) }));
    expect(parsed.definition).toBeNull();
    expect(parsed.issues.map((issue) => issue.code)).toContain('field.invalid');
  });
});

describe('serializing', () => {
  it('round-trips a definition through a new file', () => {
    const definition = parseAgentFile(DOC_EXAMPLE).definition!;
    const again = parseAgentFile(serializeAgentFile(definition));
    expect(again.issues).toEqual([]);
    expect(again.definition).toEqual(definition);
  });

  it('round-trips awkward strings (colons, quotes, long list items)', () => {
    const definition: AgentDefinition = {
      ...parseAgentFile(DOC_EXAMPLE).definition!,
      description: 'Dikkat: "tırnak" ve # işareti, - tire ile başlar',
      expertise: ['a: b', '[köşeli]', 'x'.repeat(100)],
      model: 'sonnet',
      provider: 'claude-local',
      instructions: '---\nyanıltıcı: ayraç\n---\n\n# Gövde',
    };
    expect(parseAgentFile(serializeAgentFile(definition)).definition).toEqual(definition);
  });

  it('patches single fields and keeps the body, comments and unknown keys byte for byte', () => {
    const source = agentMd('a', {
      extra: 'color: blue   # bilinmeyen anahtar\n',
      studioExtra: '  owner: qa-team\n',
      body: '# Gövde\n\n  girintili   satır\t(sekme)\n\n```\n---\n```',
    });
    const patched = patchAgentFile(source, { status: 'disabled', skills: ['s-one', 's-two'] })!;
    const body = (text: string) => text.slice(text.indexOf('\n---\n') + 5);
    expect(body(patched)).toBe(body(source));
    expect(patched).toContain('color: blue   # bilinmeyen anahtar');
    expect(patched).toContain('owner: qa-team');
    const parsed = parseAgentFile(patched);
    expect(parsed.definition).toMatchObject({ status: 'disabled', skills: ['s-one', 's-two'] });
    expect(parsed.unknownKeys).toEqual(['color', 'studio.owner']);
    // Only the two patched lines differ.
    const changed = patched.split('\n').filter((line, i) => line !== source.split('\n')[i]);
    expect(changed).toEqual(['  status: disabled', '  skills: [s-one, s-two]']);
  });

  it('renames a copy and bumps a version', () => {
    const patched = patchAgentFile(agentMd('a'), {
      id: 'b',
      title: 'B',
      version: bumpPatch('1.0.9'),
    })!;
    expect(parseAgentFile(patched, { expectedId: 'b' }).definition).toMatchObject({
      id: 'b',
      name: 'B',
      version: '1.0.10',
    });
    expect(patchAgentFile('no frontmatter', { status: 'disabled' })).toBeNull();
  });

  it('writes a structured definition onto an existing file without touching the rest', () => {
    const source = agentMd('a', { extra: 'color: blue # not\n', tools: ['skill.read'] });
    const definition = parseAgentFile(source).definition!;
    // Nothing changed: the file stays identical.
    expect(applyDefinition(source, definition)).toBe(source);
    const next = applyDefinition(source, {
      ...definition,
      role: 'Yeni rol',
      allowedTools: ['skill.read', 'user.ask'],
      limits: { maxTurns: 5, maxDurationMs: 20000 },
      instructions: 'Yeni yönerge.',
    });
    expect(next).toContain('color: blue # not');
    const parsed = parseAgentFile(next);
    expect(parsed.valid).toBe(true);
    expect(parsed.definition).toMatchObject({
      role: 'Yeni rol',
      allowedTools: ['skill.read', 'user.ask'],
      limits: { maxTurns: 5, maxDurationMs: 20000 },
      instructions: 'Yeni yönerge.',
    });
    expect(parsed.unknownKeys).toEqual(['color']);
    // An unreadable base is replaced by a fresh file.
    expect(parseAgentFile(applyDefinition('bozuk', definition)).definition).toEqual(definition);
  });
});
