import type { PreviewSkillEditResponse, SkillDetail } from '@studio/contracts';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { skillsApi } from '../api/skills';
import { t } from '../i18n';
import { skillDetail } from '../test/definitions';
import { rebaseOps, useSkillEditor } from './useSkillEditor';

const conflict = (kind: string) =>
  new ApiClientError('api', 'çakışma', {
    status: 409,
    code: 'conflict',
    details: [{ path: 'kind', message: kind }],
  });

function preview(detail: SkillDetail, markdown: string, valid = true): PreviewSkillEditResponse {
  return {
    markdown,
    document: detail.document,
    issues: valid ? [] : [{ severity: 'error', code: 'body.empty', message: 'Gövde boş' }],
    valid,
  };
}

const RULE = [
  { op: 'add_section', kind: 'rules', heading: 'Kurallar', markdown: '- kural' },
] as const;

afterEach(() => queryClient.clear());

describe('useSkillEditor', () => {
  it('builds the working copy from the server preview and chains operations on it', async () => {
    const detail = skillDetail('s', { skill: { revision: 3 } });
    const previewEdit = vi
      .spyOn(skillsApi, 'previewEdit')
      .mockResolvedValueOnce(preview(detail, 'SUNUCU METNİ 1'))
      .mockResolvedValueOnce(preview(detail, 'SUNUCU METNİ 2'));
    const { result } = renderHook(() => useSkillEditor(detail));
    expect(result.current.dirty).toBe(false);

    await act(async () => expect(await result.current.applyOps([...RULE])).toBe(true));
    expect(previewEdit).toHaveBeenLastCalledWith(detail.markdown, RULE);
    expect(result.current.working).toMatchObject({ markdown: 'SUNUCU METNİ 1', base: 3 });

    await act(() => result.current.applyOps([{ op: 'remove_step', index: 0 }]));
    // The second operation is applied to the text the first one produced.
    expect(previewEdit).toHaveBeenLastCalledWith('SUNUCU METNİ 1', [
      { op: 'remove_step', index: 0 },
    ]);
    expect(result.current.working?.ops).toHaveLength(2);
  });

  it('saves the server-made text with the base revision and the note, then is clean', async () => {
    const detail = skillDetail('s', { skill: { revision: 3 } });
    const saved = skillDetail('s', { skill: { revision: 4 }, markdown: 'SUNUCU METNİ' });
    vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue(preview(detail, 'SUNUCU METNİ'));
    const update = vi.spyOn(skillsApi, 'update').mockResolvedValue(saved);
    const { result } = renderHook(() => useSkillEditor(detail));
    await act(() => result.current.applyOps([...RULE]));
    await act(async () => expect(await result.current.save('  not  ')).toBe(true));
    expect(update).toHaveBeenCalledWith('s', {
      markdown: 'SUNUCU METNİ',
      baseRevision: 3,
      note: 'not',
    });
    expect(result.current.working).toBeNull();
    expect(queryClient.getQueryData(definitionKeys.skill('s'))).toEqual(saved);
  });

  it('keeps the changes and reports staleness when the save loses to another one', async () => {
    const detail = skillDetail('s', { skill: { revision: 3 } });
    vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue(preview(detail, 'BENİM'));
    vi.spyOn(skillsApi, 'update').mockRejectedValue(conflict('stale_revision'));
    const { result } = renderHook(() => useSkillEditor(detail));
    await act(() => result.current.applyOps([...RULE]));
    await act(async () => expect(await result.current.save('')).toBe(false));
    expect(result.current.stale).toBe(true);
    expect(result.current.working?.markdown).toBe('BENİM');
    expect(result.current.failure).toBeNull();
  });

  it('notices a newer revision arriving while there are unsaved changes, and can replay them', async () => {
    const first = skillDetail('s', { skill: { revision: 3 } });
    const newer = skillDetail('s', { skill: { revision: 4 }, markdown: 'BAŞKASININ METNİ' });
    const previewEdit = vi
      .spyOn(skillsApi, 'previewEdit')
      .mockResolvedValueOnce(preview(first, 'BENİM'))
      .mockResolvedValueOnce(preview(newer, 'BAŞKASININ METNİ + BENİM'));
    const { result, rerender } = renderHook(({ detail }) => useSkillEditor(detail), {
      initialProps: { detail: first },
    });
    await act(() => result.current.applyOps([...RULE]));
    expect(result.current.stale).toBe(false);

    rerender({ detail: newer }); // skill.changed → the detail was read again
    expect(result.current.stale).toBe(true);

    await act(async () => expect(await result.current.reapply()).toBe(true));
    expect(previewEdit).toHaveBeenLastCalledWith('BAŞKASININ METNİ', RULE);
    expect(result.current.stale).toBe(false);
    expect(result.current.working).toMatchObject({ markdown: 'BAŞKASININ METNİ + BENİM', base: 4 });
  });

  it('replays a section edit without undoing what someone else saved in that section', async () => {
    const section = (markdown: string) => ({
      id: 'kurallar',
      kind: 'rules' as const,
      heading: 'Kurallar',
      level: 2,
      markdown,
      startLine: 1,
      endLine: 2,
    });
    const base = skillDetail('s', { skill: { revision: 3 } });
    const first: SkillDetail = {
      ...base,
      document: { ...base.document, sections: [section('- eski\n')] },
    };
    const newer: SkillDetail = {
      ...first,
      skill: { ...first.skill, revision: 4 },
      markdown: 'YENİ',
      document: { ...first.document, sections: [section('- eski\n- başkasının\n')] },
    };
    const previewEdit = vi
      .spyOn(skillsApi, 'previewEdit')
      .mockResolvedValue(preview(first, 'ÖNİZLEME'));
    const { result, rerender } = renderHook(({ detail }) => useSkillEditor(detail), {
      initialProps: { detail: first },
    });
    // The visual editor sends the whole section body, written against the file it started from.
    const mine = { op: 'set_section', id: 'kurallar', markdown: '- eski\n- benim\n' } as const;
    await act(() => result.current.applyOps([mine]));
    expect(result.current.working?.baseSections).toEqual({ kurallar: '- eski\n' });

    rerender({ detail: newer });
    await act(async () => expect(await result.current.reapply()).toBe(true));
    // Sent as it was, `mine` would delete "- başkasının". Only the added line is applied.
    expect(previewEdit).toHaveBeenLastCalledWith('YENİ', [
      { op: 'set_section', id: 'kurallar', markdown: '- eski\n- başkasının\n- benim\n' },
    ]);
    expect(result.current.working).toMatchObject({
      base: 4,
      baseSections: { kurallar: '- eski\n- başkasının\n' },
    });
  });

  it('rebases several edits of one section in order and leaves other operations alone', () => {
    const step = { op: 'add_step', title: 'Adım' } as const;
    const added = { op: 'set_section', id: 'yeni', markdown: 'bu oturumun bölümü' } as const;
    expect(
      rebaseOps(
        [
          { op: 'set_section', id: 'k', markdown: '- a\n- benim 1\n' },
          step,
          { op: 'set_section', id: 'k', markdown: '- benim 1\n' },
          added,
          { op: 'set_section', id: 'silinen', markdown: 'x' },
        ],
        { k: '- a\n', silinen: 'eski' },
        { k: '- a\n- onların\n' },
      ),
    ).toEqual([
      { op: 'set_section', id: 'k', markdown: '- a\n- onların\n- benim 1\n' },
      step,
      // The second edit removed "- a": removed from the merged text, their line stays.
      { op: 'set_section', id: 'k', markdown: '- onların\n- benim 1\n' },
      added,
      // The section is gone from the newest file: sent as it is, the server says so.
      { op: 'set_section', id: 'silinen', markdown: 'x' },
    ]);
  });

  it('reports a refused operation and leaves the working copy as it was', async () => {
    const detail = skillDetail('s');
    vi.spyOn(skillsApi, 'previewEdit').mockRejectedValue(
      new ApiClientError('api', 'Değişiklik uygulanamadı', {
        status: 400,
        code: 'validation_failed',
        details: [{ path: 'body.ops.0', message: 'Bölüm bulunamadı: yok' }],
      }),
    );
    const { result } = renderHook(() => useSkillEditor(detail));
    await act(async () => expect(await result.current.applyOps([...RULE])).toBe(false));
    expect(result.current.working).toBeNull();
    expect(result.current.failure).toEqual({
      message: 'Değişiklik uygulanamadı',
      details: ['Bölüm bulunamadı: yok'],
    });
  });

  it('says the server is unreachable instead of showing a transport message', async () => {
    const detail = skillDetail('s');
    vi.spyOn(skillsApi, 'previewEdit').mockRejectedValue(new ApiClientError('network', 'fetch'));
    const { result } = renderHook(() => useSkillEditor(detail));
    await act(() => result.current.applyOps([...RULE]));
    expect(result.current.failure?.message).toBe(t('skills.errors.unreachable'));
  });

  it('validates the working text on the server and counts the findings', async () => {
    const detail = skillDetail('s');
    vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue(preview(detail, 'METİN'));
    const validate = vi.spyOn(skillsApi, 'validate').mockResolvedValue({
      document: detail.document,
      valid: false,
      issues: [
        { severity: 'error', code: 'body.empty', message: 'Gövde boş' },
        { severity: 'warning', code: 'line.too_long', message: 'Uzun satır' },
      ],
    });
    const { result } = renderHook(() => useSkillEditor(detail));
    await act(() => result.current.applyOps([...RULE]));
    await act(() => result.current.validate());
    expect(validate).toHaveBeenCalledWith('METİN');
    await waitFor(() =>
      expect(result.current.validation).toEqual({ valid: false, errors: 1, warnings: 1 }),
    );
    expect(result.current.working?.valid).toBe(false);
  });

  it('discard drops the working copy without touching the server', async () => {
    const detail = skillDetail('s');
    vi.spyOn(skillsApi, 'previewEdit').mockResolvedValue(preview(detail, 'METİN'));
    const update = vi.spyOn(skillsApi, 'update');
    const { result } = renderHook(() => useSkillEditor(detail));
    await act(() => result.current.applyOps([...RULE]));
    act(() => result.current.discard());
    expect(result.current.dirty).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});
