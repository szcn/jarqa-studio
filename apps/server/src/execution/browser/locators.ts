/**
 * `Target` → Playwright bulucusu. Kural katıdır: tek öğe beklenen yerde 0 eşleşme
 * `not_found`, birden çok eşleşme (`nth` yoksa) `ambiguous` hatasıdır; ikisi de ajan sayfayı
 * yeniden inceleyebilsin diye sayfadan okunan gerçek adaylarla döner.
 */
import type { Locator as TargetLocator, Target } from '@studio/contracts';
import type { Locator, Page } from 'playwright';

import { LocatorError } from '../ports.ts';
import type { LocatorProblem } from '../ports.ts';
import {
  BrowserEngineError,
  bounded,
  firstLine,
  isTargetClosed,
  throwIfAborted,
  tick,
} from './errors.ts';
import { listPlaceholders, listTestIds } from './page-scripts.ts';

type Root = Page | Locator;
type Role = Parameters<Page['getByRole']>[0];

const MAX_CANDIDATES = 8;

function build(root: Root, locator: TargetLocator): Locator {
  if ('role' in locator) {
    return root.getByRole(locator.role as Role, {
      ...(locator.name !== undefined ? { name: locator.name } : {}),
      ...(locator.exact !== undefined ? { exact: locator.exact } : {}),
    });
  }
  if ('label' in locator) return root.getByLabel(locator.label, { exact: locator.exact });
  if ('testId' in locator) return root.getByTestId(locator.testId);
  if ('placeholder' in locator) return root.getByPlaceholder(locator.placeholder);
  if ('text' in locator) return root.getByText(locator.text, { exact: locator.exact });
  return root.locator(`css=${locator.css}`);
}

/** `nth` uygulanmamış bulucu (eşleşenlerin tamamı). */
export function buildAll(page: Page, target: Target): Locator {
  const root: Root = target.within ? build(page, target.within) : page;
  return build(root, target.locator);
}

/** `nth` verildiyse o öğe, yoksa eşleşenlerin tamamı. */
export function buildTarget(page: Page, target: Target): Locator {
  const all = buildAll(page, target);
  return target.nth !== undefined ? all.nth(target.nth) : all;
}

export function isBrittle(target: Target | undefined): boolean {
  if (!target) return false;
  return 'css' in target.locator || (target.within !== undefined && 'css' in target.within);
}

function describeLocator(locator: TargetLocator): string {
  if ('role' in locator) {
    return locator.name !== undefined
      ? `rol "${locator.role}", ad "${locator.name}"`
      : `rol "${locator.role}"`;
  }
  if ('label' in locator) return `etiket "${locator.label}"`;
  if ('testId' in locator) return `test kimliği "${locator.testId}"`;
  if ('placeholder' in locator) return `yer tutucu "${locator.placeholder}"`;
  if ('text' in locator) return `metin "${locator.text}"`;
  return `css "${locator.css}"`;
}

export function describeTarget(target: Target): string {
  let text = describeLocator(target.locator);
  if (target.within) text += `, kapsam: ${describeLocator(target.within)}`;
  if (target.nth !== undefined) text += `, sıra ${target.nth}`;
  return text;
}

export async function countMatches(locator: Locator): Promise<number> {
  try {
    return await locator.count();
  } catch (error) {
    const line = firstLine(error);
    if (/selector|parse|Unexpected token|Unknown engine|Malformed/i.test(line)) {
      throw new BrowserEngineError('invalid', `Bulucu geçersiz: ${line.slice(0, 300)}`);
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ adaylar */

interface AriaNode {
  role: string;
  name: string;
}

const FIELD_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'spinbutton',
  'slider',
  'switch',
  'listbox',
]);

/** ARIA anlık görüntüsünün (YAML) satırlarından rol + ad çiftleri. */
export function parseAriaNodes(snapshot: string): AriaNode[] {
  const nodes: AriaNode[] = [];
  for (const raw of snapshot.split('\n')) {
    let line = raw.trim();
    if (!line.startsWith('- ')) continue;
    line = line.slice(2);
    if (line.startsWith("'") && line.endsWith("'")) line = line.slice(1, -1).replace(/''/g, "'");
    else if (line.startsWith("'") && line.endsWith("':")) {
      line = line.slice(1, -2).replace(/''/g, "'");
    }
    const match = /^([a-z]+)(?: "((?:[^"\\]|\\.)*)")?(?:\s*\[[^\]]*\])*(?::\s*(.*))?$/.exec(line);
    if (!match) continue;
    const role = match[1] ?? '';
    const quoted = match[2];
    const inline = match[3];
    // Adsız form alanında satır içi metin alanın değeridir, adı değil.
    if (quoted === undefined && FIELD_ROLES.has(role)) continue;
    let name = quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : (inline ?? '');
    name = name.replace(/^"(.*)"$/, '$1').trim();
    if (role === '' || name === '') continue;
    nodes.push({ role, name });
  }
  return nodes;
}

