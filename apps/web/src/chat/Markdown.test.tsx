import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { Markdown, safeUrl } from './Markdown';

function draw(text: string): HTMLElement {
  return render(<Markdown text={text} />).container;
}

/** No output may carry an inline style (CSP) or an element that could run or load anything. */
function expectInert(container: HTMLElement) {
  expect(container.querySelector('[style]')).toBeNull();
  // The only svg allowed is the copy button's own icon.
  expect(
    container.querySelector(
      'script, style, iframe, img, object, embed, svg:not(.lucide), form, link, meta',
    ),
  ).toBeNull();
  for (const element of container.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      expect(attribute.name.startsWith('on'), `${element.tagName} ${attribute.name}`).toBe(false);
    }
  }
}

const EVERYTHING = `# Başlık 1

## Başlık 2

Bir paragraf, **kalın**, *eğik*, ~~üstü çizili~~ ve \`satır içi kod\`.

- bir
- iki
  - iç içe
    1. derin

1. ilk
2. ikinci

- [x] bitti
- [ ] bekliyor

| Ad | Değer | Not |
| :-- | :-: | --: |
| a | 1 | sol |

> alıntı

---

[bağlantı](https://example.com/yol)

\`\`\`ts
const x: number = 1;
\`\`\`

![resim](https://example.com/a.png)

Dipnotlu metin[^1].

[^1]: Dipnot.
`;

describe('Markdown: element types', () => {
  it('draws headings at every level, one level below the page heading (B71-09)', () => {
    const container = draw('# Bir\n\n## İki\n\n### Üç\n\n#### Dört\n\n##### Beş\n\n###### Altı');
    for (const [level, name] of ['Bir', 'İki', 'Üç', 'Dört', 'Beş', 'Altı'].entries()) {
      expect(screen.getByRole('heading', { level: Math.min(level + 2, 6), name })).toBeTruthy();
    }
    // The model's text never adds a second h1 to the page.
    expect(container.querySelector('h1')).toBeNull();
  });

  it('draws paragraphs with bold, italic and strikethrough', () => {
    const container = draw('İlk paragraf.\n\nİkinci **kalın** ve *eğik* ve ~~silinmiş~~.');
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelector('strong')?.textContent).toBe('kalın');
    expect(container.querySelector('em')?.textContent).toBe('eğik');
    expect(container.querySelector('del')?.textContent).toBe('silinmiş');
  });

  it('draws unordered, ordered and nested lists', () => {
    const container = draw('- bir\n- iki\n  1. iç bir\n  2. iç iki\n\n5. beş\n6. altı');
    const outer = container.querySelector('ul');
    expect(outer?.querySelectorAll(':scope > li')).toHaveLength(2);
    const nested = outer?.querySelector('li > ol');
    expect(nested?.querySelectorAll('li')).toHaveLength(2);
    const ordered = container.querySelector('.markdown > ol');
    expect(ordered?.getAttribute('start')).toBe('5');
    expect(ordered?.querySelectorAll('li')).toHaveLength(2);
  });

  it('draws task lists as disabled, labelled checkboxes', () => {
    draw('- [x] bitti\n- [ ] bekliyor');
    const done = screen.getByRole('checkbox', { name: t('markdown.taskDone') });
    const open = screen.getByRole('checkbox', { name: t('markdown.taskOpen') });
    expect((done as HTMLInputElement).checked).toBe(true);
    expect((open as HTMLInputElement).checked).toBe(false);
    expect((done as HTMLInputElement).disabled).toBe(true);
    expect((open as HTMLInputElement).disabled).toBe(true);
  });

  it('K-463: a table wraps its cells and is as wide as its box; only a really wide one scrolls (what jsdom can show: the classes)', () => {
    draw(
      '| Test | Sonuç |\n| --- | --- |\n| giris_formu_bos_parola_ile_gonderilemez | https://ornek.example/cok/uzun/bir/adres |',
    );
    const region = screen.getByRole('region', { name: t('markdown.tableRegion') });
    // The box scrolls by itself, is a stop for the keyboard, and is never wider than the page.
    expect(region.className).toContain('overflow-x-auto');
    expect(region.className).toContain('max-w-full');
    expect(region.getAttribute('tabindex')).toBe('0');
    const table = within(region).getByRole('table');
    // Not as wide as its unwrapped content (`w-max`): as wide as the box, and the cells wrap.
    expect(table.className.split(' ')).toContain('w-full');
    expect(table.className).not.toContain('w-max');
    for (const cell of [
      ...within(table).getAllByRole('columnheader'),
      ...within(table).getAllByRole('cell'),
    ]) {
      // A long address or a name with underscores breaks where the column ends…
      expect(cell.className).toContain('[overflow-wrap:anywhere]');
      // …but no column is squeezed below a readable width: many columns scroll instead.
      expect(cell.className.split(' ')).toContain('min-w-24');
      expect(cell.className).not.toContain('whitespace-nowrap');
    }
  });

  it('draws GFM tables with alignment as classes, inside their own scroller', () => {
    const container = draw('| Ad | Orta | Sağ |\n| :-- | :-: | --: |\n| a | b | c |');
    const region = screen.getByRole('region', { name: t('markdown.tableRegion') });
    expect(region.className).toContain('overflow-x-auto');
    expect(region.className).toContain('max-w-full');
    const table = within(region).getByRole('table');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Ad', 'Orta', 'Sağ']);
    const cells = within(table).getAllByRole('cell');
    expect(cells.map((cell) => cell.textContent)).toEqual(['a', 'b', 'c']);
    expect(cells[0]?.className).toContain('text-left');
    expect(cells[1]?.className).toContain('text-center');
    expect(cells[2]?.className).toContain('text-right');
    expect(container.querySelector('[style], [align]')).toBeNull();
  });

  it('draws inline code, blockquote and horizontal rule', () => {
    const container = draw('Bir `kod` parçası.\n\n> alıntı metni\n\n---\n\nson');
    expect(container.querySelector('p > code')?.textContent).toBe('kod');
    expect(container.querySelector('blockquote')?.textContent).toContain('alıntı metni');
    expect(container.querySelectorAll('hr')).toHaveLength(1);
  });

  it('draws a fenced block without a language as plain text in a code well', () => {
    const container = draw('```\nyalın <b>metin</b>\n```');
    const code = container.querySelector('pre > code');
    expect(code?.textContent).toBe('yalın <b>metin</b>');
    expect(code?.querySelector('span')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });
});

