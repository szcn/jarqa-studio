import { config } from 'zod';

/**
 * Must be the first import of the entry module. zod decides whether it may JIT-compile object
 * schemas by probing `new Function("")` when the first object schema is created. Under the
 * server's CSP (`script-src 'self'`, no 'unsafe-eval') the probe is blocked and reported as a
 * `securitypolicyviolation` on every load. `jitless` skips the probe; schemas run interpreted.
 *
 * vite.config.ts puts this module in the `contracts` chunk, ahead of the schemas.
 */
config({ jitless: true });
