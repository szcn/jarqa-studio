import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { skillMarkdown } from '../test/definitions';
import { readImportFile } from './transfer';

const file = (name: string, content: string) => new File([content], name);

describe('readImportFile', () => {
  it('takes a Markdown file as SKILL.md text, untouched', async () => {
    const markdown = skillMarkdown();
    expect(await readImportFile(file('SKILL.md', markdown))).toEqual({
      ok: true,
      payload: { markdown },
    });
  });

  it('takes a .json file as a bundle', async () => {
    const bundle = {
      format: 'jarqa-skill/1',
      name: 'ornek-skill',
      files: [{ path: 'SKILL.md', encoding: 'utf8', content: skillMarkdown() }],
    };
    expect(await readImportFile(file('ornek.skill.json', JSON.stringify(bundle)))).toEqual({
      ok: true,
      payload: { bundle },
    });
  });

  it('explains an empty file, broken JSON and a JSON that is not a bundle', async () => {
    expect(await readImportFile(file('SKILL.md', '  \n'))).toEqual({
      ok: false,
      message: t('skills.import.errorEmpty'),
    });
    expect(await readImportFile(file('x.json', '{ bozuk'))).toEqual({
      ok: false,
      message: t('skills.import.errorJson'),
    });
    expect(await readImportFile(file('x.json', '{"format":"baska"}'))).toEqual({
      ok: false,
      message: t('skills.import.errorBundle'),
    });
  });

  it('refuses a SKILL.md beyond the contract limit', async () => {
    expect(await readImportFile(file('SKILL.md', 'a'.repeat(200_001)))).toEqual({
      ok: false,
      message: t('skills.import.errorTooLarge'),
    });
  });
});
