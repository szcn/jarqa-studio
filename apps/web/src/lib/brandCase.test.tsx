import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { brandCase } from './brandCase';

const html = (text: string) => render(<p>{brandCase(text)}</p>).container.querySelector('p')!;

describe('K-451: product names inside an upper-cased Turkish label', () => {
  it('a name alone is marked as English, so it is upper-cased "JIRA" and not "JİRA"', () => {
    const p = html('Jira');
    expect(p.innerHTML).toBe('<span lang="en">Jira</span>');
  });

  it('in a mixed label only the name is marked; the Turkish words keep Turkish casing', () => {
    const p = html("Jira'dan gelen içerik");
    expect(p.innerHTML).toBe('<span lang="en">Jira</span>\'dan gelen içerik');
    expect(html('Skill Mode · yeni sohbet').innerHTML).toBe(
      '<span lang="en">Skill</span> Mode · yeni sohbet',
    );
    expect(html('Android cihazı · iOS simülatörü').querySelectorAll('[lang="en"]')).toHaveLength(2);
    // Written in lower case inside a sentence, the suffix stays Turkish ("SKILL'LERİ").
    expect(html("Ajanın skill'leri").innerHTML).toBe('Ajanın <span lang="en">skill</span>\'leri');
  });

  it('a Turkish label, a word that only contains a name, and a non-string are left alone', () => {
    expect(html('Bağlantılar').innerHTML).toBe('Bağlantılar');
    expect(html('Skillsiz iş').innerHTML).toBe('Skillsiz iş');
    expect(brandCase(undefined)).toBeUndefined();
    const node = <b>Jira</b>;
    expect(brandCase(node)).toBe(node);
  });
});
