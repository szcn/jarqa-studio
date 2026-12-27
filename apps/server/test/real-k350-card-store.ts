/**
 * K-350 dry run over a real card store (no Hindsight, no model, nothing written): reads every file
 * the card source would take and prints COUNTS only: cards, skipped files, card types, trust,
 * cards with gaps, characters and Hindsight chunks, and the measured cost estimate of a first
 * load (`knowledge/estimate.ts`).
 *
 *   cd apps/server && node test/real-k350-card-store.ts <directory> [<directory> …]
 */
import path from 'node:path';
import { KnowledgeSourceOptions } from '@studio/contracts';
import { chunksOf, estimateCost } from '../src/knowledge/estimate.ts';
import { MarkdownAdapter } from '../src/knowledge/markdown.ts';

const dirs = process.argv.slice(2).map((d) => path.resolve(d));
if (dirs.length === 0) {
  process.stderr.write('usage: node test/real-k350-card-store.ts <directory> [<directory> …]\n');
  process.exit(2);
}
const adapter = new MarkdownAdapter({ roots: dirs });
const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
const total = { cards: 0, chunks: 0, chars: 0 };
for (const dir of dirs) {
  const source = {
    id: 'dry-run',
    kind: 'markdown' as const,
    name: 'dry-run',
    location: { type: 'directory' as const, path: dir },
    collection: 'dry-run',
    scope: 'dry-run',
    area: 'domain_knowledge' as const,
    contentPolicy: 'external_model_allowed' as const,
    options: KnowledgeSourceOptions.parse({ cards: true }),
  };
  const signal = new AbortController().signal;
  const listed = await adapter.enumerate(source, signal);
  const types = new Map<string, number>();
  const trust = new Map<string, number>();
  const skipped = new Map<string, number>();
  let cards = 0;
  let chars = 0;
  let chunks = 0;
  let withGaps = 0;
  let longest = 0;
  for (const entry of listed.entries) {
    if (entry.skip) {
      bump(skipped, entry.skip);
      continue;
    }
    const fetched = await adapter.fetch(source, entry);
    if (!fetched.ok) {
      bump(skipped, fetched.preview?.errors[0] ?? fetched.skip);
      continue;
    }
    const extra = fetched.meta.extra ?? {};
    cards += 1;
    chars += fetched.markdown.length;
    longest = Math.max(longest, fetched.markdown.length);
    chunks += chunksOf(fetched.markdown.length);
    bump(types, extra.card_type ?? '?');
    bump(trust, extra.trust ?? '?');
    if (extra.gaps !== undefined || extra.unverified_claims !== undefined) withGaps += 1;
  }
  total.cards += cards;
  total.chunks += chunks;
  total.chars += chars;
  process.stdout.write(
    `${JSON.stringify({
      directory: path.basename(path.dirname(dir)) + '/' + path.basename(dir),
      complete: listed.complete,
      files: listed.entries.length,
      excluded: listed.excluded?.length ?? 0,
      cards,
      skipped: Object.fromEntries(skipped),
      types: Object.fromEntries([...types].sort()),
      trust: Object.fromEntries(trust),
      withGapsOrUnverifiedClaims: withGaps,
      chars,
      longestCardChars: longest,
      chunks,
    })}\n`,
  );
}
const cost = estimateCost('subscription', total.cards, total.chunks);
process.stdout.write(
  `${JSON.stringify({
    total,
    firstLoad: {
      subscriptionCalls: cost.subscriptionCalls,
      dailyCap: cost.subscriptionDailyCap,
      daysAtCap:
        cost.subscriptionCalls !== null && cost.subscriptionDailyCap
          ? Math.ceil(cost.subscriptionCalls / cost.subscriptionDailyCap)
          : null,
      wallMinutes: cost.wallMinutes,
      basis: cost.basis,
    },
  })}\n`,
);