describe('Markdown: code blocks', () => {
  it('highlights a fenced block with class names for a known language', () => {
    const container = draw('```ts\nconst x: number = 1; // not\n```');
    const code = container.querySelector('pre > code');
    expect(code?.textContent).toBe('const x: number = 1; // not');
    expect(code?.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(code?.querySelector('.hljs-number')?.textContent).toBe('1');
    expect(code?.querySelector('.hljs-comment')?.textContent).toBe('// not');
    expect(screen.getByText('ts')).toBeTruthy();
    expectInert(container);
  });

  it.each([
    ['js', 'const a = 1;', '.hljs-keyword'],
    ['json', '{"a": 1}', '.hljs-attr'],
    ['bash', 'echo "selam"', '.hljs-string'],
    ['sh', 'echo "selam"', '.hljs-string'],
    ['shell', 'echo "selam"', '.hljs-string'],
    ['python', 'def f():\n    return 1', '.hljs-keyword'],
    ['py', 'def f():\n    return 1', '.hljs-keyword'],
    ['sql', 'SELECT 1 FROM t', '.hljs-keyword'],
    ['yaml', 'a: 1', '.hljs-attr'],
    ['yml', 'a: 1', '.hljs-attr'],
    ['html', '<p class="a">x</p>', '.hljs-name'],
    ['css', '.a { color: red; }', '.hljs-selector-class'],
    ['diff', '-eski\n+yeni', '.hljs-addition'],
    ['tsx', 'const a = <b>x</b>;', '.hljs-keyword'],
    ['TS', 'const a = 1;', '.hljs-keyword'],
  ])('registers %s', (language, source, selector) => {
    const container = draw(`\`\`\`${language}\n${source}\n\`\`\``);
    const code = container.querySelector('pre > code');
    expect(code?.querySelector(selector)).not.toBeNull();
    expect(code?.textContent).toBe(source);
    expectInert(container);
  });

  it('draws an unknown language as plain text and keeps its label', () => {
    const container = draw('```brainfuck\n+++.\n```');
    const code = container.querySelector('pre > code');
    expect(code?.textContent).toBe('+++.');
    expect(code?.querySelector('span')).toBeNull();
    expect(screen.getByText('brainfuck')).toBeTruthy();
  });

  it('keeps HTML inside highlighted code as text', () => {
    const container = draw('```html\n<script>alert(1)</script><img src=x onerror=alert(1)>\n```');
    expect(container.querySelector('pre > code')?.textContent).toBe(
      '<script>alert(1)</script><img src=x onerror=alert(1)>',
    );
    expectInert(container);
  });

  it('copies the raw code, not the highlighted markup', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    draw('```ts\nconst x = 1;\nconst y = 2;\n```');
    await user.click(screen.getByRole('button', { name: t('common.copy') }));
    expect(writeText).toHaveBeenCalledWith('const x = 1;\nconst y = 2;');
    expect(await screen.findByText(t('common.copied'))).toBeTruthy();
  });

  it('scrolls a long code line inside the block', () => {
    const container = draw(`\`\`\`ts\nconst s = '${'x'.repeat(2000)}';\n\`\`\``);
    const pre = container.querySelector('pre');
    expect(pre?.className).toContain('overflow-auto');
    expect(pre?.parentElement?.className).toContain('min-w-0');
    expect(pre?.parentElement?.className).toContain('overflow-hidden');
    expect(container.querySelector('.markdown')?.className).toContain('min-w-0');
  });
});

