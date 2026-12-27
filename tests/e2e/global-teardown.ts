import { ALL_PORTS } from './helpers/ports.ts';
import { isListening } from './helpers/server.ts';

/** The run must not leave anything behind: fail it when one of our ports is still served. */
export default async function globalTeardown(): Promise<void> {
  const leaked: number[] = [];
  for (const port of ALL_PORTS) if (await isListening(port)) leaked.push(port);
  if (leaked.length > 0) {
    throw new Error(`E2E left processes listening on port(s) ${leaked.join(', ')}`);
  }
  console.log(`[e2e] ports ${ALL_PORTS.join(', ')} are free after the run`);
}
