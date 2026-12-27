/**
 * K-346: `bin/hindsight-ara` crashed with "require is not defined in ES module
 * scope" when the workspace sat under a package of type "module". The helper must run whatever
 * the nearest package.json says. A local stand-in answers the banks call; no keychain is read
 * (the K-342 variant of the helper).
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hindsightHelper, SKILL_KNOWLEDGE_PATH } from '../src/agents/skill-workspace.ts';

const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url?.startsWith(`${SKILL_KNOWLEDGE_PATH}/v1/default/banks`))
    res.end(JSON.stringify({ banks: [{ bank_id: 'jqs-synthetic' }, { bank_id: 'other' }] }));
  else res.writeHead(404).end('{}');
});
const root = mkdtempSync(path.join(tmpdir(), 'studio-k346-'));
let origin = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

const run = (
  type: 'module' | 'commonjs' | null,
): Promise<{ code: number; out: string; err: string }> => {
  const dir = path.join(root, type ?? 'none');
  mkdirSync(path.join(dir, 'ws', 'bin'), { recursive: true });
  if (type !== null) writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type }));
  const file = path.join(dir, 'ws', 'bin', 'hindsight-ara');
  writeFileSync(
    file,
    hindsightHelper('http://unused.invalid', 'jqs', { url: origin, token: 't' }),
    {
      mode: 0o700,
    },
  );
  return new Promise((resolve) =>
    execFile(
      process.execPath,
      [file, '--banks'],
      { cwd: path.join(dir, 'ws') },
      (error, out, err) =>
        resolve({ code: error === null ? 0 : Number(error.code ?? 1), out, err }),
    ),
  );
};

describe('K-346: bin/hindsight-ara under any package type', () => {
  it.each(['module', 'commonjs', null] as const)(
    'runs when the package type is %s',
    async (type) => {
      const result = await run(type);
      expect(result.err).not.toContain('require is not defined');
      expect(result.err).toBe('');
      expect(result.out.trim().split('\n')).toEqual(['jqs-synthetic', 'other']);
      expect(result.code).toBe(0);
    },
  );

  it('neither variant of the helper uses require', () => {
    expect(hindsightHelper('http://127.0.0.1:1', 'jqs')).not.toMatch(/\brequire\(/);
    expect(hindsightHelper('http://127.0.0.1:1', 'jqs')).toContain(
      "getBuiltinModule('node:child_process')",
    );
  });
});
