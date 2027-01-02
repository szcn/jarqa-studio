import { describe, expect, it } from 'vitest';
import { allNavItems, conversationIdForPath, navItemForPath, recentChatNavId } from './navigation';

const idFor = (path: string, recent?: string[]) => navItemForPath(path, recent)?.id;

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

  it('K-450: /chats is "Tüm sohbetler"; the start page is still Skill Mode', () => {
    expect(idFor('/')).toBe('skill-mode');
    expect(idFor('/chats')).toBe('chats');
    expect(idFor('/chats/')).toBe('chats');
    expect(navItemForPath('/chats')?.label()).toBe('Tüm sohbetler');
    expect(allNavItems.map((item) => item.id)).toContain('chats');
  });

  it('K-450: a conversation is its own row when it is among the last ones, otherwise "Tüm sohbetler"', () => {
    expect(conversationIdForPath('/c/abc-123')).toBe('abc-123');
    // Not among the sidebar's last conversations (or none are known yet).
    expect(idFor('/c/abc-123')).toBe('chats');
    expect(idFor('/c/abc-123/')).toBe('chats');
    expect(idFor('/c/abc-123', ['x', 'y', 'z'])).toBe('chats');
    // Among them: the row itself, never Skill Mode and never the table.
    expect(idFor('/c/abc-123', ['x', 'abc-123'])).toBe(recentChatNavId('abc-123'));
    expect(idFor('/c/abc-123/', ['abc-123'])).toBe(recentChatNavId('abc-123'));
    expect(navItemForPath('/c/abc-123', ['abc-123'])?.to).toBe('/c/abc-123');
    // The id is compared decoded, as the list holds it.
    expect(idFor('/c/a%20b', ['a b'])).toBe(recentChatNavId('a b'));
    // The last conversations change nothing for any other page.
    expect(idFor('/runs/run-1', ['run-1'])).toBe('runs');
    expect(idFor('/', ['abc-123'])).toBe('skill-mode');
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
