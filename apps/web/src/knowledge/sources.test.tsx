import { KnowledgeSourceListResponse } from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { knowledgeApi } from '../api/knowledge';
import { readFailureLine } from '../api/readFailure';
import { t } from '../i18n';
import {
  GIT_SOURCE_ID,
  gitSource,
  JIRA_SOURCE_ID,
  jiraDumpSource,
  knowledgeHealth,
  knowledgeList,
  knowledgePlan,
  knowledgeSource,
  SOURCE_ID,
} from '../test/knowledge';
import {
  AddSourceDialog,
  createErrors,
  defaultKind,
  kindState,
  rootsOf,
  toCreateInput,
  type Draft,
} from './AddSourceDialog';
import { EditSourceDialog, toUpdateInput, updateFailureText } from './EditSourceDialog';
import { ImportPreviewPanel } from './ImportPreviewPanel';
import { KnowledgeScreen } from './KnowledgeScreen';

afterEach(() => vi.restoreAllMocks());

const forbidden = new ApiClientError('api', 'Kaynak konumu izinli köklerin dışında.', {
  status: 403,
  code: 'knowledge_location_forbidden',
  serverCode: 'knowledge_location_forbidden',
});
const runActive = new ApiClientError('api', 'Bu kaynağın eşitlemesi sürüyor.', {
  status: 409,
  code: 'knowledge_run_active',
  serverCode: 'knowledge_run_active',
});

const baseDraft: Draft = {
  kind: 'jira',
  name: ' FAV dökümü ',
  root: '/srv/inbox',
  subPath: '7.3',
  path: '',
  collection: '',
  scope: 'jira-fav',
  area: 'company_general',
  contentPolicy: 'external_model_allowed',
  maskSecrets: false,
  maskPersonalData: false,
  codeDocs: 'auto',
};

describe('add source: which kinds can be picked', () => {
  const list = knowledgeList();
  const withGit = knowledgeList([], { gitRoots: ['/srv/repos'] });

  it('turns Git off with no git root (every git source would be 403), and says why', () => {
    expect(list.gitRoots).toEqual([]);
    expect(kindState(list, 'git')).toEqual({ usable: false, reason: 'no_git_roots' });
    expect(kindState(withGit, 'git')).toEqual({ usable: true, location: 'directory' });
    expect(rootsOf(withGit, 'git')).toEqual(['/srv/repos']);
    // Git's roots are its own, not the Markdown roots.
    expect(rootsOf(withGit, 'markdown')).toEqual(['/srv/kb']);
  });

  it('reads Jira and Confluence from a dump root; none allowed is said, too', () => {
    expect(kindState(list, 'jira')).toEqual({ usable: true, location: 'dump' });
    expect(kindState(list, 'confluence')).toEqual({ usable: true, location: 'dump' });
    expect(rootsOf(list, 'confluence')).toEqual(['/srv/inbox']);
    const noDumps = knowledgeList([], { dumpRoots: [] });
    expect(kindState(noDumps, 'jira')).toEqual({ usable: false, reason: 'no_dump_roots' });
    const noAdapter = knowledgeList([], {
      adapters: list.adapters.map((adapter) => ({ ...adapter, available: false })),
    });
    expect(kindState(noAdapter, 'markdown')).toEqual({ usable: false, reason: 'not_yet' });
  });

  it('opens on Markdown, whatever the server order; without Markdown on the first usable kind', () => {
    const list = knowledgeList();
    expect(list.adapters[0]?.kind).toBe('jira');
    expect(defaultKind(list)).toBe('markdown');
    const noMarkdown = knowledgeList([], {
      adapters: list.adapters.map((adapter) =>
        adapter.kind === 'markdown' ? { ...adapter, available: false } : adapter,
      ),
    });
    expect(defaultKind(noMarkdown)).toBe('jira');
    // Only the kinds that cannot be picked: nothing.
    expect(defaultKind(knowledgeList([], { adapters: [list.adapters[3]!] }))).toBeNull();
  });

  it('the fixture is contract shaped', () => {
    expect(KnowledgeSourceListResponse.safeParse(withGit).success).toBe(true);
  });
});

