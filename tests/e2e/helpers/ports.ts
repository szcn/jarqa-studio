/** Ports owned by the E2E suite. 8900/8901 belong to the dev servers and are never touched. */
export const HOST = '127.0.0.1';

/**
 * Base of the four E2E ports. Defaults to 8911; a second session sharing the machine sets
 * STUDIO_E2E_PORT_BASE (e.g. 8921) so both suites can run at once.
 */
function portBase(): number {
  const raw = process.env.STUDIO_E2E_PORT_BASE;
  if (raw === undefined || raw === '') return 8911;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65532) {
    throw new Error(`STUDIO_E2E_PORT_BASE must be an integer port (1024-65532), got "${raw}"`);
  }
  return n;
}
const BASE = portBase();

/** Production mode: the real server serves API + built web app on one port. */
export const SINGLE_PORT = BASE;
/** Resilience tests: a static+proxy server that stays up while the backend is stopped/restarted. */
export const PROXY_PORT = BASE + 1;
export const BACKEND_PORT = BASE + 2;
/** A page on another loopback port: a FOREIGN origin for the server (security tests). */
export const FOREIGN_PORT = BASE + 3;

export const ALL_PORTS = [SINGLE_PORT, PROXY_PORT, BACKEND_PORT, FOREIGN_PORT] as const;

export const SINGLE_PORT_URL = `http://${HOST}:${SINGLE_PORT}`;
export const PROXY_URL = `http://${HOST}:${PROXY_PORT}`;
export const BACKEND_URL = `http://${HOST}:${BACKEND_PORT}`;
export const FOREIGN_URL = `http://${HOST}:${FOREIGN_PORT}`;
/** Origins the browser shows for a page served from the proxy port (static proxy or Vite dev). */
export const PROXY_ORIGINS = [`http://${HOST}:${PROXY_PORT}`, `http://localhost:${PROXY_PORT}`];
