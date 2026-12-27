import { describe, expect, it } from 'vitest';
import { jiraDefectDraft, jiraWriteApproval } from '../test/jira';
import {
  draftForCase,
  draftFormProblem,
  draftPatch,
  formOf,
  initialTarget,
  isPreviewCurrent,
  issueHref,
  liveApproval,
  pendingWrite,
  targetOf,
  textToSteps,
  writtenText,
  type TargetForm,
} from './model';

const at = (second: number) => `2026-12-19T10:00:${String(second).padStart(2, '0')}.000Z`;

describe('draft of a failed test', () => {
  it('prefers the open or published draft; a cancelled one only when there is nothing else', () => {
    const cancelled = jiraDefectDraft('d-old', { status: 'cancelled', createdAt: at(1) });
    const open = jiraDefectDraft('d-open', { createdAt: at(2) });
    const newerCancelled = jiraDefectDraft('d-new', { status: 'cancelled', createdAt: at(3) });
    const other = jiraDefectDraft('d-other', { caseId: 'case-9', createdAt: at(4) });
    expect(draftForCase([cancelled, open, newerCancelled, other], 'case-1')?.id).toBe('d-open');
    expect(draftForCase([cancelled, newerCancelled, other], 'case-1')?.id).toBe('d-new');
    expect(draftForCase([other], 'case-1')).toBeNull();
  });

  it('sends only what changed, and nothing when nothing did', () => {
    const draft = jiraDefectDraft();
    expect(draftPatch(draft, formOf(draft))).toBeNull();
    expect(
      draftPatch(draft, {
        ...formOf(draft),
        title: '  Yeni başlık ',
        steps: 'Ürün sayfasını aç\n\n  Sepete ekle  \nSepeti aç',
      }),
    ).toEqual({ title: 'Yeni başlık', steps: ['Ürün sayfasını aç', 'Sepete ekle', 'Sepeti aç'] });
    expect(textToSteps(' \n a \n\n b ')).toEqual(['a', 'b']);
  });

  it('carries the preconditions as they are typed, and only when they changed', () => {
    const draft = jiraDefectDraft('jd-1', { preconditions: 'Giriş yapılmış hesap' });
    expect(formOf(draft).preconditions).toBe('Giriş yapılmış hesap');
    expect(draftPatch(draft, formOf(draft))).toBeNull();
    expect(draftPatch(draft, { ...formOf(draft), preconditions: 'a\nb' })).toEqual({
      preconditions: 'a\nb',
    });
    // Clearing them is a change too: the server then writes "belirtilmedi".
    expect(draftPatch(draft, { ...formOf(draft), preconditions: '' })).toEqual({
      preconditions: '',
    });
    // A draft of an older server has none: the contract's default is the empty text.
    expect(formOf(jiraDefectDraft()).preconditions).toBe('');
  });

  it('refuses what the contract would refuse', () => {
    const form = formOf(jiraDefectDraft());
    expect(draftFormProblem(form)).toBeNull();
    expect(draftFormProblem({ ...form, title: '   ' })).toBe('title_empty');
    expect(draftFormProblem({ ...form, steps: 'x'.repeat(501) })).toBe('step_too_long');
    expect(
      draftFormProblem({ ...form, steps: Array.from({ length: 51 }, () => 'a').join('\n') }),
    ).toBe('too_many_steps');
  });
});

describe('approvals', () => {
  it('names the write whose outcome is unknown, and the one approval that can be executed', () => {
    const old = jiraWriteApproval('a1', { status: 'invalidated', createdAt: at(1) });
    const approved = jiraWriteApproval('a2', { createdAt: at(2) });
    expect(pendingWrite([old, approved])).toBeNull();
    expect(liveApproval([old, approved])?.id).toBe('a2');

    const ambiguous = jiraWriteApproval('a3', { status: 'ambiguous', createdAt: at(3) });
    expect(pendingWrite([old, ambiguous])?.id).toBe('a3');
    expect(liveApproval([old, ambiguous])?.id).toBe('a3');
    expect(pendingWrite([jiraWriteApproval('a4', { status: 'executing' })])?.id).toBe('a4');

    for (const status of ['consumed', 'failed', 'invalidated'] as const)
      expect(liveApproval([jiraWriteApproval('a', { status })])).toBeNull();
  });
});

