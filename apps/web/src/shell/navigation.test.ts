import { describe, expect, it } from 'vitest';
import { allNavItems, conversationIdForPath, navItemForPath } from './navigation';

const idFor = (path: string) => navItemForPath(path)?.id;

describe('navItemForPath', () => {
  it('matches every navigation entry by its own path, with or without a trailing slash', () => {
    for (const item of allNavItems) {
      expect(idFor(item.to), item.to).toBe(item.id);
      if (item.to !== '/') expect(idFor(`${item.to}/`), item.to).toBe(item.id);
    }
  });

  it('keeps the section highlighted on its sub-routes', () => {
    expect(idFor('/skills/giris-testi')).toBe('skills');
    expect(idFor('/skills/giris-testi/')).toBe('skills');
    expect(idFor('/agents/ui-uzmani')).toBe('agents');
    expect(idFor('/runs/run-1')).toBe('runs');
    expect(idFor('/runs/run-1/')).toBe('runs');
    expect(idFor('/environments')).toBe('environments');
    expect(idFor('/runs-old')).toBeUndefined();
  });

  it('treats a conversation as Skill Mode', () => {
    expect(idFor('/')).toBe('skill-mode');
    expect(idFor('/c/abc-123')).toBe('skill-mode');
    expect(idFor('/c/abc-123/')).toBe('skill-mode');
    expect(conversationIdForPath('/c/abc-123')).toBe('abc-123');
  });

  it('does not match on a shared prefix of the name, nor an unknown page', () => {
    expect(idFor('/skills-old')).toBeUndefined();
    expect(idFor('/agentsmith')).toBeUndefined();
    expect(idFor('/boyle-bir-sayfa-yok')).toBeUndefined();
    expect(idFor('/c')).toBeUndefined();
    expect(idFor('/c/a/b')).toBeUndefined();
  });

  it('prefers the longest entry when one path is below another', () => {
    // Development entries live under /dev/…; each is its own destination.
    expect(idFor('/dev/workspace')).toBe('dev-workspace');
    expect(idFor('/dev/design-system')).toBe('dev-design-system');
  });
});
