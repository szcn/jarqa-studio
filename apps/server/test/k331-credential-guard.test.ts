/**
 * K-331 (#513): in skill mode (`STUDIO_GUARDS=off`) no credential file reaches the model's
 * context. A PreToolUse hook refuses Read/Bash/Grep … on the configured credential files, any
 * `*.env` outside the run's workspace and the vault pipes, and says where the accounts are.
 * Synthetic paths and values only.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { loadConfig } from '../src/config.ts';
import { profileOptions } from '../src/providers/claude-code.ts';
import {
  CREDENTIAL_DENIED_MESSAGE,
  credentialDenial,
  credentialHooks,
  DEFAULT_SKILL_DENY_PATHS,
  type CredentialGuard,
} from '../src/providers/credential-guard.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { skillModeOnly } from '../src/agents/skill-workspace.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { skillMd } from './skill-fixtures.ts';

const HOME = '/home/u';
const WS = '/data/workspaces/agent-runs/r1';
const guard: CredentialGuard = {
  workspace: WS,
  paths: ['~/gizli-veri', '~/repo/ref/.env', '/srv/secrets/accounts-table.md'],
  pipes: [`${WS}/.playwright-secrets`, `${WS}/.playwright-secrets-mobil`],
};
const deny = (tool: string, input: Record<string, unknown>, cwd = WS) =>
  credentialDenial(guard, tool, input, cwd, HOME);

describe('K-331: what the guard refuses', () => {
  it('the configured files and directories, however a command writes them', () => {
    expect(deny('Read', { file_path: `${HOME}/gizli-veri/test-data.md` })).toBe('deny_path');
    expect(deny('Read', { file_path: '~/gizli-veri/test-data.md' })).toBe('deny_path');
    expect(deny('Bash', { command: 'cat ~/gizli-veri/test-data.md | head' })).toBe('deny_path');
    expect(deny('Bash', { command: 'sed -n 1,40p "$HOME/gizli-veri/x.md"' })).toBe('deny_path');
    expect(deny('Bash', { command: 'cd ${HOME}/gizli-veri && cat *' })).toBe('deny_path');
    expect(deny('Bash', { command: `ls ${HOME}/gizli-veri` })).toBe('deny_path');
    // A distinctive file name alone counts (`cd dir && cat name`).
    expect(deny('Bash', { command: 'cd /srv/secrets && cat accounts-table.md' })).toBe('deny_path');
    // A search over a directory that holds one.
    expect(deny('Grep', { pattern: 'parola', path: HOME })).toBe('deny_path');
    // A file:// address in the browser.
    expect(
      deny('mcp__playwright__browser_navigate', { url: `file://${HOME}/gizli-veri/x.md` }),
    ).toBe('deny_path');
  });

  it('any dotenv file outside the workspace, and the vault pipes', () => {
    expect(deny('Bash', { command: `cat ${HOME}/repo/ref/.env` })).toBe('deny_path');
    expect(deny('Bash', { command: 'grep KEY /opt/app/prod.env' })).toBe('env_file');
    expect(deny('Read', { file_path: '/opt/app/.env.local' })).toBe('env_file');
    expect(deny('Bash', { command: 'cd /opt/app && cat .env' })).toBe('env_file');
    expect(deny('Bash', { command: 'cat .env' }, '/opt/app')).toBe('env_file');
    expect(deny('Bash', { command: 'cat .playwright-secrets' })).toBe('secrets_pipe');
    expect(deny('Read', { file_path: `${WS}/.playwright-secrets-mobil` })).toBe('secrets_pipe');
  });

  it('lets the work through', () => {
    expect(deny('Bash', { command: 'bin/jira-oku ABC-1 > out/ABC-1/is.txt' })).toBeNull();
    expect(deny('Bash', { command: 'cat .env' })).toBeNull(); // the workspace's own
    expect(deny('Read', { file_path: `${WS}/hesaplar.md` })).toBeNull();
    expect(deny('Bash', { command: 'ls ~/gizli-veri2' })).toBeNull();
    expect(deny('Glob', { pattern: '**/.env', path: HOME })).toBeNull();
    expect(deny('Write', { file_path: `${WS}/out/rapor.md`, content: '~/gizli-veri' })).toBeNull();
    expect(deny('mcp__playwright__browser_type', { text: 'crm_admin' })).toBeNull();
    expect(
      deny('mcp__playwright__browser_navigate', { url: 'https://crm-test.example.test' }),
    ).toBeNull();
  });

  it('the hook refuses with the vault message and reports the rule, not the command', async () => {
    const seen: unknown[] = [];
    const hooks = credentialHooks({
      ...guard,
      paths: [`${HOME}/gizli-veri`],
      onDenied: (i) => seen.push(i),
    });
    const pre = hooks.PreToolUse![0]!;
    expect(pre.onFailure).toBe('block');
    const call = pre.hooks[0]! as HookCallback;
    const base = { session_id: 's', transcript_path: '/t', cwd: WS, hook_event_name: 'PreToolUse' };
    const refused = await call(
      {
        ...base,
        tool_name: 'Bash',
        tool_input: { command: `cat ${HOME}/gizli-veri/a.md` },
        tool_use_id: 'u1',
      } as never,
      'u1',
      { signal: new AbortController().signal },
    );
    expect(refused).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: CREDENTIAL_DENIED_MESSAGE,
      },
    });
    expect(CREDENTIAL_DENIED_MESSAGE).toContain('Hesaplar kasada; `{{secret:ad}}` kullan');
    expect(seen).toEqual([{ tool: 'Bash', rule: 'deny_path' }]);
    const allowed = await call(
      { ...base, tool_name: 'Bash', tool_input: { command: 'ls out' }, tool_use_id: 'u2' } as never,
      'u2',
      { signal: new AbortController().signal },
    );
    expect(allowed).toEqual({});
    // A skill's own shell command (`!cmd` in SKILL.md) is held to the same rule.
    const shell = hooks.PreSkillShellCommand![0]!.hooks[0]! as HookCallback;
    expect(
      await shell(
        {
          ...base,
          hook_event_name: 'PreSkillShellCommand',
          tool_name: 'Bash',
          tool_input: { command: `cat ${HOME}/gizli-veri/a.md` },
          tool_use_id: 'u3',
          command_name: 'x',
          invoked_by: 'claude',
        } as never,
        'u3',
        { signal: new AbortController().signal },
      ),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });

  it('`STUDIO_SKILL_DENY_PATHS` replaces the default list', () => {
    expect(loadConfig({}).skillDenyPaths).toBeUndefined();
    expect(loadConfig({ STUDIO_SKILL_DENY_PATHS: ' ~/a/hesap.md , /b ,' }).skillDenyPaths).toEqual([
      '~/a/hesap.md',
      '/b',
    ]);
    expect(DEFAULT_SKILL_DENY_PATHS).toEqual([]);
  });
});

