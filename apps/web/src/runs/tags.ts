import { t } from '../i18n';

/** K-364: the label of a test's tag. Known tags have a name; any other is shown as written. */
export function tagLabel(tag: string): string {
  return tag === 'security' ? t('run.cases.tag.security') : tag;
}

/** The distinct tags of a run's tests, in first-seen order. */
export function tagsOf(cases: readonly { tags?: string[] | undefined }[]): string[] {
  return [...new Set(cases.flatMap((testCase) => testCase.tags ?? []))];
}
