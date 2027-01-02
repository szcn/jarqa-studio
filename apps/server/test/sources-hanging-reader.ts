/**
 * A reader that never answers, for `sources-hardening.test.ts`: first a pattern that backtracks
 * without end (what a hostile file does to a careless reader), then a bare loop.
 */
/(a+)+$/.test(`${'a'.repeat(64)}b`);
for (;;);