describe('write target', () => {
  const form: TargetForm = {
    connectionId: 'jc-1',
    operation: 'comment',
    issueKey: ' demo-1 ',
    projectKey: '',
    issueType: 'Bug',
  };

  it('starts from the issue the run is linked to, as a comment', () => {
    expect(initialTarget(jiraDefectDraft(), [{ id: 'jc-1' }])).toEqual({
      connectionId: 'jc-1',
      operation: 'comment',
      issueKey: 'DEMO-1',
      projectKey: 'DEMO',
      issueType: 'Bug',
    });
    // A draft whose connection no longer exists does not name it.
    expect(initialTarget(jiraDefectDraft(), [{ id: 'jc-2' }]).connectionId).toBe('jc-2');
    expect(initialTarget(jiraDefectDraft(), []).connectionId).toBeNull();
  });

  it('is exact or it is no target', () => {
    expect(targetOf(form).target).toEqual({
      connectionId: 'jc-1',
      operation: 'comment',
      issueKey: 'DEMO-1',
    });
    expect(targetOf({ ...form, issueKey: 'DEMO' }).problem).toBe('issue_key');
    expect(targetOf({ ...form, connectionId: null }).problem).toBe('no_connection');
    const create = { ...form, operation: 'create_issue' as const };
    expect(targetOf(create).problem).toBe('project_key');
    expect(targetOf({ ...create, projectKey: 'demo', issueType: ' ' }).problem).toBe('issue_type');
    expect(targetOf({ ...create, projectKey: 'demo' }).target).toEqual({
      connectionId: 'jc-1',
      operation: 'create_issue',
      projectKey: 'DEMO',
      issueType: 'Bug',
    });
  });

  it('a preview stands only for the draft content and the target it was made for', () => {
    const draft = jiraDefectDraft();
    const preview = {
      draftId: draft.id,
      target: {
        connectionId: 'jc-1',
        operation: 'comment' as const,
        issueKey: 'DEMO-1',
        projectKey: null,
        issueType: null,
      },
      siteOrigin: 'https://ornek.atlassian.net',
      method: 'POST' as const,
      path: '/rest/api/3/issue/DEMO-1/comment',
      body: '{}',
      contentHash: 'c'.repeat(64),
      idempotencyKey: 'b'.repeat(16),
      writesEnabled: true,
      blockers: [],
      blockerReasons: [],
    };
    const shown = { preview, draftHash: draft.contentHash };
    expect(isPreviewCurrent(shown, draft, form)).toBe(true);
    expect(isPreviewCurrent(null, draft, form)).toBe(false);
    // The draft was edited: its hash moved on.
    expect(isPreviewCurrent(shown, { contentHash: 'd'.repeat(64) }, form)).toBe(false);
    // The form names another issue, another operation, or nothing valid.
    expect(isPreviewCurrent(shown, draft, { ...form, issueKey: 'DEMO-2' })).toBe(false);
    expect(isPreviewCurrent(shown, draft, { ...form, operation: 'create_issue' })).toBe(false);
    expect(isPreviewCurrent(shown, draft, { ...form, issueKey: 'x' })).toBe(false);
  });
});

describe('the text a write would put into Jira', () => {
  const doc = (...lines: string[]) => ({
    type: 'doc',
    version: 1,
    content: lines.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
  });

  it('flattens an ADF comment to its lines', () => {
    expect(
      writtenText(JSON.stringify({ body: doc('Başlık', '<script>x</script>', 'Son') })),
    ).toEqual([{ label: 'body', text: 'Başlık\n<script>x</script>\nSon' }]);
  });

  it('keeps a Data Center text body as it is', () => {
    expect(writtenText(JSON.stringify({ body: 'satır 1\nsatır 2' }))).toEqual([
      { label: 'body', text: 'satır 1\nsatır 2' },
    ]);
  });

  it('lists the fields of a new issue', () => {
    const text = writtenText(
      JSON.stringify({
        fields: {
          project: { key: 'DEMO' },
          issuetype: { name: 'Bug' },
          summary: 'Başlık',
          description: doc('a', 'b'),
          labels: ['jarqa-abc'],
        },
      }),
    );
    expect(text).toEqual([
      { label: 'project', text: 'DEMO' },
      { label: 'issuetype', text: 'Bug' },
      { label: 'summary', text: 'Başlık' },
      { label: 'description', text: 'a\nb' },
      { label: 'labels', text: 'jarqa-abc' },
    ]);
  });

  it('is null for a body that is not JSON: it is then shown raw', () => {
    expect(writtenText('düz metin')).toBeNull();
    expect(writtenText('[]')).toBeNull();
  });
});

describe('the address of the draft`s issue', () => {
  it('is a link only on the registered site of the draft`s connection', () => {
    const site = 'https://ornek.atlassian.net';
    expect(issueHref(`${site}/browse/DEMO-1`, site)).toBe(`${site}/browse/DEMO-1`);
    expect(issueHref(`${site}/browse/DEMO-1`, `${site}/`)).toBe(`${site}/browse/DEMO-1`);
    // A Data Center site under a context path: only addresses below that path.
    expect(
      issueHref('https://dc.example.test/jira/browse/X-1', 'https://dc.example.test/jira'),
    ).toBe('https://dc.example.test/jira/browse/X-1');
    expect(
      issueHref('https://dc.example.test/other/browse/X-1', 'https://dc.example.test/jira'),
    ).toBeNull();
    // Another site, a look-alike host, credentials in the address, another scheme: no link.
    expect(issueHref('https://evil.example.test/browse/DEMO-1', site)).toBeNull();
    expect(issueHref('https://ornek.atlassian.net.evil.test/browse/DEMO-1', site)).toBeNull();
    expect(issueHref('https://u:p@ornek.atlassian.net/browse/DEMO-1', site)).toBeNull();
    expect(issueHref('javascript:alert(1)', site)).toBeNull();
    expect(issueHref(null, site)).toBeNull();
    expect(issueHref(`${site}/browse/DEMO-1`, null)).toBeNull();
  });
});
