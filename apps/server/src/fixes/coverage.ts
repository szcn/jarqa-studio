/**
 * K-456: did every test a fix was asked for pass in the retest? The retest's message names those
 * tests and asks for the same names, so only the same name counts. Letter case, spacing, quotes
 * and closing marks aside, and a list number or the "(yeniden test)" a model may put around it in
 * the retest. A name with one word more, or one other word, may be another test ("Doğrulama kodu
 * (tekrar gönder)"), even the opposite one ("geçersiz parolayla giriş"): in doubt a test counts as
 * not run again, and the person is told which one.
 */
import type { ReportCase, RunReport, TestPlatform } from '@studio/contracts';
import { PLATFORM_LABEL } from '../reports/strings.ts';

/** Where a test ran: what its agent recorded, else the only device its run had. */
export function platformOf(
  item: Pick<ReportCase, 'platform'>,
  run: Pick<RunReport['run'], 'devices' | 'appVersions'>,
): TestPlatform | undefined {
  if (item.platform !== undefined) return item.platform;
  const [only, ...others] = new Set(
    [...(run.devices ?? []), ...(run.appVersions ?? [])].map(({ platform }) => platform),
  );
  return others.length === 0 ? only : undefined;
}

/**
 * A test's name with where it ran: "[Android] Fiyat süzgeci". A name without it ran on the web,
 * which is written only beside another platform's tests (`withWeb`).
 */
export const nameOf = (
  title: string,
  platform: TestPlatform | undefined,
  withWeb = false,
): string => {
  if (platform === undefined || (platform === 'web' && !withWeb)) return title;
  const label = `[${PLATFORM_LABEL[platform]}] `;
  return title.startsWith(label) ? title : label + title;
};

const LABELS: ReadonlySet<string> = new Set(Object.values(PLATFORM_LABEL));

/** "[Android] Fiyat süzgeci" → Android, "Fiyat süzgeci". The web is the platform without a name. */
function split(name: string): { platform: string; text: string } {
  const label = /^\[([^\]]+)\]\s*/.exec(name);
  if (label === null || !LABELS.has(label[1]!)) return { platform: '', text: name };
  const platform = label[1] === PLATFORM_LABEL.web ? '' : label[1]!;
  return { platform, text: name.slice(label[0].length) };
}

/** What two spellings of one name have in common. Signs that mean something (<, >, %, -) stay. */
const keyOf = (text: string): string =>
  text
    .normalize('NFC')
    .toLocaleLowerCase('tr')
    .replaceAll('ı', 'i')
    .replace(/["'“”„‘’«»`]/g, '')
    .replace(/[–—−]/g, '-')
    .replace(/[.,;:!?…]+(?=\s|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** "TC-3: ", "2) ", "Test 4 - ": not "3.5 ton", and not "10 - 15 yaş". */
const NUMBER = /^(?:(?:tc|test|senaryo|t|s)[\s-]*)?\d+(?:\s*[.):]\s+|\s+[-–—]\s+(?=\D))/i;
/** "3. fotoğraf silinir" counts photos, not tests. */
const ORDINAL = /^\d+\.\s+\p{Ll}/u;
/** Said of the test: "(yeniden test)", "[tekrar koşuldu]"; "Şifre (tekrar)" is a field. */
const SECOND_TIME =
  /(?:\s*[([]\s*(?:yeniden|tekrar)\s+(?:test(?:\s+edildi)?|koşu(?:ldu)?)\s*[)\]]|\s+[-–—]\s+(?:yeniden|tekrar)\s+test)\s*$/iu;

const unnumbered = (text: string): string =>
  ORDINAL.test(text.trim()) ? text : text.trim().replace(NUMBER, '');
const unmarked = (text: string): string => text.replace(SECOND_TIME, '');

/**
 * The names of several runs' tests as one list. A test two runs have in common is one test; one
 * name that stands for two tests of ONE run (the same check with other data) is there twice.
 */
export function mostOfEach(runs: readonly (readonly string[])[]): string[] {
  const kept = new Map<string, number>();
  const out: string[] = [];
  for (const names of runs) {
    const seen = new Map<string, number>();
    for (const name of names) {
      const { platform, text } = split(name);
      const key = `${platform}\n${keyOf(text)}`;
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      if (count <= (kept.get(key) ?? 0)) continue;
      kept.set(key, count);
      out.push(name);
    }
  }
  return out;
}

/**
 * The names in `asked` under which no test of the retest passed (`passed`: the names of those that
 * did, `mostOfEach`). A passed test answers for one name only.
 */
export function notRetested(asked: readonly string[], passed: readonly string[]): string[] {
  const left = passed.map(split);
  let open = asked.map((title, index) => ({ title, index, ...split(title) }));
  const match = (
    spelled: (name: string, ran: string, index: number) => readonly [string, string][],
  ): void => {
    open = open.filter(({ platform, text, index }) => {
      const at = left.findIndex(
        (ran) =>
          ran.platform === platform &&
          spelled(text, ran.text, index).some(([a, b]) => keyOf(a) !== '' && keyOf(a) === keyOf(b)),
      );
      if (at === -1) return true;
      left.splice(at, 1);
      return false;
    });
  };
  // Each under its own name first, so that it is not used up by one with a number. A number on
  // both sides is part of the name: "TC-3" is not "TC-4". The asked name loses nothing but that.
  match((name, ran) => [[name, ran]]);
  match((name, ran) => [
    [name, unnumbered(unmarked(ran))],
    [unnumbered(name), unmarked(ran)],
  ]);
  // K-469: the retest's message lists the asked names as "N. name" (`retestText`, in this order)
  // and asks for them unchanged. A name that comes back as exactly that line is that test, also
  // where `ORDINAL` keeps the number ("1. giriş yapılır"); any other number still stays.
  match((name, ran, index) => [[`${index + 1}. ${name}`, unmarked(ran)]]);
  return open.map(({ title }) => title);
}
