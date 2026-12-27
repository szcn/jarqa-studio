import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ALL_PORTS } from './helpers/ports.ts';
import { isListening, REPO_ROOT, WEB_DIST } from './helpers/server.ts';

/** Builds the web app (what ships) and refuses to run when the suite's ports are taken. */
export default async function globalSetup(): Promise<void> {
  for (const port of ALL_PORTS) {
    if (await isListening(port)) {
      throw new Error(`E2E port ${port} is already in use. Stop whatever owns it and retry.`);
    }
  }
  if (process.env.E2E_SKIP_BUILD !== '1') {
    console.log('[e2e] building production web app (./pnpm build)');
    execFileSync(path.join(REPO_ROOT, 'pnpm'), ['build'], { cwd: REPO_ROOT, stdio: 'pipe' });
  }
  if (!existsSync(path.join(WEB_DIST, 'index.html'))) {
    throw new Error(`No production build at ${WEB_DIST}`);
  }
}
