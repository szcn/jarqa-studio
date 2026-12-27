import { DEFINITION_MARKDOWN_MAX, SkillBundle, type ImportSkillRequest } from '@studio/contracts';
import { t } from '../i18n';

/** Largest file the browser reads for an import; the server limits a bundle to 10 MB. */
export const IMPORT_FILE_MAX = 12_000_000;

export type ImportPayload = Pick<ImportSkillRequest, 'markdown' | 'bundle'>;

export type ImportFileResult =
  { ok: true; payload: ImportPayload } | { ok: false; message: string };

/**
 * Turns a chosen file into an import request body: a `.json` file is a skill bundle (as
 * exported), anything else is taken as the text of a `SKILL.md`. Only what can be judged
 * without the server is checked here (empty, too large, not a bundle); the content itself is
 * validated by the server, which is also the one that refuses it.
 */
export async function readImportFile(file: File): Promise<ImportFileResult> {
  if (file.size === 0) return { ok: false, message: t('skills.import.errorEmpty') };
  if (file.size > IMPORT_FILE_MAX) return { ok: false, message: t('skills.import.errorTooLarge') };
  let text: string;
  try {
    text = await file.text();
  } catch {
    return { ok: false, message: t('skills.import.errorUnreadable') };
  }
  if (text.trim() === '') return { ok: false, message: t('skills.import.errorEmpty') };

  if (file.name.toLowerCase().endsWith('.json')) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, message: t('skills.import.errorJson') };
    }
    const bundle = SkillBundle.safeParse(data);
    if (!bundle.success) return { ok: false, message: t('skills.import.errorBundle') };
    return { ok: true, payload: { bundle: bundle.data } };
  }
  if (text.length > DEFINITION_MARKDOWN_MAX)
    return { ok: false, message: t('skills.import.errorTooLarge') };
  return { ok: true, payload: { markdown: text } };
}

/** Hands the exported bundle to the browser as a file download (`<name>.skill.json`). */
export function downloadBundle(bundle: SkillBundle): void {
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${bundle.name}.skill.json`;
  document.body.append(link);
  link.click();
  link.remove();
  // The download has started by the time the click returns; the URL is no longer needed.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
