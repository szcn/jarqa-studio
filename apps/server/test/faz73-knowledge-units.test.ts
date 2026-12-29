/** FAZ 7.3 knowledge: pure parts (masking, front matter, globs, profile, estimate, client). */
import { describe, expect, it } from 'vitest';
import { knowledgeSiteId } from '../src/knowledge/adapter.ts';
import { estimateCost, MEASURED, shortCost } from '../src/knowledge/estimate.ts';
import { excludedName, globToRegExp, matchesAny } from '../src/knowledge/files.ts';
import { HindsightClient, KnowledgeServiceError } from '../src/knowledge/hindsight.ts';
import { isRestricted, splitFrontMatter } from '../src/knowledge/markdown.ts';
import { CODE_EXTENSIONS } from '../src/knowledge/codegen.ts';
import { DETAIL_EXTENSIONS } from '../src/knowledge/codegen-detail.ts';
import { sanitizeJiraText } from '../src/jira/text.ts';
import {
  CITATION_EXTENSIONS,
  prepareForKnowledge,
  restoreCitationLines,
  switchesOf,
} from '../src/knowledge/mask.ts';
import { retainedHash } from '../src/knowledge/metadata.ts';
import { parseProfileLines, profileStatus, ProfileWatch } from '../src/knowledge/profile.ts';