describe('add source: what is sent for a dump and for Git', () => {
  it('a dump is a root (plus a sub-directory) of the dump roots; no collection, no codeDocs', () => {
    expect(toCreateInput(baseDraft, 'dump')).toEqual({
      ok: true,
      body: {
        kind: 'jira',
        name: 'FAV dökümü',
        location: { type: 'dump', path: '/srv/inbox/7.3' },
        scope: 'jira-fav',
        area: 'company_general',
        contentPolicy: 'external_model_allowed',
        options: { maskSecrets: false, maskPersonalData: false },
      },
    });
    // Never a typed path.
    const typed = toCreateInput({ ...baseDraft, root: null, path: '/etc' }, 'dump');
    expect(typed.ok).toBe(false);
    if (!typed.ok) expect(typed.errors.path).toBe(t('knowledge.add.errors.path'));
  });

  it('Git is always local_only and carries codeDocs', () => {
    const result = toCreateInput(
      {
        ...baseDraft,
        kind: 'git',
        root: '/srv/repos',
        subPath: 'favorites-service',
        collection: 'favorites-service',
        scope: 'code-fav',
        contentPolicy: 'external_model_allowed',
        codeDocs: 'off',
      },
      'directory',
    );
    expect(result).toMatchObject({
      ok: true,
      body: {
        kind: 'git',
        location: { type: 'directory', path: '/srv/repos/favorites-service' },
        collection: 'favorites-service',
        contentPolicy: 'local_only',
        options: { maskSecrets: false, maskPersonalData: false, codeDocs: 'off' },
      },
    });
    // No policy picked: Git does not need one.
    expect(
      toCreateInput(
        { ...baseDraft, kind: 'git', collection: 'x', contentPolicy: null },
        'directory',
      ).ok,
    ).toBe(true);
  });

  it("puts a 403 knowledge_location_forbidden on the location, in the server's words", () => {
    expect(createErrors(forbidden)).toEqual({ path: 'Kaynak konumu izinli köklerin dışında.' });
  });
});

