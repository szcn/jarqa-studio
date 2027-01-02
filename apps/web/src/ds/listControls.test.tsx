import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Chip, ChipGroup } from './Chip';
import { ListSkeleton } from './ListSkeleton';
import { SearchField } from './SearchField';
import { Segmented } from './Segmented';
import { Select } from './Select';
import { TooltipProvider } from './Tooltip';

/** K-467: the controls every list page shares. One look, and the same behaviour everywhere. */
describe('SearchField', () => {
  function Search({ onClear }: { onClear?: () => void }) {
    const [value, setValue] = useState('');
    return (
      <TooltipProvider>
        <SearchField
          aria-label="Listede ara"
          placeholder="Ad ya da etiket"
          value={value}
          onValueChange={setValue}
          clearLabel="Aramayı temizle"
          clearTestId="temizle"
          onClear={onClear}
          data-testid="arama"
        />
        <output data-testid="deger">{value}</output>
      </TooltipProvider>
    );
  }

  it('is a search box with the page’s name; the clear button exists only while there is text', async () => {
    const user = userEvent.setup();
    render(<Search />);
    const input = screen.getByRole('searchbox', { name: 'Listede ara' });
    expect(input.getAttribute('placeholder')).toBe('Ad ya da etiket');
    expect(input.getAttribute('data-testid')).toBe('arama');
    expect(screen.queryByTestId('temizle')).toBeNull();

    await user.type(input, 'giriş');
    expect(screen.getByTestId('deger').textContent).toBe('giriş');
    const clear = screen.getByRole('button', { name: 'Aramayı temizle' });
    expect(clear.getAttribute('data-testid')).toBe('temizle');

    await user.click(clear);
    expect(screen.getByTestId('deger').textContent).toBe('');
    expect(screen.queryByTestId('temizle')).toBeNull();
  });

  it('a page that clears in its own way is asked to (the field does not also clear by itself)', async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    render(<Search onClear={onClear} />);
    await user.type(screen.getByRole('searchbox'), 'abc');
    await user.click(screen.getByTestId('temizle'));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('deger').textContent).toBe('abc');
  });
});

describe('Chip', () => {
  it('says whether it is pressed, and reads its count out in words', async () => {
    const user = userEvent.setup();
    const pick = vi.fn();
    render(
      <ChipGroup label="Durum" data-testid="cipler">
        <Chip pressed count="12" countLabel="12 sohbet" countTestId="sayi" onClick={pick}>
          Tümü
        </Chip>
        <Chip pressed={false}>Arşiv</Chip>
      </ChipGroup>,
    );
    expect(screen.getByRole('group', { name: 'Durum' }).getAttribute('data-testid')).toBe('cipler');
    const all = screen.getByRole('button', { name: 'Tümü, 12 sohbet' });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(all.getAttribute('type')).toBe('button');
    // The digits are for the eye; a screen reader gets the sentence.
    expect(screen.getByTestId('sayi').getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByTestId('sayi').textContent).toBe('12');
    const archive = screen.getByRole('button', { name: 'Arşiv' });
    expect(archive.getAttribute('aria-pressed')).toBe('false');
    // Pressed is more than a colour: another surface and a stronger border.
    expect(all.className).toContain('bg-raised');
    expect(all.className).toContain('border-line-strong');
    expect(archive.className).not.toContain('bg-raised');

    await user.click(all);
    expect(pick).toHaveBeenCalledTimes(1);
  });
});

describe('Segmented', () => {
  function Scope() {
    const [value, setValue] = useState<'mine' | 'all' | 'team'>('mine');
    return (
      <Segmented
        label="Kimin"
        value={value}
        onValueChange={setValue}
        data-testid="kapsam"
        options={[
          { value: 'mine', label: 'Benim', testId: 'kapsam-mine' },
          { value: 'all', label: 'Herkes', testId: 'kapsam-all' },
          { value: 'team', label: 'Ekip' },
        ]}
      />
    );
  }

  it('is a radio group: one choice holds, and only it is a tab stop', async () => {
    const user = userEvent.setup();
    render(<Scope />);
    const group = screen.getByRole('radiogroup', { name: 'Kimin' });
    expect(group.getAttribute('data-testid')).toBe('kapsam');
    const [mine, all, team] = screen.getAllByRole('radio');
    expect(mine!.getAttribute('aria-checked')).toBe('true');
    expect(mine!.getAttribute('tabindex')).toBe('0');
    expect(all!.getAttribute('aria-checked')).toBe('false');
    expect(all!.getAttribute('tabindex')).toBe('-1');
    expect(all!.getAttribute('data-testid')).toBe('kapsam-all');
    expect(team!.textContent).toBe('Ekip');

    await user.click(all!);
    expect(all!.getAttribute('aria-checked')).toBe('true');
    expect(mine!.getAttribute('aria-checked')).toBe('false');
    expect(mine!.getAttribute('tabindex')).toBe('-1');
  });

  it('the arrow keys move the choice and the focus with it, around both ends', async () => {
    const user = userEvent.setup();
    render(<Scope />);
    const [mine, all, team] = screen.getAllByRole('radio');
    mine!.focus();
    await user.keyboard('{ArrowRight}');
    expect(all!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(all);
    await user.keyboard('{ArrowDown}');
    expect(team!.getAttribute('aria-checked')).toBe('true');
    await user.keyboard('{ArrowRight}');
    expect(mine!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(mine);
    await user.keyboard('{ArrowLeft}');
    expect(team!.getAttribute('aria-checked')).toBe('true');
    await user.keyboard('{ArrowUp}');
    expect(all!.getAttribute('aria-checked')).toBe('true');
    // Any other key is not the group's.
    await user.keyboard('a');
    expect(all!.getAttribute('aria-checked')).toBe('true');
  });
});

describe('Select with a prefix', () => {
  it('shows what is chosen in front of the value without changing the accessible name', () => {
    render(
      <Select<'all' | 'user'>
        aria-label="Kaynak"
        prefix="Kaynak"
        data-testid="kaynak"
        value="all"
        onValueChange={() => {}}
        options={[
          { value: 'all', label: 'Tümü' },
          { value: 'user', label: 'Kullanıcı' },
        ]}
      />,
    );
    const trigger = screen.getByTestId('kaynak');
    expect(trigger.getAttribute('aria-label')).toBe('Kaynak');
    expect(trigger.textContent).toContain('Kaynak');
    expect(trigger.textContent).toContain('Tümü');
    // The word in front is for the eye only: the name is not read twice.
    const prefix = [...trigger.querySelectorAll('span')].find(
      (span) => span.textContent === 'Kaynak',
    );
    expect(prefix?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('ListSkeleton', () => {
  it('says that the list is loading and draws the rows it was asked for', () => {
    render(<ListSkeleton label="Yükleniyor" rows={3} data-testid="yukleniyor" />);
    const list = screen.getByTestId('yukleniyor');
    // Found by its role and name: a name on an element without a role would not be read.
    expect(screen.getByRole('status', { name: 'Yükleniyor' })).toBe(list);
    expect(list.getAttribute('aria-busy')).toBe('true');
    expect(list.children).toHaveLength(3);
    // The placeholders are drawn for the eye only.
    expect(list.querySelectorAll('[aria-hidden="true"]')).toHaveLength(6);
    // The card of every list: the rows arrive into the same frame.
    expect(list.className).toContain('border-line');
    expect(list.className).toContain('bg-panel');
  });
});