describe('ingest masking (K-187)', () => {
  const DOC =
    '# Favoriler\n\n| alan | değer |\n| --- | --- |\n| api_key | sk-proj-' +
    'x'.repeat(30) +
    ' |\n\nDestek: ali@ornek.com, 0532 123 45 67\n\n```\ncurl -H "Authorization: Bearer abcdefghijk"\n```\n';

  it('default: sent as it is, secrets and personal data found and counted', () => {
    const out = prepareForKnowledge(DOC, switchesOf({}));
    expect(out.text).toBe(DOC.trim());
    expect(out.found.secrets).toBeGreaterThanOrEqual(2);
    expect(out.found.personal).toBe(2);
    expect(out.applied).toEqual({ secrets: false, personal: false });
    expect(out.secretHeavy).toBe(false);
  });

  it('maskSecrets: secrets masked, personal data kept; Markdown structure kept', () => {
    const out = prepareForKnowledge(DOC, { secrets: true, personal: false });
    expect(out.text).toContain('| alan | değer |');
    expect(out.text).toContain('```');
    expect(out.text).not.toContain('sk-proj-');
    expect(out.text).not.toContain('abcdefghijk');
    expect(out.text).toContain('ali@ornek.com');
    expect(out.text).toContain('0532 123 45 67');
  });

  it('maskPersonalData: personal data masked, secrets kept; both: everything', () => {
    const personal = prepareForKnowledge(DOC, { secrets: false, personal: true });
    expect(personal.text).not.toContain('ali@ornek.com');
    expect(personal.text).toContain('[maskeli:telefon]');
    expect(personal.text).toContain('sk-proj-');
    const both = prepareForKnowledge(DOC, { secrets: true, personal: true });
    expect(both.text).not.toMatch(/sk-proj-|ali@ornek|0532 123/);
  });

  describe('the line numbers of a code citation are not a secret', () => {
    const TOKEN = 'ghp_' + 'q'.repeat(36);
    const CITED = [
      '## Kurallar',
      '',
      '1. Anahtar süresi dolmuşsa hata döner. (TicketPhoneTokenService.cs:72-77)',
      '2. `TicketPhoneTokenDto.cs:5`, **ITicketPhoneTokenService.cs:6** | (Auth/TokenService.ts:10–12; parça 02).',
      '3. Parola kuralı (PasswordHelper.cs:10 - 20) ve anahtar (ApiKey.cs:33).',
      '4. Sıradan dosya (TicketService.cs:120).',
      `5. token: ${TOKEN} (TokenClient.cs:8)`,
      '6. password: Hunter2-Xy9 ve secret=qwertyuiop12',
      '7. authToken = "zzSECRETzz9" (TokenStore.cs:44)',
      '8. Token.cs:abcSECRETdef sonra (Token.cs:12)',
      '9. pin: 123456, secrets.yaml:1234, Token.cs:123456, Token.cs:5/abcdef',
    ].join('\n');

    it('citations keep their lines; real tokens and passwords are still masked', () => {
      const out = prepareForKnowledge(CITED, { secrets: true, personal: false });
      for (const kept of [
        '(TicketPhoneTokenService.cs:72-77)',
        '`TicketPhoneTokenDto.cs:5`',
        '**ITicketPhoneTokenService.cs:6** |',
        '(Auth/TokenService.ts:10–12; parça 02)',
        '(PasswordHelper.cs:10 - 20)',
        '(ApiKey.cs:33)',
        '(TicketService.cs:120)',
        '(TokenClient.cs:8)',
        '(TokenStore.cs:44)',
        '(Token.cs:12)',
      ])
        expect(out.text).toContain(kept);
      // The secrets themselves: every one is still masked.
      for (const secret of [TOKEN, 'Hunter2-Xy9', 'qwertyuiop12', 'zzSECRETzz9', 'abcSECRETdef'])
        expect(out.text).not.toContain(secret);
      expect(out.text).toContain('token: ••••••');
      expect(out.text).toContain('password: ••••••');
      expect(out.text).toContain('authToken = "••••••"');
      expect(out.text).toContain('Token.cs:•••••• sonra');
      // Not a citation: no code file, more than 5 digits, or more than line numbers was masked.
      expect(out.text).toContain('pin: ••••••');
      expect(out.text).toContain('secrets.yaml:••••••');
      expect(out.text).not.toContain('Token.cs:123456');
      expect(out.text).not.toContain('abcdef');
      // Only real secrets are counted.
      expect(out.found.secrets).toBe(9);
    });

    it('differs from the cleaner alone only by line numbers put back in place of a mask', () => {
      const cleaner = sanitizeJiraText(CITED, 96_000, { personalData: false }).text;
      const out = prepareForKnowledge(CITED, { secrets: true, personal: false }).text;
      expect(out).not.toBe(cleaner);
      // Walk both: wherever they differ, the cleaner has a mask and the result has line numbers.
      const pieces = cleaner.split('••••••');
      let rest = out;
      const restored: string[] = [];
      for (const [i, piece] of pieces.entries()) {
        expect(rest.startsWith(piece)).toBe(true);
        rest = rest.slice(piece.length);
        if (i === pieces.length - 1) break;
        if (rest.startsWith('••••••')) rest = rest.slice(6);
        else {
          const next = pieces[i + 1]!;
          const end = next === '' ? rest.search(/[^0-9\s–`*_.|-]/) : rest.indexOf(next);
          restored.push(rest.slice(0, end));
          rest = rest.slice(end);
        }
      }
      expect(rest).toBe('');
      // Nine of the ten citations name a file the cleaner takes for a key (not `TicketService.cs`).
      expect(restored.length).toBe(9);
      for (const value of restored)
        expect(value).toMatch(/^\d{1,5}(\s*[-–]\s*\d{1,5})?[`*_.|]{0,3}$/);
    });

    it('nothing is restored when the text around a masked value is not the citation', () => {
      // The same file name with a secret value, and no citation of it anywhere.
      const text = 'Token.cs:hunter2secret ve PasswordHelper.cs:Parola123x';
      expect(restoreCitationLines(text, sanitizeJiraText(text, 9000).text)).toBe(
        sanitizeJiraText(text, 9000).text,
      );
      // A citation in the original whose place in the masked text carries other text.
      expect(restoreCitationLines('x (Token.cs:12) y', 'başka (Token.cs:••••••) y')).toBe(
        'başka (Token.cs:••••••) y',
      );
      expect(restoreCitationLines('x (Token.cs:12) y', 'x (Token.cs:••••••) z')).toBe(
        'x (Token.cs:••••••) z',
      );
      expect(restoreCitationLines('x (Token.cs:12) y', 'x (Token.cs:••••••) y')).toBe(
        'x (Token.cs:12) y',
      );
    });

    it('covers the extensions the code generator writes documents from', () => {
      for (const ext of [...CODE_EXTENSIONS, ...DETAIL_EXTENSIONS])
        expect(CITATION_EXTENSIONS).toContain(ext.slice(1));
      // Data and configuration formats are not citations: `name: value` there may be a secret.
      for (const ext of ['json', 'yaml', 'yml', 'env', 'properties', 'config', 'xml', 'toml'])
        expect(CITATION_EXTENSIONS).not.toContain(ext);
    });

    it('maskSecrets off: the text is not touched', () => {
      expect(prepareForKnowledge(CITED, switchesOf({})).text).toBe(CITED);
    });
  });

  it('hidden characters always go', () => {
    expect(prepareForKnowledge('# A\u200b\u202e\n\nmetin', switchesOf({})).text).toBe(
      '# A\n\nmetin',
    );
  });

  it('a document that is mostly secrets is secret-heavy whatever the switches', () => {
    const store = 'password: a1b2c3d4e5\ntoken: ghp_' + 'z'.repeat(36) + '\nsecret=qwertyuiop\n';
    expect(prepareForKnowledge(store, switchesOf({})).secretHeavy).toBe(true);
    expect(prepareForKnowledge('# DB\n\npassword: hunter2-x', switchesOf({})).secretHeavy).toBe(
      true,
    );
    const long = `# Favoriler\n\n${'Kullanıcı favori listesini sıralayabilir. '.repeat(10)}\npassword: x1y2z3w4\n`;
    expect(prepareForKnowledge(long, switchesOf({})).secretHeavy).toBe(false);
  });
});

describe('markdown front matter', () => {
  it('splits YAML front matter; aliases are off; a non-mapping is invalid', () => {
    expect(splitFrontMatter('---\ntitle: A\n---\n# B\n')).toEqual({
      data: { title: 'A' },
      body: '# B\n',
      invalid: false,
    });
    expect(splitFrontMatter('# Yok\n').data).toBeNull();
    expect(splitFrontMatter('---\n- a\n---\nx').invalid).toBe(true);
    expect(splitFrontMatter('---\ntitle: [x\n---\nx').invalid).toBe(true);
    expect(splitFrontMatter('---\ntitle: x\n').invalid).toBe(true);
    const bomb = '---\na: &a [x, x]\nb: [*a, *a]\n---\nx';
    expect(splitFrontMatter(bomb).invalid).toBe(true);
  });

  it('restricted markers', () => {
    expect(isRestricted({ access: 'Restricted' })).toBe(true);
    expect(isRestricted({ confidential: true })).toBe(true);
    expect(isRestricted({ knowledge: false })).toBe(true);
    expect(isRestricted({ access: 'public' })).toBe(false);
    expect(isRestricted(null)).toBe(false);
  });
});

describe('directory rules', () => {
  it('globs: *, **, ?, and segment patterns', () => {
    expect(globToRegExp('**/*.md').test('a/b/c.md')).toBe(true);
    expect(globToRegExp('**/*.md').test('c.md')).toBe(true);
    expect(globToRegExp('kb/*.md').test('kb/a/b.md')).toBe(false);
    expect(matchesAny('portal/_build/x.md', ['_build'])).toBe(true);
    expect(matchesAny('portal/kb/x.md', ['_build', '_archive'])).toBe(false);
    expect(matchesAny('portal/specs/QA-1/a.md', ['portal/specs'])).toBe(true);
    expect(matchesAny('a.md', ['?.md'])).toBe(true);
  });

  it('excluded names: env and credential-like, not documentation about them', () => {
    for (const name of [
      '.env',
      '.env.local',
      'prod.env',
      'secrets.md',
      'db-credentials.yaml',
      'api-keys.txt',
      'id_rsa',
      'server.pem',
      '.npmrc',
    ])
      expect(excludedName(name), name).not.toBeNull();
    for (const name of ['password-policy.md', 'token-refresh.md', 'kurallar.md', 'environment.md'])
      expect(excludedName(name), name).toBeNull();
  });
});

describe('LLM profile', () => {
  it('reads exactly one JARQA_LLM_PROFILE line', () => {
    expect(parseProfileLines('JARQA_LLM_PROFILE=local\n')).toBe('local');
    expect(parseProfileLines('JARQA_LLM_PROFILE=subscription\n')).toBe('subscription');
    expect(parseProfileLines('')).toBe('unknown');
    expect(parseProfileLines('JARQA_LLM_PROFILE=hybrid\n')).toBe('unknown');
    expect(parseProfileLines('JARQA_LLM_PROFILE=local\nJARQA_LLM_PROFILE=local\n')).toBe('unknown');
  });

  it('verified only when declared and observed agree', () => {
    const at = '2026-12-20T00:00:00.000Z';
    expect(profileStatus('local', 'local', at)).toMatchObject({ active: 'local', verified: true });
    expect(profileStatus(null, 'local', at)).toMatchObject({ active: 'local', verified: false });
    expect(profileStatus('local', 'subscription', at)).toMatchObject({
      active: 'subscription',
      verified: false,
      mismatch: true,
    });
    expect(profileStatus('local', 'unknown', at)).toMatchObject({
      active: 'unknown',
      verified: false,
    });
  });

  it('local_only is allowed only on a fresh verified local reading; a probe error is unknown', async () => {
    let observed: 'local' | 'subscription' = 'local';
    let fail = false;
    const watch = new ProfileWatch({
      probe: {
        observe: async () => {
          if (fail) throw new Error('docker gone');
          return observed;
        },
      },
      declared: () => 'local',
    });
    expect(await watch.allows('local_only')).toBe(true);
    observed = 'subscription';
    expect(await watch.allows('local_only')).toBe(false);
    expect(await watch.allows('external_model_allowed')).toBe(true);
    observed = 'local';
    fail = true;
    expect(await watch.allows('local_only')).toBe(false);
  });
});

describe('estimate and ids', () => {
  it('uses the measured numbers', () => {
    const sub = estimateCost('subscription', 10);
    expect(sub).toMatchObject({
      subscriptionCalls: 17,
      localMinutes: null,
      subscriptionDailyCap: 300,
    });
    expect(shortCost(sub)).toEqual({ kind: 'subscription', calls: 17 });
    const local = estimateCost('local', 10);
    expect(local.localMinutes).toBeCloseTo((10 * MEASURED.localSecondsPerDoc) / 60, 1);
    expect(shortCost(local)).toEqual({
      kind: 'local',
      durationMs: Math.round(local.localMinutes! * 60_000),
    });
    expect(shortCost(estimateCost('unknown', 10))).toBeNull();
    expect(shortCost(estimateCost('local', 0))).toBeNull();
  });

  it('site id: stable, short, no host name', () => {
    const id = knowledgeSiteId('https://Firma.atlassian.net/wiki/spaces/X');
    expect(id).toMatch(/^s[0-9a-f]{8}$/);
    expect(knowledgeSiteId('https://firma.atlassian.net')).toBe(id);
    expect(id).not.toContain('firma');
  });

  it('retained hash ignores updated_at only', () => {
    const base = { title: 'A', area: 'qa_standards' };
    expect(retainedHash('x', { ...base, updated_at: '1' })).toBe(
      retainedHash('x', { ...base, updated_at: '2' }),
    );
    expect(retainedHash('x', base)).not.toBe(retainedHash('y', base));
    expect(retainedHash('x', base)).not.toBe(retainedHash('x', { ...base, title: 'B' }));
  });
});

describe('Hindsight client', () => {
  it('loopback only', () => {
    const apiKey = async () => 'k';
    expect(() => new HindsightClient({ url: 'http://10.0.0.5:8928', apiKey })).toThrow(/loopback/);
    expect(() => new HindsightClient({ url: 'http://127.0.0.1:8928', apiKey })).not.toThrow();
  });

  it('maps statuses to codes; never puts the body or the key in the error', async () => {
    expect(HindsightClient.errorFor(503)).toMatchObject({
      code: 'knowledge_unavailable',
      transient: true,
    });
    expect(HindsightClient.errorFor(429)).toMatchObject({
      code: 'knowledge_rate_limited',
      transient: true,
    });
    expect(HindsightClient.errorFor(401)).toMatchObject({
      code: 'knowledge_auth',
      transient: false,
    });
    expect(HindsightClient.errorFor(422)).toMatchObject({
      code: 'knowledge_rejected',
      transient: false,
    });
    const client = new HindsightClient({
      url: 'http://127.0.0.1:8928',
      apiKey: async () => 'gizli-anahtar-123',
      fetch: async () => new Response('{"detail":"Favoriler gizli metin"}', { status: 422 }),
    });
    const err = await client.retain('b', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KnowledgeServiceError);
    expect(String((err as Error).message)).not.toMatch(/Favoriler|gizli-anahtar/);
  });

  it('a rotated key is read again once after a 401', async () => {
    let keys = 0;
    const seen: string[] = [];
    const client = new HindsightClient({
      url: 'http://127.0.0.1:8928',
      apiKey: async () => `key-${(keys += 1)}`,
      fetch: async (_url, init) => {
        const auth = (init.headers as Record<string, string>).authorization!;
        seen.push(auth);
        return auth === 'Bearer key-2'
          ? new Response('{"items":[],"total":0,"limit":1,"offset":0}', { status: 200 })
          : new Response('{}', { status: 401 });
      },
    });
    await expect(client.listDocuments('b')).resolves.toMatchObject({ items: [] });
    expect(seen).toEqual(['Bearer key-1', 'Bearer key-2']);
  });
});
