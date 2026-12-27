import { applySkillDetail } from '../api/definitionQueries';
import { skillsApi } from '../api/skills';
import { toast } from '../ds';
import { t } from '../i18n';
import { describeFailure } from './errors';
import { downloadBundle } from './transfer';

/** One-step skill actions shared by the library list and the skill page. */

function reportFailure(title: string, error: unknown): void {
  const failure = describeFailure(error);
  toast({
    tone: 'failure',
    title,
    description: [failure.message, ...failure.details].join(' '),
    timeout: 0,
  });
}

/** Reads the bundle from the server and starts a browser download. */
export async function exportSkill(name: string): Promise<boolean> {
  try {
    const bundle = await skillsApi.export(name);
    downloadBundle(bundle);
    toast({
      tone: 'success',
      title: t('skills.export.done'),
      description: t('skills.export.doneBody', {
        file: `${bundle.name}.skill.json`,
        n: bundle.files.length,
      }),
    });
    return true;
  } catch (error) {
    reportFailure(t('skills.export.failed'), error);
    return false;
  }
}

export async function setSkillArchived(name: string, archived: boolean): Promise<boolean> {
  try {
    applySkillDetail(await skillsApi.archive(name, archived));
    toast({
      tone: 'success',
      title: archived ? t('skills.archive.done') : t('skills.archive.undone'),
    });
    return true;
  } catch (error) {
    reportFailure(archived ? t('skills.archive.failed') : t('skills.archive.undoFailed'), error);
    return false;
  }
}

/** Writes an old revision as a new one. */
export async function rollbackSkill(name: string, revision: number): Promise<boolean> {
  try {
    const detail = await skillsApi.rollback(name, revision);
    applySkillDetail(detail);
    toast({
      tone: 'success',
      title: t('skills.history.rollbackDone', { from: revision, to: detail.skill.revision }),
    });
    return true;
  } catch (error) {
    reportFailure(t('skills.history.rollbackFailed'), error);
    return false;
  }
}
