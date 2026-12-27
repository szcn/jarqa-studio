import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { queryClient } from '../api/queries';
import { skillsApi } from '../api/skills';
import { t } from '../i18n';
import { skillDetail, skillMarkdown, skillSummary } from '../test/definitions';
import {
  DeleteSkillDialog,
  DuplicateSkillDialog,
  ImportSkillDialog,
  NewSkillDialog,
  seedMarkdown,
} from './SkillDialogs';

const conflict = (kind: string) =>
  new ApiClientError('api', 'çakışma', {
    status: 409,
    code: 'conflict',
    details: [{ path: 'kind', message: kind }],
  });
const file = (name: string, content: string) => new File([content], name);

afterEach(() => queryClient.clear());

describe('ImportSkillDialog', () => {
  function mount() {
    const onImported = vi.fn();
    render(<ImportSkillDialog open onOpenChange={() => {}} onImported={onImported} />);
    return { onImported, user: userEvent.setup() };
  }

  it('explains a broken file without asking the server, and imports nothing', async () => {
    const importSkill = vi.spyOn(skillsApi, 'import');
    const { onImported, user } = mount();
    await user.upload(screen.getByTestId('import-file'), file('paket.json', '{ bozuk'));
    const error = await screen.findByTestId('import-error');
    expect(error.textContent).toContain(t('skills.import.errorJson'));
    expect(screen.getByTestId('import-dialog').textContent).toContain(t('skills.import.untouched'));
    expect(importSkill).not.toHaveBeenCalled();
    expect(onImported).not.toHaveBeenCalled();
  });

  it('shows the server’s findings for an invalid SKILL.md', async () => {
    vi.spyOn(skillsApi, 'import').mockRejectedValue(
      new ApiClientError('api', 'Skill geçersiz; içe aktarılmadı', {
        status: 400,
        code: 'validation_failed',
        details: [{ path: 'markdown', message: 'Dosya ön bilgi bloğu içermiyor (satır 1)' }],
      }),
    );
    const { onImported, user } = mount();
    await user.upload(screen.getByTestId('import-file'), file('SKILL.md', '# Başlık\n'));
    const error = await screen.findByTestId('import-error');
    expect(error.textContent).toContain('Skill geçersiz; içe aktarılmadı');
    expect(error.textContent).toContain('Dosya ön bilgi bloğu içermiyor (satır 1)');
    expect(onImported).not.toHaveBeenCalled();
  });

  it('lets the user resolve a same-name-and-version conflict by renaming', async () => {
    const markdown = skillMarkdown();
    const imported = skillDetail('yeni-ad');
    const importSkill = vi
      .spyOn(skillsApi, 'import')
      .mockRejectedValueOnce(conflict('version_conflict'))
      .mockResolvedValueOnce(imported);
    const { onImported, user } = mount();
    await user.upload(screen.getByTestId('import-file'), file('SKILL.md', markdown));
    const box = await screen.findByTestId('import-conflict');
    expect(box.getAttribute('data-kind')).toBe('version_conflict');
    expect(box.textContent).toContain(t('skills.import.conflict.version_conflict'));

    await user.type(screen.getByLabelText(t('skills.import.renameLabel')), 'Geçersiz Ad');
    expect((screen.getByTestId('import-rename') as HTMLButtonElement).disabled).toBe(true);
    await user.clear(screen.getByLabelText(t('skills.import.renameLabel')));
    await user.type(screen.getByLabelText(t('skills.import.renameLabel')), 'yeni-ad');
    await user.click(screen.getByTestId('import-rename'));
    await waitFor(() => expect(onImported).toHaveBeenCalledWith(imported));
    expect(importSkill).toHaveBeenLastCalledWith({
      markdown,
      onConflict: 'rename',
      newName: 'yeni-ad',
    });
  });

  it('or writes it over the existing skill as a new revision', async () => {
    const markdown = skillMarkdown();
    const importSkill = vi
      .spyOn(skillsApi, 'import')
      .mockRejectedValueOnce(conflict('name_conflict'))
      .mockResolvedValueOnce(skillDetail('ornek-skill', { skill: { revision: 2 } }));
    const { onImported, user } = mount();
    await user.upload(screen.getByTestId('import-file'), file('SKILL.md', markdown));
    await user.click(await screen.findByTestId('import-new-revision'));
    await waitFor(() => expect(onImported).toHaveBeenCalled());
    expect(importSkill).toHaveBeenLastCalledWith({ markdown, onConflict: 'new_revision' });
  });
});