describe('K-331: the provider and the runtime', () => {
  it('skill mode gets the hooks; guards on (no skill mode) gets none, as before', () => {
    const skill = profileOptions({
      systemPrompt: 'S',
      tools: [],
      skillMode: { cwd: WS, mcpServers: {}, guard },
    });
    expect(Object.keys(skill.hooks!).sort()).toEqual([
      'PostToolUse', // K-345: credentials in tool output
      'PreSkillShellCommand',
      'PreToolUse',
    ]);
    expect(skill.permissionMode).toBe('bypassPermissions');
    const plain = profileOptions({ systemPrompt: 'S', tools: [], maxTurns: 5 });
    expect(plain.hooks).toBeUndefined();
    expect(plain.permissionMode).toBe('default');
  });

  const executor = agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['run.start', 'run.case', 'run.finish'],
    skills: ['form-validation', 'yalniz-skill'],
    capabilities: ['ui_testing'],
    tasks: ['ui_test'],
  });
  const onlySkill = skillMd('yalniz-skill', { extra: '  studio-mode: skill\n' });

  async function run(guards: 'off' | 'on') {
    const libraryDir = writeLibrary(
      { 'ui-test-expert': executor },
      { ...FIXTURE_SKILLS, 'yalniz-skill': onlySkill },
    );
    const built = await agentChat({
      libraryDir,
      config: { guards },
      skillModePlaywright: () => ({ command: 'true', args: [] }),
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
      },
    });
    let input: TurnInput | undefined;
    built.provider.script = async function* (given): AsyncGenerator<RuntimeEvent> {
      input = given;
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(built.app, 'Formu test et', { agentId: 'ui-test-expert' });
    return input!;
  }

  it('a skill-mode run carries the guard: default paths, its workspace and its pipes', async () => {
    const input = await run('off');
    const skill = input.profile!.skillMode!;
    expect(skill.guard!.paths).toEqual(DEFAULT_SKILL_DENY_PATHS);
    expect(skill.guard!.workspace).toBe(skill.cwd);
    expect(skill.guard!.pipes.map((p) => path.basename(p))).toEqual([
      '.playwright-secrets',
      '.playwright-secrets-mobil',
    ]);
    expect(input.profile!.systemPrompt).toContain('Kimlik dosyası');
    expect(input.profile!.systemPrompt).toContain('`yalniz-skill`');
  });

  it('guards on: no guard, and a skill-mode-only skill is not given to the run', async () => {
    expect(skillModeOnly(onlySkill)).toBe(true);
    expect(skillModeOnly(FIXTURE_SKILLS['form-validation']!)).toBe(false);
    const input = await run('on');
    expect(input.profile!.skillMode).toBeUndefined();
    expect(input.profile!.systemPrompt).not.toContain('yalniz-skill');
    expect(input.profile!.systemPrompt).toContain('form-validation');
  });
});
