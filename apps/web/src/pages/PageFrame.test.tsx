import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Panel, TooltipProvider } from '../ds';
import { PageCount, PageFrame, PageSections, PageToolbar } from './PageFrame';

afterEach(() => vi.restoreAllMocks());

/** K-467: one frame for every page: the title at the same place, the page's actions beside it. */
describe('PageFrame', () => {
  it('draws the one heading with the count beside it, the actions, the description', () => {
    render(
      <TooltipProvider>
        <PageFrame
          title="Skill'ler"
          description="Skill, diskteki bir dosyadır."
          count={<PageCount data-testid="sayi">21 skill</PageCount>}
          actions={<button type="button">Yeni skill</button>}
        >
          <PageToolbar>
            <span data-testid="arac">arama</span>
          </PageToolbar>
        </PageFrame>
      </TooltipProvider>,
    );
    const headings = screen.getAllByRole('heading');
    expect(headings).toHaveLength(1);
    expect(headings[0]!.tagName).toBe('H1');
    expect(headings[0]!.textContent).toBe("Skill'ler");
    expect(headings[0]!.getAttribute('data-testid')).toBe('page-title');
    const header = headings[0]!.closest('header')!;
    expect(within(header).getByTestId('sayi').textContent).toBe('21 skill');
    expect(within(header).getByRole('button', { name: 'Yeni skill' })).toBeTruthy();
    expect(within(header).getByText('Skill, diskteki bir dosyadır.')).toBeTruthy();
    // The frame is the page's full width: a list below the title is not in a narrow column.
    expect(screen.getByTestId('page-frame').className).toContain('w-full');
    expect(screen.getByTestId('page-frame').className).not.toContain('max-w-');
    expect(screen.getByTestId('arac')).toBeTruthy();
  });

  it('a page that draws its own heading gets none from the frame', () => {
    render(
      <TooltipProvider>
        <PageFrame title="Ajan" ownTitle>
          <h1>UI Test Expert</h1>
        </PageFrame>
      </TooltipProvider>,
    );
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(screen.getByRole('heading').textContent).toBe('UI Test Expert');
    expect(screen.queryByTestId('page-title')).toBeNull();
  });
});

describe('PageSections', () => {
  function Page() {
    const [extra, setExtra] = useState(false);
    return (
      <PageSections label="Ayar bölümleri">
        <Panel title="Görünüm">
          <section aria-label="iç bölüm">
            <h2>İç başlık</h2>
          </section>
        </Panel>
        {extra ? <Panel title="MCP anahtarım">x</Panel> : null}
        <Panel title="Taslak">x</Panel>
        <Panel title="Hakkında">x</Panel>
        {/* A panel without a heading is not a section anybody can be sent to. */}
        <Panel>adsız</Panel>
        <button type="button" onClick={() => setExtra(true)}>
          ekle
        </button>
      </PageSections>
    );
  }
  const names = () =>
    within(screen.getByRole('navigation', { name: 'Ayar bölümleri' }))
      .getAllByRole('button')
      .map((button) => button.textContent);

  it('lists the panels the page has drawn, by their headings, and follows the page', async () => {
    const user = userEvent.setup();
    render(<Page />);
    // The panel's own inner section and the panel without a heading are not entries.
    expect(names()).toEqual(['Görünüm', 'Taslak', 'Hakkında']);
    // A panel that appears later (a role, an answer of the server) gets its entry, in its place.
    await user.click(screen.getByRole('button', { name: 'ekle' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(names()).toEqual(['Görünüm', 'MCP anahtarım', 'Taslak', 'Hakkında']);
  });

  it('a name brings its section into view, marks it and hands the keyboard to it', async () => {
    const user = userEvent.setup();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<Page />);
    const nav = screen.getByRole('navigation', { name: 'Ayar bölümleri' });
    const first = within(nav).getByRole('button', { name: 'Görünüm' });
    expect(first.getAttribute('aria-current')).toBe('true');

    const about = within(nav).getByRole('button', { name: 'Hakkında' });
    await user.click(about);
    expect(scrolled).toHaveBeenCalledTimes(1);
    const section = screen.getByRole('heading', { name: 'Hakkında' }).closest('section')!;
    expect(scrolled.mock.contexts[0]).toBe(section);
    expect(about.getAttribute('aria-current')).toBe('true');
    expect(first.getAttribute('aria-current')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Hakkında' }));
  });

  it('fewer than three sections need no list', () => {
    render(
      <PageSections label="Bölümler">
        <Panel title="Bir">x</Panel>
        <Panel title="İki">x</Panel>
      </PageSections>,
    );
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Bir' })).toBeTruthy();
  });
});