describe('NewSkillDialog', () => {
  it('seeds only the name; the server writes the rest, and the result is created', async () => {
    const detail = skillDetail('giris-denetimi');
    const previewEdit = vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue({
      markdown: 'SUNUCUNUN ÜRETTİĞİ METİN',
      document: detail.document,
      issues: [],
      valid: true,
    });
    const create = vi.spyOn(skillsApi, 'create').mockResolvedValue(detail);
    const onCreated = vi.fn();
    render(<NewSkillDialog open onOpenChange={() => {}} onCreated={onCreated} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t('skills.fields.name')), 'giris-denetimi');
    await user.type(screen.getByLabelText(t('skills.fields.description')), 'Girişi: "sınar"');
    await user.type(screen.getByLabelText(t('skills.new.purpose')), 'Girişi doğrula.');
    await user.click(screen.getByTestId('new-skill-submit'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(detail));
    expect(previewEdit).toHaveBeenCalledWith(seedMarkdown('giris-denetimi'), [
      { op: 'set_metadata', field: 'description', value: 'Girişi: "sınar"' },
      { op: 'add_section', kind: 'purpose', heading: 'Amaç', markdown: 'Girişi doğrula.' },
    ]);
    // What is saved is the server's text, not something composed here.
    expect(create).toHaveBeenCalledWith({ markdown: 'SUNUCUNUN ÜRETTİĞİ METİN' });
  });

  it('refuses an invalid name before any request and names a taken one', async () => {
    const detail = skillDetail('var');
    const previewEdit = vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue({
      markdown: 'm',
      document: detail.document,
      issues: [],
      valid: true,
    });
    vi.spyOn(skillsApi, 'create').mockRejectedValue(conflict('name_conflict'));
    render(<NewSkillDialog open onOpenChange={() => {}} onCreated={() => {}} />);
    const user = userEvent.setup();
    const name = screen.getByLabelText(t('skills.fields.name'));
    await user.type(name, 'Büyük-Harf');
    expect(screen.getByText(t('skills.name.invalid'))).toBeTruthy();
    expect((screen.getByTestId('new-skill-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(previewEdit).not.toHaveBeenCalled();
    await user.clear(name);
    await user.type(name, 'var');
    await user.type(screen.getByLabelText(t('skills.fields.description')), 'a');
    await user.type(screen.getByLabelText(t('skills.new.purpose')), 'b');
    await user.click(screen.getByTestId('new-skill-submit'));
    expect(await screen.findByText(t('skills.conflict.name_conflict'))).toBeTruthy();
  });

  it('quotes a name YAML would read as something else', () => {
    expect(seedMarkdown('giris')).toBe('---\nname: giris\ndescription: giris\n---\n');
    expect(seedMarkdown('123')).toContain('name: "123"');
    expect(seedMarkdown('null')).toContain('name: "null"');
  });
});

describe('DuplicateSkillDialog and DeleteSkillDialog', () => {
  it('duplicates under the given name and reports a taken name on the field', async () => {
    const copy = skillDetail('ornek-skill-2');
    const duplicate = vi
      .spyOn(skillsApi, 'duplicate')
      .mockRejectedValueOnce(conflict('name_conflict'))
      .mockResolvedValueOnce(copy);
    const onDuplicated = vi.fn();
    render(
      <DuplicateSkillDialog
        skill={skillSummary('ornek-skill', { source: 'builtin' })}
        onOpenChange={() => {}}
        onDuplicated={onDuplicated}
      />,
    );
    const user = userEvent.setup();
    const name = screen.getByLabelText(t('skills.duplicate.nameLabel')) as HTMLInputElement;
    expect(name.value).toBe('ornek-skill-kopya');
    await user.click(screen.getByTestId('duplicate-submit'));
    expect(await screen.findByText(t('skills.conflict.name_conflict'))).toBeTruthy();
    await user.clear(name);
    await user.type(name, 'ornek-skill-2');
    await user.click(screen.getByTestId('duplicate-submit'));
    await waitFor(() => expect(onDuplicated).toHaveBeenCalledWith(copy));
    expect(duplicate).toHaveBeenLastCalledWith('ornek-skill', 'ornek-skill-2');
  });

  it('deletes only after the in-page confirmation and explains a refused delete', async () => {
    const remove = vi
      .spyOn(skillsApi, 'remove')
      .mockRejectedValueOnce(conflict('builtin_read_only'))
      .mockResolvedValueOnce(undefined);
    const onDeleted = vi.fn();
    render(
      <DeleteSkillDialog
        skill={skillSummary('ornek-skill', { assignedAgents: ['ui-uzmani'] })}
        onOpenChange={() => {}}
        onDeleted={onDeleted}
      />,
    );
    const user = userEvent.setup();
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByTestId('delete-assigned').textContent).toContain('ui-uzmani');
    await user.click(screen.getByTestId('delete-accept'));
    expect((await screen.findByTestId('delete-error')).textContent).toContain(
      t('skills.conflict.builtin_read_only'),
    );
    expect(onDeleted).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('delete-accept'));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('ornek-skill'));
  });
});