describe('Markdown: raw HTML stays out of the DOM', () => {
  it.each([
    ['<script>window.__pwned = true</script>'],
    ['önce <script>window.__pwned = true</script> sonra'],
    ['<img src="x" onerror="window.__pwned = true">'],
    ['metin <img src=x onerror=alert(1)> metin'],
    ['<iframe src="https://example.com"></iframe>'],
    ['<iframe srcdoc="<script>alert(1)</script>"></iframe>'],
    ['<svg onload="alert(1)"><circle r="1"/></svg>'],
    ['<style>body { display: none }</style>'],
    ['<div style="position:fixed" onclick="alert(1)">kutu</div>'],
    ['<a href="javascript:alert(1)">tıkla</a>'],
    ['<form action="https://example.com"><input name="p"><button>gönder</button></form>'],
    ['<object data="x"></object><embed src="x">'],
    ['<details open ontoggle="alert(1)"><summary>x</summary></details>'],
    ['<!-- yorum --><meta http-equiv="refresh" content="0;url=https://example.com">'],
    ['| a |\n| - |\n| <script>alert(1)</script> |'],
    ['- <img src=x onerror=alert(1)>\n- [x] <iframe src="x"></iframe>'],
    ['> <script>alert(1)</script>'],
    ['# <img src=x onerror=alert(1)>'],
  ])('%s', (source) => {
    const container = draw(source);
    expectInert(container);
    expect(
      container.querySelector('a[href^="javascript"], div[onclick], details, button'),
    ).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it('shows the HTML source as text instead of dropping it silently', () => {
    const container = draw('Şunu dene: <b>kalın</b> ve <script>alert(1)</script>');
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('<b>kalın</b>');
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });
});

describe('Markdown: links', () => {
  it('opens http(s) links in a new tab without opener or referrer', () => {
    draw('[site](https://example.com/a?b=1#c "Başlık") ve [düz](http://example.org)');
    const link = screen.getByRole('link', { name: 'site' });
    expect(link.getAttribute('href')).toBe('https://example.com/a?b=1#c');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.getAttribute('title')).toBe('Başlık');
    const plain = screen.getByRole('link', { name: 'düz' });
    expect(plain.getAttribute('target')).toBe('_blank');
    expect(plain.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('gives autolinks and bare URLs the same attributes', () => {
    const container = draw('<https://example.com/a> ve www.example.org ve https://example.net/x');
    const links = [...container.querySelectorAll('a')];
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/a',
      'http://www.example.org',
      'https://example.net/x',
    ]);
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('keeps mailto links', () => {
    draw('[yaz](mailto:biri@example.com)');
    expect(screen.getByRole('link', { name: 'yaz' }).getAttribute('href')).toBe(
      'mailto:biri@example.com',
    );
  });

  it.each([
    ['javascript:alert(1)'],
    ['JavaScript:alert(1)'],
    ['&#106;avascript:alert(1)'],
    ['java&#x0A;script:alert(1)'],
    ['&#x1F;javascript:alert(1)'],
    ['data:text/html,<script>alert(1)</script>'],
    ['data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
    ['vbscript:msgbox(1)'],
    ['VBScript:msgbox(1)'],
    ['file:///etc/passwd'],
    ['blob:https://example.com/1'],
    ['ftp://example.com/x'],
    ['//example.com/x'],
    ['/api/v1/runs'],
    ['#bolum'],
    ['../gizli'],
  ])('draws [x](%s) as inert text', (target) => {
    const container = draw(`[tıkla](<${target}>) ve [yine](${target})`);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('[href]')).toBeNull();
    expect(container.textContent).toContain('tıkla');
    expectInert(container);
  });

  it('neutralises dangerous schemes in reference links and autolinks', () => {
    const container = draw(
      '[a][1] <javascript:alert(1)> <data:text/html,x> <vbscript:x>\n\n[1]: javascript:alert(1)',
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('[href]')).toBeNull();
  });

  it('never loads an image: a safe one becomes a link, an unsafe one plain text', () => {
    const container = draw(
      '![logo](https://example.com/a.png) ![iz](data:image/png;base64,AAAA) ![js](javascript:alert(1)) ![](https://example.com/b.png)',
    );
    expect(container.querySelector('img')).toBeNull();
    const links = [...container.querySelectorAll('a')];
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['logo', 'https://example.com/a.png'],
      ['https://example.com/b.png', 'https://example.com/b.png'],
    ]);
    expect(container.textContent).toContain('iz');
    expect(container.textContent).toContain('js');
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('safeUrl allows only absolute http, https and mailto', () => {
    expect(safeUrl('https://example.com')).toBe('https://example.com');
    expect(safeUrl('http://127.0.0.1:8901/x')).toBe('http://127.0.0.1:8901/x');
    expect(safeUrl('mailto:a@example.com')).toBe('mailto:a@example.com');
    for (const url of [
      'javascript:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'data:text/html,x',
      'vbscript:x',
      'relative/path',
      '',
    ]) {
      expect(safeUrl(url), JSON.stringify(url)).toBeUndefined();
    }
  });
});

describe('Markdown: incomplete input while streaming', () => {
  it('draws an unclosed code fence as a code block', () => {
    const container = draw('Açıklama:\n\n```ts\nconst x = 1;\nfunction f(');
    const code = container.querySelector('pre > code');
    expect(code?.textContent).toBe('const x = 1;\nfunction f(');
    expect(code?.querySelector('.hljs-keyword')).not.toBeNull();
    expect(screen.getByRole('button', { name: t('common.copy') })).toBeTruthy();
  });

  it('draws a fence whose language tag is still arriving', () => {
    for (const partial of ['```', '```t', '```ts', '```ts\n', '``', '`']) {
      const { container, unmount } = render(<Markdown text={`metin\n\n${partial}`} />);
      expect(container.textContent).toContain('metin');
      expectInert(container);
      unmount();
    }
  });

  it('draws a half-written table as text, then as a table once the delimiter row arrives', () => {
    const { container, rerender } = render(<Markdown text={'| Ad | Değer |'} />);
    expect(container.querySelector('table')).toBeNull();
    expect(container.textContent).toContain('| Ad | Değer |');

    rerender(<Markdown text={'| Ad | Değer |\n| --'} />);
    expect(container.textContent).toContain('Ad');

    rerender(<Markdown text={'| Ad | Değer |\n| -- | -- |\n| a | 1 |\n| b'} />);
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.querySelectorAll('td')).toHaveLength(2);
    expect(rows[1]?.textContent).toBe('b');
  });

  it('survives unclosed inline markers, links and HTML', () => {
    for (const partial of [
      '**kalın ama kapanma',
      '*eğik',
      '`kod',
      '~~sil',
      '[bağlantı](https://exa',
      '[bağlantı](',
      '[bağlantı',
      '![resim](https://example.com/a.p',
      '<script>alert(1)',
      '<img src=x onerr',
      '- [x',
      '- [ ] yarım\n  - ',
      '1. ',
      '> ',
      '#',
      '| a | b |\n|',
      '[^1',
      '',
    ]) {
      const { container, unmount } = render(<Markdown text={partial} />);
      expectInert(container);
      expect(container.querySelector('.markdown')).not.toBeNull();
      unmount();
    }
  });

  it('never throws at any prefix of a full document and stays inert throughout', () => {
    const { container, rerender } = render(<Markdown text="" />);
    for (let end = 1; end <= EVERYTHING.length; end += 1) {
      rerender(<Markdown text={EVERYTHING.slice(0, end)} />);
      expect(container.querySelector('[style]')).toBeNull();
      expect(container.querySelector('script, iframe, img')).toBeNull();
    }
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelector('pre .hljs-keyword')).not.toBeNull();
  });
});

describe('Markdown: whole document', () => {
  it('produces no inline style, no active content and only safe links', () => {
    const container = draw(EVERYTHING);
    expectInert(container);
    const links = [...container.querySelectorAll('a')];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute('href')).toMatch(/^(https?:\/\/|mailto:)/);
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('labels the footnote section from the dictionary and drops in-page jumps', () => {
    const container = draw('Metin[^1].\n\n[^1]: Dipnot açıklaması.');
    expect(screen.getByRole('heading', { name: t('markdown.footnotes') })).toBeTruthy();
    expect(container.textContent).toContain('Dipnot açıklaması.');
    expect(container.querySelector('a')).toBeNull();
  });
});
