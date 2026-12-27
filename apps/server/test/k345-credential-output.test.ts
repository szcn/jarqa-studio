/**
 * K-345: session credentials in a tool's output are masked before the model sees them (skill
 * mode, every tool) and in what is recorded. Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { credentialOutputHooks, maskCredentialStrings } from '../src/providers/output-mask.ts';
import { maskCredentials, redactKeepLines } from '../src/providers/redact.ts';
import { vaultInputHooks, vaultInputRewrites } from '../src/providers/vault-input.ts';

const JWT_VALUE =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMtYWRtaW4ifQ.c3ludGhldGljLXNpZ25hdHVyZQ';
const OPAQUE = 'synthOpaqueTokenValue0123456789abcdef';

const post = async (
  map: ReturnType<typeof credentialOutputHooks>,
  tool: string,
  response: unknown,
): Promise<Array<{ hookSpecificOutput?: Record<string, unknown> }>> => {
  const outputs = [];
  for (const entry of map.PostToolUse ?? []) {
    if (entry.matcher !== undefined && !new RegExp(entry.matcher).test(tool)) continue;
    for (const hook of entry.hooks)
      outputs.push(
        await hook(
          {
            hook_event_name: 'PostToolUse',
            tool_name: tool,
            tool_use_id: 'x',
            tool_input: {},
            tool_response: response,
          } as HookInput,
          'x',
          { signal: new AbortController().signal },
        ),
      );
  }
  return outputs as Array<{ hookSpecificOutput?: Record<string, unknown> }>;
};

describe('K-345: maskCredentials', () => {
  it('masks the shapes a network dump carries', () => {
    for (const text of [
      `authorization: Bearer ${JWT_VALUE}`,
      `  "Authorization": "Bearer ${OPAQUE}"`,
      `Authorization: ${OPAQUE}`,
      `Authorization: Token ${OPAQUE}`,
      `x-auth-token: ${OPAQUE}`,
      `{"accessToken":"${OPAQUE}","expiresIn":900}`,
      `{"access_token": "${OPAQUE}", "refresh_token": "${OPAQUE}x"}`,
      `{'idToken': '${JWT_VALUE}'}`,
      `GET https://example.test/cb?access_token=${OPAQUE}&state=1`,
      `cookie-less call, token in body: ${JWT_VALUE}`,
    ]) {
      const out = maskCredentials(text);
      expect(out, text).not.toContain(OPAQUE);
      expect(out, text).not.toContain(JWT_VALUE);
      expect(out, text).toContain('***');
    }
    expect(maskCredentials(`{"accessToken":"${OPAQUE}","expiresIn":900}`)).toBe(
      '{"accessToken":"***","expiresIn":900}',
    );
    expect(maskCredentials(`GET /cb?access_token=${OPAQUE}&state=1`)).toBe(
      'GET /cb?access_token=***&state=1',
    );
  });

  it('leaves what the agent must still read as it is', () => {
    for (const text of [
      'const token = jwt.sign(payload, key, { expiresIn: "15m" });',
      'if (!req.headers.authorization) return res.status(401).end();',
      'headers: { Authorization: `Bearer ${token}` }',
      'parola: {{secret:ADMIN_PASSWORD}} · kullanıcı: qa.admin@example.test',
      '{"token": null, "hasToken": true, "tokenCount": 3}',
      '{"csrfToken":"short"}',
      'Kart 4111 1111 1111 1111 ile ödeme, /Users/someone/project/file.ts',
      '401 Unauthorized: Authorization header missing',
      'authorization: ***',
      '{"accessToken":"***"}',
    ])
      expect(maskCredentials(text), text).toBe(text);
  });

  it('is applied to recorded output too, with the compound field names', () => {
    const out = redactKeepLines(`{"accessToken":"${OPAQUE}"}\nnext line`);
    expect(out).toBe('{"accessToken":"***"}\nnext line');
  });
});

describe('K-345: the PostToolUse hook', () => {
  it('rewrites the output of any tool, strings at any depth, and reports counts only', async () => {
    const seen: Array<{ tool: string; strings: number }> = [];
    const hooks = credentialOutputHooks({ onMasked: (info) => seen.push(info) });
    const bash = await post(hooks, 'Bash', {
      stdout: `< HTTP/1.1 200\n{"accessToken":"${OPAQUE}"}`,
      stderr: `> authorization: Bearer ${JWT_VALUE}`,
      interrupted: false,
    });
    expect(bash).toHaveLength(1);
    const updated = bash[0]!.hookSpecificOutput!;
    expect(updated.updatedToolOutput).toEqual({
      stdout: '< HTTP/1.1 200\n{"accessToken":"***"}',
      stderr: '> authorization: Bearer ***',
      interrupted: false,
    });
    expect(updated.updatedMCPToolOutput).toEqual(updated.updatedToolOutput);
    const mcp = await post(hooks, 'mcp__playwright__browser_network_requests', [
      { type: 'text', text: `[GET] /api/me => [200]\n  authorization: Bearer ${OPAQUE}` },
    ]);
    expect(JSON.stringify(mcp)).not.toContain(OPAQUE);
    expect(seen).toEqual([
      { tool: 'Bash', strings: 2 },
      { tool: 'mcp__playwright__browser_network_requests', strings: 1 },
    ]);
    expect(JSON.stringify(seen)).not.toContain(OPAQUE);
  });

  it('returns nothing when there is nothing to mask (no identity rewrite)', async () => {
    const hooks = credentialOutputHooks();
    expect(await post(hooks, 'Read', { file: { content: 'const token = sign(x);' } })).toEqual([
      {},
    ]);
    expect(maskCredentialStrings({ a: 1, b: [null, true] }).strings).toBe(0);
  });

  it('leaves a tool the vault hook rewrites to that hook, which masks both', async () => {
    const PASSWORD = 'Synth-Phone-Pass-6620';
    const vault = {
      names: ['mobile'],
      allows: () => true,
      vaultInput: (_server: string, tool: string) => tool === 'type_keys',
      resolve: (text: string) => ({ text }),
      mask: (text: string) => text.split(PASSWORD).join('{{secret:pw}}'),
    };
    expect(vaultInputRewrites(vault, 'mcp__mobile__type_keys')).toBe(true);
    expect(vaultInputRewrites(vault, 'mcp__mobile__screenshot')).toBe(false);
    expect(vaultInputRewrites(vault, 'Bash')).toBe(false);
    const ours = credentialOutputHooks({
      rewrittenElsewhere: (name) => vaultInputRewrites(vault, name),
    });
    const response = [{ type: 'text', text: `typed ${PASSWORD}; session Bearer ${OPAQUE}` }];
    expect(await post(ours, 'mcp__mobile__type_keys', response)).toEqual([{}]);
    const theirs = await post(vaultInputHooks(vault), 'mcp__mobile__type_keys', response);
    expect(theirs[0]!.hookSpecificOutput!.updatedToolOutput).toEqual([
      { type: 'text', text: 'typed {{secret:pw}}; session Bearer ***' },
    ]);
    // a tool of the same server that is not a vault tool: ours
    const other = await post(ours, 'mcp__mobile__screenshot', response);
    expect(JSON.stringify(other)).not.toContain(OPAQUE);
  });
});