describe('AddSourceDialog', () => {
  const open = (list = knowledgeList(), codeExternal = false) => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
      <AddSourceDialog
        list={list}
        onClose={onClose}
        onCreated={onCreated}
        codeExternal={codeExternal}
      />,
    );
    return { onCreated, onClose, user: userEvent.setup() };
  };

  it('opens on Markdown with its first root picked, not on the dump the server lists first', () => {
    open();
    expect(screen.getByTestId<HTMLInputElement>('knowledge-add-kind-markdown').checked).toBe(true);
    expect(screen.getByTestId<HTMLInputElement>('knowledge-add-kind-jira').checked).toBe(false);
    const root = screen.getByTestId<HTMLInputElement>('knowledge-add-root');
    expect(root.value).toBe('/srv/kb');
    expect(root.checked).toBe(true);
    expect(screen.queryByTestId('knowledge-add-dump-file')).toBeNull();
    expect(screen.getByTestId('knowledge-add-collection')).toBeTruthy();
  });

  it('offers every kind with an adapter; Git without a git root is off with "İzinli depo kökü yok"', () => {
    open();
    for (const kind of ['jira', 'confluence', 'markdown'])
      expect(screen.getByTestId<HTMLInputElement>(`knowledge-add-kind-${kind}`).disabled).toBe(
        false,
      );
    const git = screen.getByTestId<HTMLInputElement>('knowledge-add-kind-git');
    expect(git.disabled).toBe(true);
    expect(git.dataset.reason).toBe('no_git_roots');
    expect(git.closest('label')?.textContent).toContain('İzinli depo kökü yok');
    expect(screen.queryByText(t('knowledge.add.notYet'))).toBeNull();
  });

  it('a Jira dump: root from dumpRoots, the fixed file shown read-only, no file-name field', async () => {
    const { user, onCreated } = open();
    const created = jiraDumpSource();
    const create = vi.spyOn(knowledgeApi.sources, 'create').mockResolvedValue(created);
    await user.click(screen.getByTestId('knowledge-add-kind-jira'));
    const root = screen.getByTestId<HTMLInputElement>('knowledge-add-root');
    expect(root.value).toBe('/srv/inbox');
    expect(root.checked).toBe(true);
    const file = screen.getByTestId('knowledge-add-dump-file');
    expect(file.tagName).toBe('OUTPUT');
    expect(file.textContent).toBe('/srv/inbox/jira.jsonl');
    expect(screen.queryByTestId('knowledge-add-path')).toBeNull();
    expect(screen.queryByTestId('knowledge-add-collection')).toBeNull();
    expect(screen.queryByTestId('knowledge-add-code-docs')).toBeNull();
    await user.type(screen.getByTestId('knowledge-add-subpath'), '7.3');
    expect(file.textContent).toBe('/srv/inbox/7.3/jira.jsonl');
    // Confluence reads its own file in the same directory.
    await user.click(screen.getByTestId('knowledge-add-kind-confluence'));
    expect(screen.getByTestId('knowledge-add-dump-file').textContent).toBe(
      '/srv/inbox/confluence.jsonl',
    );
    await user.click(screen.getByTestId('knowledge-add-kind-jira'));
    await user.type(screen.getByTestId('knowledge-add-subpath'), '7.3');
    await user.type(screen.getByTestId('knowledge-add-name'), 'FAV dökümü');
    await user.type(screen.getByTestId('knowledge-add-scope'), 'jira-fav');
    await user.click(screen.getByTestId('knowledge-add-policy-external_model_allowed'));
    await user.click(screen.getByTestId('knowledge-add-save'));
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'jira',
        location: { type: 'dump', path: '/srv/inbox/7.3' },
      }),
    );
    expect(onCreated).toHaveBeenCalledWith(created);
  });

  it('K-317: with code allowed to go to Claude the fixed Git policy and local_only say so', async () => {
    const { user } = open(knowledgeList([], { gitRoots: ['/srv/repos'] }), true);
    await user.click(screen.getByTestId('knowledge-add-kind-git'));
    expect(screen.getByTestId('knowledge-add-policy-fixed').parentElement?.textContent).toContain(
      t('knowledge.add.policyFixedGitCodeExternal'),
    );
    await user.click(screen.getByTestId('knowledge-add-kind-markdown'));
    await user.click(screen.getByTestId('knowledge-add-policy-local_only'));
    expect(screen.getByText(t('knowledge.add.policyNote.local_only_code_external'))).toBeTruthy();
  });

  it('Git with a root: the policy is fixed (no choice), codeDocs is offered, a 403 is shown', async () => {
    const { user } = open(knowledgeList([], { gitRoots: ['/srv/repos'] }));
    const create = vi.spyOn(knowledgeApi.sources, 'create').mockRejectedValue(forbidden);
    await user.click(screen.getByTestId('knowledge-add-kind-git'));
    expect(screen.getByTestId<HTMLInputElement>('knowledge-add-root').value).toBe('/srv/repos');
    expect(screen.queryByTestId('knowledge-add-policy-external_model_allowed')).toBeNull();
    const fixed = screen.getByTestId('knowledge-add-policy-fixed');
    expect(fixed.dataset.policy).toBe('local_only');
    expect(fixed.textContent).toBe(t('jira.contentPolicy.local_only'));
    const codeDocs = screen.getByTestId('knowledge-add-code-docs');
    expect(screen.getByTestId<HTMLInputElement>('knowledge-add-code-docs-auto').checked).toBe(true);
    expect(
      within(codeDocs)
        .getAllByRole('radio')
        .map((radio) => radio.closest('label')?.textContent),
    ).toEqual([
      t('knowledge.codeDocs.auto'),
      t('knowledge.codeDocs.always'),
      t('knowledge.codeDocs.off'),
    ]);
    await user.click(screen.getByTestId('knowledge-add-code-docs-always'));
    await user.type(screen.getByTestId('knowledge-add-name'), 'favorites');
    await user.type(screen.getByTestId('knowledge-add-subpath'), 'favorites-service');
    await user.type(screen.getByTestId('knowledge-add-collection'), 'favorites-service');
    await user.type(screen.getByTestId('knowledge-add-scope'), 'code-fav');
    expect(screen.getByTestId('knowledge-add-form').textContent).toContain(
      'Banka: jqs-code-fav-local',
    );
    await user.click(screen.getByTestId('knowledge-add-save'));
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'git',
        contentPolicy: 'local_only',
        options: expect.objectContaining({ codeDocs: 'always' }),
      }),
    );
    // The refusal stays on screen, on the location, in the server's words.
    expect(
      (await screen.findByText('Kaynak konumu izinli köklerin dışında.')).getAttribute('role'),
    ).toBe('alert');
    expect(screen.getByTestId('knowledge-add-form')).toBeTruthy();
  });
});

