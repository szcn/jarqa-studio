/**
 * K-347: the work item's key and module are added to a specialist's own knowledge
 * search (pure functions, the Jira source, `bin/hindsight-ara` as a real node process against a
 * local stand-in), and skill mode asks company knowledge alone for the manager's documents.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContextContributors } from '../src/agents/context-contributors.ts';
import type { ContextRequest } from '../src/agents/context-contributors.ts';
import { skillModeTools } from '../src/agents/runtime.ts';
import { hindsightHelper, SKILL_KNOWLEDGE_PATH } from '../src/agents/skill-workspace.ts';
import {
  anchoredQuery,
  anchorTerms,
  issueKeyIn,
  jiraSearchAnchor,
} from '../src/knowledge/anchor.ts';

describe('K-347: the anchor (pure)', () => {
  it('finds the first Jira key of a task text', () => {
    expect(issueKeyIn('QA-6964 işini test et (bkz. QA-12)')).toBe('QA-6964');
    expect(issueKeyIn('favori sınırını sına')).toBeNull();
    expect(issueKeyIn('utf-8 ve x-1 anahtar değildir')).toBeNull();
  });

  it('terms are one line, bounded and distinct', () => {
    expect(anchorTerms({ issueKey: 'QA-12', module: '  Sonuç\n Kodları ' })).toEqual([
      'QA-12',
      'Sonuç Kodları',
    ]);
    expect(anchorTerms({ issueKey: 'QA-12', module: 'qa-12' })).toEqual(['QA-12']);
    expect(anchorTerms({ issueKey: null, module: null })).toEqual([]);
    expect(anchorTerms({ issueKey: null, module: 'x'.repeat(200) })[0]).toHaveLength(80);
  });

  it('adds only what the question does not name, and never cuts the question', () => {
    expect(anchoredQuery('yetki matrisi', ['QA-12', 'Sonuç Kodları'])).toEqual({
      query: 'yetki matrisi QA-12 Sonuç Kodları',
      added: ['QA-12', 'Sonuç Kodları'],
    });
    // Turkish case folding: "SONUÇ KODLARI" names the module already.
    expect(anchoredQuery('qa-12 SONUÇ KODLARI yetkisi', ['QA-12', 'Sonuç Kodları']).added).toEqual(
      [],
    );
    const long = 'a'.repeat(495);
    expect(anchoredQuery(long, ['QA-12', 'Sonuç Kodları'])).toEqual({ query: long, added: [] });
  });

  it('the Jira source: key always, the component only under an open content policy', () => {
    const jira = (policy: 'external_model_allowed' | 'local_only', focus = true) => ({
      context: () => ({
        focus: focus ? { connectionId: 'c1', issueKey: 'QA-12' } : null,
        read: { issue: { components: ['Sonuç Kodları', 'Diğer'] } },
      }),
      contentPolicy: () => policy,
    });
    expect(jiraSearchAnchor(jira('external_model_allowed'), 'conv')).toEqual({
      issueKey: 'QA-12',
      module: 'Sonuç Kodları',
    });
    expect(jiraSearchAnchor(jira('local_only'), 'conv')).toEqual({
      issueKey: 'QA-12',
      module: null,
    });
    expect(jiraSearchAnchor(jira('local_only', false), 'conv')).toBeNull();
    const failing = {
      context: () => {
        throw new Error('no conversation');
      },
      contentPolicy: () => 'local_only' as const,
    };
    expect(jiraSearchAnchor(failing, 'conv')).toBeNull();
  });
});

describe('K-347: bin/hindsight-ara adds the anchor to the question', () => {
  const queries: string[] = [];
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith(`${SKILL_KNOWLEDGE_PATH}/v1/default/banks?`)) {
      res.end(JSON.stringify({ banks: [{ bank_id: 'jqs-synthetic' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      queries.push(String((JSON.parse(body) as { query?: unknown }).query));
      res.end(JSON.stringify({ results: [{ text: 'sentetik olgu' }] }));
    });
  });
  const root = mkdtempSync(path.join(tmpdir(), 'studio-k347-'));
  let file = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    mkdirSync(path.join(root, 'bin'), { recursive: true });
    file = path.join(root, 'bin', 'hindsight-ara');
    writeFileSync(
      file,
      hindsightHelper('http://unused.invalid', 'jqs', { url: origin, token: 't' }, [
        'QA-12',
        'Sonuç Kodları',
      ]),
      { mode: 0o700 },
    );
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const run = (args: string[]): Promise<{ out: string; err: string }> =>
    new Promise((resolve) =>
      execFile(process.execPath, [file, ...args], { cwd: root }, (_error, out, err) =>
        resolve({ out, err }),
      ),
    );

  it('appends the missing terms and says so on stderr', async () => {
    const result = await run(['yetki matrisi']);
    expect(queries.at(-1)).toBe('yetki matrisi QA-12 Sonuç Kodları');
    expect(result.err).toContain('sorguya eklendi: QA-12, Sonuç Kodları');
    expect(result.out).toContain('sentetik olgu');
  });

  it('adds nothing the question names, and nothing with --ham', async () => {
    const named = await run(['qa-12 sonuç kodları yetkisi']);
    expect(queries.at(-1)).toBe('qa-12 sonuç kodları yetkisi');
    expect(named.err).toBe('');
    const raw = await run(['--ham', 'yetki matrisi']);
    expect(queries.at(-1)).toBe('yetki matrisi');
    expect(raw.err).toBe('');
  });

  it('a helper without an anchor asks as written', () => {
    expect(hindsightHelper('http://127.0.0.1:1', 'jqs')).toContain('const ANCHOR = [];');
  });
});

describe('K-347: skill mode asks company knowledge alone', () => {
  it('assemble(only) leaves the other contributors uncalled', async () => {
    const contributors = new ContextContributors();
    const called: string[] = [];
    for (const id of ['company-knowledge', 'other-source'])
      contributors.register({
        id,
        contribute: async () => {
          called.push(id);
          return [
            { title: id, text: id, sources: [], contentPolicy: 'external_model_allowed' as const },
          ];
        },
      });
    const request: ContextRequest = {
      runId: 'r1',
      agentId: 'ui-test-expert',
      conversationId: null,
      taskType: 'ui_test',
      task: 'sına',
      depth: 1,
      providerKind: 'claude-local',
      externalModel: true,
      briefingDocuments: true,
    };
    const only = await contributors.assemble(request, new AbortController().signal, [
      'company-knowledge',
    ]);
    expect(called).toEqual(['company-knowledge']);
    expect(only.blocks.map((b) => b.contributorId)).toEqual(['company-knowledge']);
    const all = await contributors.assemble(request, new AbortController().signal);
    expect(all.blocks.map((b) => b.contributorId)).toEqual(['company-knowledge', 'other-source']);
  });

  it('a skill-mode executor keeps knowledge.source when its definition lists it', () => {
    expect(skillModeTools(['knowledge.recall', 'knowledge.source'])).toContain('knowledge.source');
    expect(skillModeTools(['run.case'])).not.toContain('knowledge.source');
  });
});