const fold = (text: string): string => text.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();

/** Kaba benzerlik: tam eşleşme, içerme, ortak sözcük. */
function similarity(wanted: string, candidate: string): number {
  const a = fold(wanted);
  const b = fold(candidate);
  if (a === '' || b === '') return 0;
  if (a === b) return 100;
  if (b.includes(a) || a.includes(b)) return 50;
  const words = new Set(a.split(' '));
  let shared = 0;
  for (const word of b.split(' ')) if (words.has(word)) shared += 1;
  if (shared > 0) return 10 + shared;
  // Ortak önek (yazım farkı, ek).
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  return prefix >= 3 ? prefix : 0;
}

function rank(wanted: string | undefined, values: string[]): string[] {
  const unique = [...new Set(values)];
  if (wanted === undefined) return unique.slice(0, MAX_CANDIDATES);
  return unique
    .map((value, index) => ({ value, index, score: similarity(wanted, value) }))
    .sort((x, y) => y.score - x.score || x.index - y.index)
    .slice(0, MAX_CANDIDATES)
    .map((item) => item.value);
}

async function notFoundCandidates(page: Page, target: Target): Promise<string[]> {
  const locator = target.locator;
  if ('css' in locator) return [];
  if ('testId' in locator) {
    const ids = await bounded(page.evaluate(listTestIds, 'data-testid'), 2000, [] as string[]);
    return rank(locator.testId, ids);
  }
  if ('placeholder' in locator) {
    const values = await bounded(page.evaluate(listPlaceholders), 2000, [] as string[]);
    return rank(locator.placeholder, values);
  }
  const scope = target.within ? build(page, target.within).first() : page.locator('body');
  const snapshot = await bounded(scope.ariaSnapshot({ timeout: 2000 }), 2500, '');
  const nodes = parseAriaNodes(snapshot);
  if ('role' in locator) {
    const names = nodes.filter((node) => node.role === locator.role).map((node) => node.name);
    return rank(locator.name, names);
  }
  if ('label' in locator) {
    const fields = nodes.filter((node) => FIELD_ROLES.has(node.role));
    return rank(
      locator.label,
      fields.map((node) => node.name),
    );
  }
  const scored = nodes
    .map((node) => ({ node, score: similarity(locator.text, node.name) }))
    .filter((item) => item.score > 0)
    .sort((x, y) => y.score - x.score);
  return [
    ...new Set(scored.map((item) => `${item.node.role} "${item.node.name.slice(0, 80)}"`)),
  ].slice(0, MAX_CANDIDATES);
}

/** Eşleşen ilk öğelerin kısa tanımı (`0: button "Sil"`). */
async function matchDescriptions(all: Locator, count: number): Promise<string[]> {
  const out: string[] = [];
  for (let index = 0; index < Math.min(count, MAX_CANDIDATES); index += 1) {
    const snapshot = await bounded(all.nth(index).ariaSnapshot({ timeout: 1000 }), 1500, '');
    // Yalnız rol ve ad: alan değeri (parola olabilir) adaylara girmez.
    const first = (snapshot.split('\n')[0] ?? '').replace(/^- /, '');
    const line = (/^[a-z]+(?: "(?:[^"\\]|\\.)*")?/.exec(first)?.[0] ?? '').slice(0, 100);
    out.push(`${index}: ${line === '' ? '(adsız öğe)' : line}`);
  }
  return out;
}