describe('ImportPreviewPanel: chunks (K-199)', () => {
  const panel = (plan = knowledgePlan()) => (
    <ImportPreviewPanel plan={plan} sourceName="FAV" onConfirm={() => {}} onCancel={() => {}} />
  );

  it('says how many Hindsight chunks the estimate is made of, when the server has it', () => {
    const { rerender } = render(
      panel(knowledgePlan({ estimate: { ...knowledgePlan().estimate, chunks: 1396 } })),
    );
    const chunks = screen.getByTestId('knowledge-preview-chunks');
    expect(chunks.dataset.chunks).toBe('1396');
    expect(chunks.textContent?.trim()).toBe(t('knowledge.preview.chunks', { count: '1.396' }));
    expect(screen.getByTestId('knowledge-preview-cost').contains(chunks)).toBe(true);
    rerender(panel(knowledgePlan({ estimate: { ...knowledgePlan().estimate, chunks: null } })));
    expect(screen.queryByTestId('knowledge-preview-chunks')).toBeNull();
  });
});

describe('source card: edit and enable', () => {
  const ready = (items = [knowledgeSource()]) =>
    ({ kind: 'ready', list: knowledgeList(items), health: knowledgeHealth() }) as const;

  it('opens the edit dialog and turns the source off and on', async () => {
    const onEdit = vi.fn();
    const onEnabledChange = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <KnowledgeScreen
        tab="sources"
        state={ready()}
        onEdit={onEdit}
        onEnabledChange={onEnabledChange}
      />,
    );
    const edit = screen.getByTestId('knowledge-source-edit');
    expect(edit.getAttribute('aria-label')).toBe(
      t('knowledge.sources.editOf', { name: knowledgeSource().name }),
    );
    await user.click(edit);
    expect(onEdit).toHaveBeenCalledWith(SOURCE_ID);
    const enabled = screen.getByTestId<HTMLInputElement>('knowledge-source-enabled');
    expect(enabled.checked).toBe(true);
    expect(screen.getByTestId('knowledge-source-enabled-note').textContent).toBe(
      t('knowledge.sources.enabledNote'),
    );
    await user.click(enabled);
    expect(onEnabledChange).toHaveBeenLastCalledWith(SOURCE_ID, false);
    // The box shows what the server has, not the click.
    expect(enabled.checked).toBe(true);
    rerender(
      <KnowledgeScreen
        tab="sources"
        state={ready([knowledgeSource({ enabled: false, status: 'access_revoked' })])}
        onEdit={onEdit}
        onEnabledChange={onEnabledChange}
      />,
    );
    expect(screen.getByTestId<HTMLInputElement>('knowledge-source-enabled').checked).toBe(false);
    expect(screen.getByTestId('knowledge-source-enabled-note').textContent).toBe(
      t('knowledge.sources.disabledNote'),
    );
    // Off keeps the documents and can be undone; only "Kaldır" deletes them.
    expect(t('knowledge.sources.disabledNote')).toMatch(
      /bankada kalır.*yeniden açılabilir.*Kaldır/,
    );
    await user.click(screen.getByTestId('knowledge-source-enabled'));
    expect(onEnabledChange).toHaveBeenLastCalledWith(SOURCE_ID, true);
  });

  it('offers neither on a source being removed; names the code-docs setting of a Git source', () => {
    render(
      <KnowledgeScreen
        tab="sources"
        state={ready([
          knowledgeSource({ state: 'deleting', status: 'access_revoked' }),
          gitSource({ options: { ...gitSource().options, codeDocs: 'always' } }),
        ])}
        onEdit={() => {}}
        onEnabledChange={() => {}}
      />,
    );
    const removing = screen.getByTestId(`knowledge-source-${SOURCE_ID}`);
    expect(within(removing).queryByTestId('knowledge-source-edit')).toBeNull();
    expect(within(removing).queryByTestId('knowledge-source-enabled')).toBeNull();
    expect(within(removing).queryByTestId('knowledge-source-code-docs')).toBeNull();
    const git = screen.getByTestId(`knowledge-source-${GIT_SOURCE_ID}`);
    const codeDocs = within(git).getByTestId('knowledge-source-code-docs');
    expect(codeDocs.dataset.value).toBe('always');
    expect(codeDocs.textContent).toBe(t('knowledge.codeDocs.always'));
  });
});

