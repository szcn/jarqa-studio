/**
 * TEST ONLY: a small SYNTHETIC "favorites-service" git repository (no company code). Written into a
 * temp directory and committed with an isolated git configuration.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const FIXTURE_SECRET = 'SyntheticOnly-Pa55w0rd-42';

export const REPO_FILES: Record<string, string> = {
  'README.md': '# favorites-service\n\nSENTETİK favoriler servisi.\n',
  'package.json': JSON.stringify(
    { name: 'favorites-service', version: '2.4.0', dependencies: { express: '^4', zod: '^3' } },
    null,
    2,
  ),
  'openapi.yaml': `openapi: 3.0.3
info: { title: Favorites API, version: 2.4.0 }
servers: [{ url: 'https://favorites.internal.example.test' }]
paths:
  /favorites/{advertId}:
    post:
      summary: İlanı favorilere ekler
      parameters:
        - { name: advertId, in: path, required: true, schema: { type: integer, minimum: 1 } }
      responses:
        '201': { description: Eklendi }
        '409': { description: İlan zaten favorilerde }
        '422': { description: Favori sınırına (500) ulaşıldı }
`,
  'docs/architecture.md':
    '---\ntitle: Mimari\ndomain: favoriler\nknowledge_area: architecture\n---\n# Mimari\n\nPostgreSQL.\n',
  'docs/internal.md': '---\naccess: restricted\n---\n# İç\n\nkısıtlı\n',
  'tests/favorites.feature':
    'Feature: Favoriler\n\n  Scenario: Favori sınırı\n    Given 500 favori\n    When 501. eklenir\n    Then uyarı görünür\n',
  'src/domain/favorites-service.ts': `export class FavoritesService {
  async add(userId: number, advertId: number) {
    // Rule: a user has at most 500 favorites.
    const count = await this.repo.count(userId);
    if (count >= 500) throw new FavoriteLimitExceeded(500);
    return this.repo.insert(userId, advertId);
  }
}
`,
  'src/domain/validation.ts': `import { z } from 'zod';
export const advertIdParam = z.coerce.number().int().positive();
`,
  'src/domain/errors.ts': `export class FavoriteLimitExceeded extends Error {
  status = 422;
}
`,
  'src/config.ts': `export const dbPassword = process.env.DB_PASSWORD ?? 'password: ${FIXTURE_SECRET}';\n`,
  'test/favorites.spec.ts': `describe('add', () => {
  it('refuses the 501st favorite', async () => {
    await expect(service.add(1, 2)).rejects.toThrow();
  });
});
`,
  '.env': `DATABASE_URL=postgres://fav:${FIXTURE_SECRET}@db/fav\n`,
  '.env.production': `API_KEY=${FIXTURE_SECRET}\n`,
  'keys/jwt-signing.pem': '-----BEGIN PRIVATE KEY-----\nU1lOVEhFVElD\n-----END PRIVATE KEY-----\n',
  'config/secrets.yaml': `password: ${FIXTURE_SECRET}\n`,
  'node_modules/left-pad/README.md': '# left-pad\n',
  'dist/README.md': '# build output\n',
  '.github/workflows/ci.md': '# ci\n',
};

export const GIT_TEST_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'synthetic',
  GIT_AUTHOR_EMAIL: 'synthetic@example.test',
  GIT_COMMITTER_NAME: 'synthetic',
  GIT_COMMITTER_EMAIL: 'synthetic@example.test',
  GIT_AUTHOR_DATE: '2026-12-01T10:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z',
};

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, ...GIT_TEST_ENV },
    encoding: 'utf8',
  }).trim();
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
}

/** `git init` + every file (force-added, `.env` included: it must be excluded by Studio) + commit. */
export function makeRepo(dir: string, files: Record<string, string> = REPO_FILES): string {
  mkdirSync(dir, { recursive: true });
  writeFiles(dir, files);
  git(dir, 'init', '-q', '-b', 'main', '.');
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-q', '-m', 'sentetik ilk sürüm');
  return git(dir, 'rev-parse', 'HEAD');
}

export function commitAll(dir: string, message: string): string {
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A shell script that writes `marker` when run (fsmonitor / gpg / hook traps). */
export function trapScript(dir: string, name: string, marker: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`);
  chmodSync(file, 0o755);
  return file;
}
