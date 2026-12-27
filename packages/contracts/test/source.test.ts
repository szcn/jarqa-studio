import { describe, expect, it } from 'vitest';
import { JiraSourceDocument, SourceContentPolicy, SourceKind, SourceRef } from '../src/index.ts';

describe('SourceRef (FAZ 7.1 §6, K-160)', () => {
  const ref = {
    kind: 'jira',
    id: 'jira:ornek.atlassian.net:10042',
    title: 'MOB-1 · Giriş',
    uri: 'https://ornek.atlassian.net/browse/MOB-1',
    revision: 'a'.repeat(64),
    retrievedAt: '2026-12-20T10:00:00.000Z',
  };

  it('ortak türler ve en küçük biçim', () => {
    expect(SourceKind.options).toEqual([
      'jira',
      'confluence',
      'code',
      'markdown',
      'run',
      'evidence',
      'knowledge',
    ]);
    expect(SourceRef.parse(ref)).toEqual(ref);
    expect(
      SourceRef.parse({ kind: 'run', id: 'r-1', retrievedAt: '2026-12-20T10:00:00.000Z' }),
    ).toEqual({ kind: 'run', id: 'r-1', retrievedAt: '2026-12-20T10:00:00.000Z' });
    expect(SourceContentPolicy.options).toEqual(['external_model_allowed', 'local_only']);
  });

  it('bağlantı yalnız http(s); kimlik, zaman ve tür zorunlu', () => {
    for (const uri of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://a.b/c', 'yok'])
      expect(SourceRef.safeParse({ ...ref, uri }).success, uri).toBe(false);
    expect(SourceRef.safeParse({ ...ref, id: '' }).success).toBe(false);
    expect(SourceRef.safeParse({ ...ref, kind: 'slack' }).success).toBe(false);
    expect(SourceRef.safeParse({ ...ref, retrievedAt: 'dün' }).success).toBe(false);
    expect(SourceRef.safeParse({ ...ref, title: 'x'.repeat(301) }).success).toBe(false);
  });

  it('Jira kaynak belgesinde eklemeli ve isteğe bağlı', () => {
    expect(JiraSourceDocument.shape.ref.safeParse(undefined).success).toBe(true);
    expect(JiraSourceDocument.shape.ref.safeParse(ref).success).toBe(true);
  });
});
