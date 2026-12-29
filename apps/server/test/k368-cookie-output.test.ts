/**
 * K-368: cookie values in a tool's output are masked before the model sees them (skill mode,
 * every tool) and in what is recorded; cookie NAMES stay, so a dump is still readable. A browser
 * session is a credential like a token (K-345). Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { credentialOutputHooks } from '../src/providers/output-mask.ts';
import { maskCookiePairs, maskCredentials, redactKeepLines } from '../src/providers/redact.ts';

const SID = 'synthSessionCookieValue0123456789';
const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const post = async (
  map: ReturnType<typeof credentialOutputHooks>,
  tool: string,
  toolInput: unknown,
  response: unknown,
): Promise<Array<{ hookSpecificOutput?: Record<string, unknown> }>> => {
  const outputs = [];
  for (const entry of map.PostToolUse ?? [])
    for (const hook of entry.hooks)
      outputs.push(
        await hook(
          {
            hook_event_name: 'PostToolUse',
            tool_name: tool,
            tool_use_id: 'x',
            tool_input: toolInput,
            tool_response: response,
          } as HookInput,
          'x',
          { signal: new AbortController().signal },
        ),
      );
  return outputs as Array<{ hookSpecificOutput?: Record<string, unknown> }>;
};

describe('K-368: maskCredentials and cookies', () => {
  it('masks the values of a Cookie header in the shapes a dump has; the names stay', () => {
    expect(
      maskCredentials(
        `cookie: source=direct; .AspNetCore.Session=${SID}; UserGuid=${GUID}; empty=`,
      ),
    ).toBe('cookie: source=***; .AspNetCore.Session=***; UserGuid=***; empty=');
    expect(maskCredentials(`  "Cookie": "sid=${SID}; theme=dark",\n  "accept": "*/*"`)).toBe(
      '  "Cookie": "sid=***; theme=***",\n  "accept": "*/*"',
    );
    expect(maskCredentials(`> Cookie: sid=${SID}\n> Accept: */*`)).toBe(
      '> Cookie: sid=***\n> Accept: */*',
    );
    expect(
      maskCredentials(`curl -H 'Cookie: sid=${SID}; a=b1234567' https://example.test/api`),
    ).toBe("curl -H 'Cookie: sid=***; a=***' https://example.test/api");
  });

  it('masks the value of Set-Cookie and keeps its attributes', () => {
    expect(
      maskCredentials(
        `set-cookie: sid=${SID}; Path=/; Domain=example.test; Max-Age=3600; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax`,
      ),
    ).toBe(
      'set-cookie: sid=***; Path=/; Domain=example.test; Max-Age=3600; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('masks a cookie handed to curl and the cookies of a stored browser state', () => {
    expect(maskCredentials(`curl -b 'sid=${SID}; a=b' https://example.test`)).toBe(
      "curl -b 'sid=***; a=***' https://example.test",
    );
    expect(maskCredentials(`curl --cookie "sid=${SID}" https://example.test`)).toBe(
      'curl --cookie "sid=***" https://example.test',
    );
    const state = {
      cookies: [
        {
          name: 'sid',
          value: SID,
          domain: '.example.test',
          path: '/',
          expires: -1,
          httpOnly: true,
        },
        { name: 'UserGuid', value: GUID, domain: 'example.test', path: '/' },
      ],
      origins: [],
    };
    for (const text of [JSON.stringify(state), JSON.stringify(state, null, 2)]) {
      const out = maskCredentials(text);
      expect(out).not.toContain(SID);
      expect(out).not.toContain(GUID);
      expect(
        JSON.parse(out).cookies.map((c: { name: string; value: string }) => [c.name, c.value]),
      ).toEqual([
        ['sid', '***'],
        ['UserGuid', '***'],
      ]);
    }
  });

  it('leaves what is not a cookie value as it is, and is stable when applied twice', () => {
    for (const text of [
      'headers: { cookie: req.headers.cookie }',
      'if (!document.cookie) return;',
      'curl -b cookies.txt -c cookies.txt https://example.test',
      '{"cookieConsent": true, "cookies": 3}',
      'Çerez: oturum çerezi yok',
      'cookie: sid=***; a=***',
      '{"name":"title","value":"İlan başlığı en az 10 karakter","required":true}',
      'set-cookie: sid=***; Path=/',
    ])
      expect(maskCredentials(text), text).toBe(text);
  });

  it('is applied to recorded output too', () => {
    expect(
      redactKeepLines(`accept: text/plain\ncookie: sid=${SID}; t=1\norigin: https://example.test`),
    ).toBe('accept: text/plain\ncookie: sid=***; t=***\norigin: https://example.test');
  });

  it('maskCookiePairs masks every name=value of a bare cookie string', () => {
    expect(maskCookiePairs(`"sid=${SID}; theme=dark; flag"`)).toBe('"sid=***; theme=***; flag"');
    expect(maskCookiePairs('() => document.cookie')).toBe('() => document.cookie');
  });
});

describe('K-368: the PostToolUse hook and cookies', () => {
  it('masks a network dump of the browser before the model sees it', async () => {
    const seen: Array<{ tool: string; strings: number }> = [];
    const hooks = credentialOutputHooks({ onMasked: (info) => seen.push(info) });
    const out = await post(hooks, 'mcp__playwright__browser_network_request', { index: 3 }, [
      {
        type: 'text',
        text: `### Result\naccept: text/plain\ncookie: source=direct; sid=${SID}; UserGuid=${GUID}\norigin: https://example.test`,
      },
    ]);
    expect(JSON.stringify(out)).not.toContain(SID);
    expect(JSON.stringify(out)).not.toContain(GUID);
    expect(JSON.stringify(out)).toContain('cookie: source=***; sid=***; UserGuid=***');
    expect(seen).toEqual([{ tool: 'mcp__playwright__browser_network_request', strings: 1 }]);
  });

  it('a call that reads the cookies (document.cookie, context.cookies, storageState) gets names only', async () => {
    const hooks = credentialOutputHooks();
    for (const [tool, input] of [
      ['mcp__playwright__browser_evaluate', { function: '() => document.cookie' }],
      [
        'mcp__playwright__browser_run_code',
        {
          code: 'async (page) => (await page.context().cookies()).map(c => c.name + "=" + c.value).join("; ")',
        },
      ],
      [
        'Bash',
        {
          command:
            "node -e \"console.log(require('./out/state.json').cookies.map(c=>c.name+'='+c.value).join('; '))\"",
        },
      ],
    ] as const) {
      const out = await post(hooks, tool, input, [
        { type: 'text', text: `### Result\n"sid=${SID}; UserGuid=${GUID}; theme=dark"` },
      ]);
      expect(JSON.stringify(out), tool).not.toContain(SID);
      expect(JSON.stringify(out), tool).not.toContain(GUID);
      expect(JSON.stringify(out), tool).toContain('sid=***; UserGuid=***; theme=***');
    }
    // Any other call's "a=b" text is not a cookie.
    expect(
      await post(
        hooks,
        'mcp__playwright__browser_evaluate',
        { function: '() => location.search' },
        [{ type: 'text', text: '### Result\n"?advertId=12345678&tab=2"' }],
      ),
    ).toEqual([{}]);
  });
});
