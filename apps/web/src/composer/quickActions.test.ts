import { DRAFT_MAX_LENGTH } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import {
  findPlaceholder,
  insertTemplate,
  parseTemplate,
  QUICK_ACTION_IDS,
  quickActions,
} from './quickActions';

describe('parseTemplate', () => {
  it('keeps the angle-bracket token in the text and reports its range', () => {
    const parsed = parseTemplate('<JIRA-KAYDI> kaydını test et.');
    expect(parsed.text).toBe('<JIRA-KAYDI> kaydını test et.');
    expect(parsed.text.slice(parsed.start, parsed.end)).toBe('<JIRA-KAYDI>');
  });

  it('handles a placeholder in the middle of the sentence', () => {
    const parsed = parseTemplate(
      "Yeni bir skill oluştur: <skill'in ne yapacağını yaz>. Adımları tanımla.",
    );
    expect(parsed.text.slice(parsed.start, parsed.end)).toBe("<skill'in ne yapacağını yaz>");
  });

  it('puts a collapsed cursor at the end when there is no placeholder', () => {
    expect(parseTemplate('Düz metin')).toEqual({ text: 'Düz metin', start: 9, end: 9 });
  });
});

describe('findPlaceholder', () => {
  it('finds a token that is still unfilled and ignores ordinary comparisons', () => {
    expect(findPlaceholder('<uygulama adresi> adresini test et')).toBe('<uygulama adresi>');
    expect(findPlaceholder('MOB-1245 kaydını test et')).toBeNull();
    expect(findPlaceholder('yanıt süresi < 200 ms olmalı')).toBeNull();
    expect(findPlaceholder('a <\nb> c')).toBeNull();
  });
});

describe('insertTemplate', () => {
  const jira = '<JIRA-KAYDI> kaydını test et.';
  const app = '<uygulama adresi> adresini test et.';

  it('replaces an empty or whitespace-only composer', () => {
    for (const current of ['', '  \n ']) {
      const result = insertTemplate(current, '<X> test et');
      expect(result).toEqual({ text: '<X> test et', selectionStart: 0, selectionEnd: 3 });
    }
  });

  it('replaces a template the user has not touched', () => {
    const result = insertTemplate(jira, app, DRAFT_MAX_LENGTH, [jira, app]);
    expect(result?.text).toBe(app);
    expect(result?.text.slice(result.selectionStart, result.selectionEnd)).toBe(
      '<uygulama adresi>',
    );
    // Trailing whitespace is not "the user's own text".
    expect(insertTemplate(`${jira}\n`, app, DRAFT_MAX_LENGTH, [jira, app])?.text).toBe(app);
  });

  it('appends as a new paragraph once the user has typed their own text', () => {
    const edited = jira.replace('<JIRA-KAYDI>', 'MOB-1245');
    const result = insertTemplate(edited, app, DRAFT_MAX_LENGTH, [jira, app]);
    expect(result?.text).toBe(`${edited}\n\n${app}`);
    expect(result?.text.slice(result.selectionStart, result.selectionEnd)).toBe(
      '<uygulama adresi>',
    );

    const own = insertTemplate('Önce giriş akışına bak.\n', 'Sonra <adres> aç', DRAFT_MAX_LENGTH, [
      jira,
    ]);
    expect(own?.text).toBe('Önce giriş akışına bak.\n\nSonra <adres> aç');
  });

  it('refuses a template that would exceed the draft limit', () => {
    expect(insertTemplate('a'.repeat(DRAFT_MAX_LENGTH - 5), '<uzun> şablon')).toBeNull();
    expect(insertTemplate('', 'abcdef', 5)).toBeNull();
    expect(insertTemplate('', 'abcde', 5)?.text).toBe('abcde');
  });
});

describe('quick actions', () => {
  // K-452: three described starts first (two of them new), then the five that were here before.
  it('defines exactly the eight actions the test hooks expect', () => {
    expect(quickActions.map((action) => action.id)).toEqual([
      'jira',
      'scenario',
      'knowledge',
      'app',
      'api',
      'skill',
      'agent',
      'run-skill',
    ]);
    expect(QUICK_ACTION_IDS).toHaveLength(8);
  });

  it('gives every action a Turkish label and a template with exactly one angle-bracket token', () => {
    for (const action of quickActions) {
      const label = t(action.labelKey);
      const template = t(action.templateKey);
      expect(label, action.id).not.toBe(action.labelKey);
      expect(template.match(/<[^<>]+>/g), action.id).toHaveLength(1);
      expect(template, action.id).not.toMatch(/\[\[|\]\]/);

      const result = insertTemplate('', template);
      expect(result, action.id).not.toBeNull();
      const selected = result!.text.slice(result!.selectionStart, result!.selectionEnd);
      expect(selected, action.id).toMatch(/^<.+>$/);
      expect(result!.text.length, action.id).toBeGreaterThan(40);
    }
  });

  it('says "ajan" and "API\'yi test et", never the English or the stiff form', () => {
    expect(t('quickActions.agent.label')).toBe('Ajan oluştur');
    expect(t('quickActions.agent.template')).toMatch(/^Yeni bir ajan oluştur/);
    expect(t('quickActions.api.label')).toBe("API'yi test et");
  });
});
