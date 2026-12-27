import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

/** Runs axe on the page as it is now and attaches the result to the test. */
export async function scan(page: Page, label: string) {
  await page.evaluate(() => document.fonts.ready);
  // Colours are read mid-transition otherwise (a button enabled a moment ago is still fading in
  // and fails color-contrast). Only CSS transitions: a spinner's endless animation never ends.
  await page
    .waitForFunction(
      () =>
        document
          .getAnimations()
          .every(
            (animation) =>
              !(animation instanceof CSSTransition) || animation.playState !== 'running',
          ),
      undefined,
      { timeout: 2_000 },
    )
    .catch(() => undefined);
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const summary = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    help: violation.help,
    nodes: violation.nodes.map(
      (node) => `${node.target.join(' ')} :: ${node.failureSummary?.replace(/\s+/g, ' ')}`,
    ),
    html: violation.nodes.map((node) => node.html),
  }));
  if (summary.length > 0) console.log(`[axe] ${label}: ${JSON.stringify(summary, null, 2)}`);
  await test.info().attach(`axe-${label}.json`, {
    body: JSON.stringify(
      {
        violations: summary,
        passes: results.passes.length,
        incomplete: results.incomplete.map((i) => i.id),
      },
      null,
      2,
    ),
    contentType: 'application/json',
  });
  expect(results.passes.length, 'axe actually ran rules').toBeGreaterThan(10);
  return summary;
}

/** Every serious or critical violation blocks; nothing is excluded. */
export const blocking = (summary: Awaited<ReturnType<typeof scan>>) =>
  summary.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical');