export async function notFoundProblem(
  page: Page,
  target: Target,
  matches: number,
): Promise<LocatorProblem> {
  let message = `Öğe bulunamadı: ${describeTarget(target)}.`;
  if (target.nth !== undefined && matches > 0) {
    message = `Öğe bulunamadı: ${describeTarget(target)}; yalnız ${matches} eşleşme var (sıra 0'dan başlar).`;
    return { kind: 'not_found', message, matches, candidates: [] };
  }
  if (target.within) {
    const scopes = await bounded(build(page, target.within).count(), 2000, 0);
    if (scopes === 0) {
      message = `Kapsayan öğe bulunamadı: ${describeLocator(target.within)}.`;
      return { kind: 'not_found', message, matches: 0, candidates: [] };
    }
  }
  const candidates = await notFoundCandidates(page, target).catch(() => [] as string[]);
  if (candidates.length > 0) {
    message += ` Sayfadaki benzer adaylar: ${candidates.map((c) => `«${c}»`).join(', ')}.`;
  } else {
    message += ' Sayfada benzer aday yok; sayfayı yeniden gözle.';
  }
  return { kind: 'not_found', message, matches: 0, candidates };
}

export async function ambiguousProblem(
  page: Page,
  target: Target,
  matches: number,
): Promise<LocatorProblem> {
  const candidates = await matchDescriptions(buildAll(page, target), matches).catch(
    () => [] as string[],
  );
  const message =
    `Bulucu ${matches} öğeyle eşleşti: ${describeTarget(target)}. ` +
    `Bulucuyu daralt ya da "nth" ile sırayı ver.` +
    (candidates.length > 0 ? ` Eşleşenler: ${candidates.join(' · ')}.` : '');
  return { kind: 'ambiguous', message, matches, candidates };
}

/**
 * Tek öğeye çözer. Öğenin belirmesi için `timeoutMs` kadar yoklar; birden çok eşleşme
 * beklemeden hata verir. `mask`: sayfadan okunan adaylar sır içeriyorsa gizlemek için.
 */
export async function resolveOne(
  page: Page,
  target: Target,
  options: { timeoutMs: number; signal: AbortSignal; mask: (text: string) => string },
): Promise<Locator> {
  const all = buildAll(page, target);
  const deadline = Date.now() + options.timeoutMs;
  let interval = 40;
  for (;;) {
    throwIfAborted(options.signal);
    let count = 0;
    try {
      count = await countMatches(all);
    } catch (error) {
      // Gezinme sırasında okuma geçici olarak başarısız olabilir; yoklama sürer.
      if (error instanceof BrowserEngineError || isTargetClosed(error)) throw error;
    }
    if (target.nth !== undefined) {
      if (count > target.nth) return all.nth(target.nth);
    } else if (count === 1) {
      return all;
    } else if (count > 1) {
      throw maskedError(await ambiguousProblem(page, target, count), options.mask);
    }
    if (Date.now() >= deadline) {
      throw maskedError(await notFoundProblem(page, target, count), options.mask);
    }
    await tick(interval, options.signal);
    interval = Math.min(interval * 2, 200);
  }
}

/**
 * ARIA anlık görüntüsü metin kutularının değerini de taşır; parola alanlarının değeri
 * buradan silinir. `values`: sayfadaki dolu parola alanlarının o anki değerleri.
 */
export function redactPasswords(snapshot: string, values: string[]): string {
  const secrets = values.filter((value) => value !== '');
  if (secrets.length === 0) return snapshot;
  const forms = secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  return snapshot
    .split('\n')
    .map((line) => {
      const match = /^(\s*- (?:'?)textbox\b.*?): (.+)$/.exec(line);
      if (!match) return line;
      const value = match[2] ?? '';
      return forms.some((form) => value.includes(form)) ? `${match[1]}: ••••••` : line;
    })
    .join('\n');
}

export function maskedError(problem: LocatorProblem, mask: (text: string) => string): LocatorError {
  return new LocatorError({
    ...problem,
    message: mask(problem.message),
    candidates: problem.candidates.map(mask),
  });
}