describe('edit source: what is sent', () => {
  const source = knowledgeSource();
  const same = {
    name: source.name,
    scope: source.scope,
    area: source.area,
    contentPolicy: source.contentPolicy,
    maskSecrets: false,
    maskPersonalData: false,
    codeDocs: 'auto' as const,
  };

  it('sends only what changed; nothing changed is nothing to send', () => {
    expect(toUpdateInput(source, same)).toEqual({ ok: true, body: null });
    expect(
      toUpdateInput(source, {
        ...same,
        name: ' Yeni ad ',
        scope: 'kb-yeni',
        contentPolicy: 'local_only',
        maskPersonalData: true,
      }),
    ).toEqual({
      ok: true,
      body: {
        name: 'Yeni ad',
        scope: 'kb-yeni',
        contentPolicy: 'local_only',
        options: { ...source.options, maskPersonalData: true },
      },
    });
    const bad = toUpdateInput(source, { ...same, name: ' ', scope: 'X' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors).sort()).toEqual(['name', 'scope']);
  });

  it('a Git source never sends a policy, and sends codeDocs; another kind never sends codeDocs', () => {
    const git = gitSource();
    expect(
      toUpdateInput(git, {
        ...same,
        name: git.name,
        scope: git.scope,
        area: git.area,
        contentPolicy: 'external_model_allowed',
        codeDocs: 'off',
      }),
    ).toEqual({ ok: true, body: { options: { ...git.options, codeDocs: 'off' } } });
    expect(toUpdateInput(source, { ...same, codeDocs: 'off' })).toEqual({ ok: true, body: null });
  });

  it('tells a refusal with the shared failure text', () => {
    expect(updateFailureText(runActive)).toBe(
      `${t('knowledge.edit.failed')}\n${readFailureLine(runActive)}`,
    );
    expect(updateFailureText(runActive)).toContain('Bu kaynağın eşitlemesi sürüyor.');
    expect(updateFailureText(runActive)).toContain('knowledge_run_active');
  });
});

describe('EditSourceDialog', () => {
  const open = (source = knowledgeSource()) => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(
      <EditSourceDialog source={source} bankPrefix="jqs" onClose={onClose} onSaved={onSaved} />,
    );
    return { onSaved, onClose, user: userEvent.setup() };
  };

  it('saves the changes with PATCH and says when the bank moves', async () => {
    const { user, onSaved, onClose } = open();
    const saved = knowledgeSource({ name: 'Favoriler v2', scope: 'kb-fav2', bank: 'jqs-kb-fav2' });
    const update = vi.spyOn(knowledgeApi.sources, 'update').mockResolvedValue(saved);
    expect(screen.getByTestId<HTMLButtonElement>('knowledge-edit-save').disabled).toBe(true);
    expect(screen.getByTestId('knowledge-edit-location').textContent).toBe('/srv/kb/favoriler');
    expect(screen.queryByTestId('knowledge-edit-code-docs')).toBeNull();
    const name = screen.getByTestId('knowledge-edit-name');
    await user.clear(name);
    await user.type(name, 'Favoriler v2');
    const scope = screen.getByTestId('knowledge-edit-scope');
    await user.clear(scope);
    await user.type(scope, 'kb-fav2');
    expect(screen.getByTestId('knowledge-edit-bank-move').textContent).toBe(
      t('knowledge.edit.bankMove', { from: 'jqs-kb-favoriler', to: 'jqs-kb-fav2' }),
    );
    await user.click(screen.getByTestId('knowledge-edit-save'));
    expect(update).toHaveBeenCalledWith(SOURCE_ID, { name: 'Favoriler v2', scope: 'kb-fav2' });
    expect(onSaved).toHaveBeenCalledWith(saved);
    expect(onClose).toHaveBeenCalled();
  });

  it('a Git source: fixed policy, codeDocs choice; a refusal (409) keeps the dialog open', async () => {
    const { user, onSaved, onClose } = open(gitSource());
    const update = vi.spyOn(knowledgeApi.sources, 'update').mockRejectedValue(runActive);
    expect(screen.getByTestId('knowledge-edit-policy-fixed').dataset.policy).toBe('local_only');
    expect(screen.queryByTestId('knowledge-edit-policy-external_model_allowed')).toBeNull();
    await user.click(screen.getByTestId('knowledge-edit-code-docs-off'));
    await user.click(screen.getByTestId('knowledge-edit-save'));
    expect(update).toHaveBeenCalledWith(GIT_SOURCE_ID, {
      options: { ...gitSource().options, codeDocs: 'off' },
    });
    const error = await screen.findByTestId('knowledge-edit-error');
    expect(error.textContent).toBe(updateFailureText(runActive));
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('holds the two masking switches, off by default, with the detection note (K-187)', async () => {
    const { user } = open();
    const update = vi.spyOn(knowledgeApi.sources, 'update').mockResolvedValue(knowledgeSource());
    const secrets = screen.getByTestId<HTMLInputElement>('knowledge-edit-mask-secrets');
    const personal = screen.getByTestId<HTMLInputElement>('knowledge-edit-mask-personal');
    expect(secrets.checked).toBe(false);
    expect(personal.checked).toBe(false);
    expect(screen.getByTestId('knowledge-edit-mask-note').textContent).toBe(
      'Algılama her zaman sayar, değer gösterilmez.',
    );
    await user.click(personal);
    await user.click(screen.getByTestId('knowledge-edit-save'));
    expect(update).toHaveBeenCalledWith(SOURCE_ID, {
      options: { ...knowledgeSource().options, maskPersonalData: true },
    });
  });

  it('a dump source offers the policy choice and no codeDocs', () => {
    open(jiraDumpSource());
    expect(screen.getByTestId('knowledge-edit-form').dataset.sourceId).toBe(JIRA_SOURCE_ID);
    expect(
      screen.getByTestId<HTMLInputElement>('knowledge-edit-policy-external_model_allowed').checked,
    ).toBe(true);
    expect(screen.queryByTestId('knowledge-edit-code-docs')).toBeNull();
  });
});
