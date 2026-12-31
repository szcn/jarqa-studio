import {
  KnowledgeBankStatesResponse,
  KnowledgeGatewayStatus,
  KnowledgeHealth,
} from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { knowledgeHealth, knowledgeList } from '../test/knowledge';
import { attachedBank, bankStates, gatewayStatus } from '../test/knowledgeGateway';
import { AttachedBanksPanel } from './AttachedBanks';
import { GatewayStatusPanel } from './GatewayStatus';
import { HindsightBadge, ProfileCard } from './HindsightBadge';
import { KnowledgeScreen } from './KnowledgeScreen';

/**
 * The overview tells the truth about a shared installation: Hindsight connected, ten ready-made
 * banks attached by configuration, no source of this Studio's own, and a profile that cannot be
 * read there.
 */
const NAMES = Array.from({ length: 10 }, (_, i) => `ext-banka-${String(i + 1).padStart(2, '0')}`);
const NO_SOURCES = {
  sources: 0,
  enabledSources: 0,
  documents: 0,
  activeRuns: 0,
  failedSources: 0,
  lastSyncAt: null,
};
const shared = (over: Parameters<typeof gatewayStatus>[0] = {}) =>
  gatewayStatus({
    health: 'degraded',
    profile: 'unknown',
    profileVerifiedLocal: false,
    profileReadable: false,
    banks: NAMES.map((name) => attachedBank(name)),
    sync: NO_SOURCES,
    ...over,
  });
const filled = bankStates({
  items: NAMES.map((bank, i) => ({ bank, state: 'filled' as const, documents: 100 + i })),
});
const UNREADABLE = knowledgeHealth({
  status: 'degraded',
  profileReadable: false,
  profile: {
    active: 'unknown',
    declared: null,
    observed: 'unknown',
    verified: false,
    mismatch: false,
    checkedAt: '2026-12-20T08:00:00.000Z',
  },
});

describe('the fixtures of a shared installation are contract shaped', () => {
  it('parses', () => {
    expect(KnowledgeGatewayStatus.safeParse(shared()).success).toBe(true);
    expect(KnowledgeBankStatesResponse.safeParse(filled).success).toBe(true);
    expect(KnowledgeHealth.safeParse(UNREADABLE).success).toBe(true);
  });
});

describe('B1: the attached banks and their real document count', () => {
  it('says "10 banka bağlı · N belge" with the numbers read, not "0 kaynak · 0 belge"', () => {
    render(<GatewayStatusPanel status={shared()} bankStates={filled} />);
    const processing = screen.getByTestId('knowledge-gateway-processing');
    // 100 + 101 + … + 109
    expect(within(processing).getByTestId('knowledge-gateway-attached').textContent).toBe(
      '10 banka bağlı · 1.045 belge',
    );
    expect(processing.textContent).not.toContain('0 kaynak');
    expect(within(processing).queryByTestId('knowledge-gateway-sources')).toBeNull();
  });

  it('the status is drawn before the counts arrive: the banks line says it is reading', () => {
    render(<GatewayStatusPanel status={shared()} />);
    expect(screen.getByTestId('knowledge-gateway-attached').textContent).toBe(
      '10 banka bağlı · belge sayısı okunuyor',
    );
    expect(screen.getByTestId('knowledge-gateway-mode')).toBeTruthy();
  });

  it('keeps the sources line when this Studio has sources too, and shows no banks line without attached banks', () => {
    const { rerender } = render(
      <GatewayStatusPanel
        status={shared({ sync: { ...NO_SOURCES, sources: 2, enabledSources: 1, documents: 7 } })}
        bankStates={filled}
      />,
    );
    expect(screen.getByTestId('knowledge-gateway-attached')).toBeTruthy();
    expect(screen.getByTestId('knowledge-gateway-sources').textContent).toContain(
      '2 kaynak · 1 etkin',
    );
    rerender(<GatewayStatusPanel status={gatewayStatus()} bankStates={bankStates()} />);
    expect(screen.queryByTestId('knowledge-gateway-attached')).toBeNull();
    expect(screen.getByTestId('knowledge-gateway-sources').textContent).toContain('2 kaynak');
  });

  it('lists every bank with its state: dolu, boş, yok, anahtar kabul edilmedi, yanıt vermedi', () => {
    const states = bankStates({
      items: [
        { bank: 'ext-dolu', state: 'filled', documents: 1234 },
        { bank: 'ext-bos', state: 'empty', documents: 0 },
        { bank: 'ext-yok', state: 'missing', documents: 0 },
        { bank: 'ext-anahtar', state: 'auth', documents: null },
        { bank: 'ext-yavas', state: 'unreachable', documents: null },
      ],
    });
    render(<AttachedBanksPanel count={5} states={states} />);
    expect(screen.getByTestId('knowledge-attached').dataset.state).toBe('ready');
    expect(screen.getByTestId('knowledge-attached-summary').textContent).toBe(
      '5 banka bağlı · 1.234 belge',
    );
    const rows = screen.getAllByTestId('knowledge-attached-bank');
    expect(rows.map((row) => [row.dataset.bank, row.dataset.state])).toEqual([
      ['ext-dolu', 'filled'],
      ['ext-bos', 'empty'],
      ['ext-yok', 'missing'],
      ['ext-anahtar', 'auth'],
      ['ext-yavas', 'unreachable'],
    ]);
    expect(rows[0]!.textContent).toContain('Dolu');
    expect(rows[0]!.textContent).toContain('1.234 belge');
    expect(rows[1]!.textContent).toContain('Boş');
    expect(rows[2]!.textContent).toContain('Yok');
    expect(rows[3]!.textContent).toContain('Anahtar kabul edilmedi');
    expect(rows[4]!.textContent).toContain('Yanıt vermedi');
    expect(screen.queryByTestId('knowledge-attached-empty')).toBeNull();
  });

  it('while the counts are on their way it says so, and says when they could not be read', () => {
    const { rerender } = render(<AttachedBanksPanel count={10} states={undefined} />);
    const panel = screen.getByTestId('knowledge-attached');
    expect(panel.dataset.state).toBe('loading');
    expect(panel.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('knowledge-attached-summary').textContent).toBe(
      '10 banka bağlı · belge sayısı okunuyor',
    );
    expect(screen.queryAllByTestId('knowledge-attached-bank')).toHaveLength(0);
    rerender(<AttachedBanksPanel count={10} states={null} />);
    expect(screen.getByTestId('knowledge-attached').dataset.state).toBe('unread');
    expect(screen.getByTestId('knowledge-attached-summary').textContent).toBe(
      '10 banka bağlı · belge sayısı okunamadı',
    );
  });

  it('shows no number when no bank let its count be read', () => {
    const states = bankStates({
      key: 'rejected',
      items: NAMES.map((bank) => ({ bank, state: 'auth' as const, documents: null })),
    });
    render(<AttachedBanksPanel count={10} states={states} />);
    expect(screen.getByTestId('knowledge-attached-summary').textContent).toBe(
      '10 banka bağlı · belge sayısı okunamadı',
    );
    expect(screen.queryByTestId('knowledge-attached-empty')).toBeNull();
  });
});

describe('B2: "Kullanılabilir" only after a request that carries the key succeeded', () => {
  const availability = () => screen.getByTestId('knowledge-gateway-availability').textContent;
  const state = () => screen.getByTestId('knowledge-gateway').dataset.state;

  it('checking, then available; a refused key is "Anahtar kabul edilmedi"', () => {
    const { rerender } = render(<GatewayStatusPanel status={shared()} />);
    expect(state()).toBe('checking');
    expect(availability()).toBe('Anahtar denetleniyor');
    expect(screen.queryByText('Kullanılabilir')).toBeNull();

    rerender(<GatewayStatusPanel status={shared()} bankStates={filled} />);
    expect(state()).toBe('available');
    expect(availability()).toBe('Kullanılabilir');

    rerender(
      <GatewayStatusPanel
        status={shared()}
        bankStates={bankStates({
          key: 'rejected',
          items: NAMES.map((bank) => ({ bank, state: 'auth' as const, documents: null })),
        })}
      />,
    );
    expect(state()).toBe('key-rejected');
    expect(availability()).toBe('Anahtar kabul edilmedi');
    expect(screen.queryByText('Kullanılabilir')).toBeNull();
  });

  it('a check that got no answer, or could not be read, is not "Kullanılabilir" either', () => {
    const { rerender } = render(
      <GatewayStatusPanel status={shared()} bankStates={bankStates({ key: 'unreachable' })} />,
    );
    expect(state()).toBe('unchecked');
    expect(availability()).toBe('Anahtar denetlenemedi');
    rerender(<GatewayStatusPanel status={shared()} bankStates={null} />);
    expect(state()).toBe('unchecked');
    expect(screen.queryByText('Kullanılabilir')).toBeNull();
  });

  it('an unreachable service stays "Kullanılamıyor" whatever the keyed check said before', () => {
    render(
      <GatewayStatusPanel
        status={shared({ available: false, health: 'down', error: 'knowledge_unavailable' })}
        bankStates={filled}
      />,
    );
    expect(state()).toBe('unavailable');
    expect(availability()).toBe('Kullanılamıyor');
  });
});

describe('B3: every attached bank empty or missing', () => {
  it('says the knowledge backup is not loaded', () => {
    const states = bankStates({
      items: NAMES.map((bank, i) => ({
        bank,
        state: i % 2 === 0 ? ('empty' as const) : ('missing' as const),
        documents: 0,
      })),
    });
    render(<AttachedBanksPanel count={10} states={states} />);
    expect(screen.getByTestId('knowledge-attached').dataset.state).toBe('empty');
    expect(screen.getByTestId('knowledge-attached-empty').textContent).toBe(
      'Bankalar boş: bilgi yedeği yüklenmemiş.',
    );
    expect(screen.getByTestId('knowledge-attached-summary').textContent).toBe(
      '10 banka bağlı · 0 belge',
    );
  });

  it('does not say it when one bank holds documents, or when one did not answer', () => {
    const oneFilled = bankStates({
      items: [
        { bank: 'ext-a', state: 'empty', documents: 0 },
        { bank: 'ext-b', state: 'filled', documents: 3 },
      ],
    });
    const { rerender } = render(<AttachedBanksPanel count={2} states={oneFilled} />);
    expect(screen.queryByTestId('knowledge-attached-empty')).toBeNull();
    const oneSilent = bankStates({
      items: [
        { bank: 'ext-a', state: 'empty', documents: 0 },
        { bank: 'ext-b', state: 'unreachable', documents: null },
      ],
    });
    rerender(<AttachedBanksPanel count={2} states={oneSilent} />);
    expect(screen.queryByTestId('knowledge-attached-empty')).toBeNull();
  });
});

describe('B4: an installation where the profile cannot be read', () => {
  const NOTE = 'Dil modeli bilgisi bu kurulumda okunmaz; aramayı etkilemez';

  it('the health card says "Çalışıyor" with the note beside it, and no warning', () => {
    render(<ProfileCard health={UNREADABLE} />);
    const card = screen.getByTestId('knowledge-health');
    expect(card.dataset.profileReadable).toBe('false');
    expect(screen.getByTestId('knowledge-health-state').textContent).toBe('Çalışıyor');
    expect(screen.getByTestId('knowledge-profile-unreadable').textContent).toBe(NOTE);
    expect(card.textContent).not.toContain('profil doğrulanmadı');
    expect(card.textContent).not.toContain('Doğrulanmadı');
    expect(screen.getByTestId('knowledge-profile-verified').textContent).toBe('Okunmaz');
  });

  it('the page header and the gateway card say "Çalışıyor" too, without "doğrulanmadı"', () => {
    const { unmount } = render(<HindsightBadge health={UNREADABLE} />);
    expect(screen.getByTestId('knowledge-hindsight-health').textContent).toBe(
      'Hindsight: Çalışıyor',
    );
    expect(screen.queryByTestId('knowledge-hindsight-profile')).toBeNull();
    unmount();
    render(<GatewayStatusPanel status={shared()} bankStates={filled} />);
    const card = screen.getByTestId('knowledge-gateway');
    expect(card.textContent).toContain('Çalışıyor');
    expect(card.textContent).not.toContain('profil doğrulanmadı');
    expect(screen.getByTestId('knowledge-gateway-local').textContent).toContain('Okunmaz');
    expect(screen.getByTestId('knowledge-gateway-local').textContent).not.toContain(
      'Doğrulanmış yerel değil',
    );
  });

  it('where the profile CAN be read nothing changes: not verified is still the warning', () => {
    const local = knowledgeHealth({
      status: 'degraded',
      profileReadable: true,
      profile: { ...UNREADABLE.profile!, observed: 'subscription', active: 'subscription' },
    });
    const { unmount } = render(<ProfileCard health={local} />);
    expect(screen.getByTestId('knowledge-health-state').textContent).toBe(
      'Çalışıyor, profil doğrulanmadı',
    );
    expect(screen.queryByTestId('knowledge-profile-unreadable')).toBeNull();
    expect(screen.getByTestId('knowledge-profile-verified').textContent).toBe('Doğrulanmadı');
    unmount();
    // An answer of a server that does not send the field is read the same way.
    const { profileReadable: _gone, ...older } = local;
    render(<ProfileCard health={older} />);
    expect(screen.getByTestId('knowledge-health-state').textContent).toBe(
      'Çalışıyor, profil doğrulanmadı',
    );
    expect(screen.getByTestId('knowledge-health').dataset.profileReadable).toBe('true');
  });

  it('a service that is down is still said as down', () => {
    render(<ProfileCard health={{ ...UNREADABLE, status: 'down', reachable: false }} />);
    expect(screen.getByTestId('knowledge-health-state').textContent).toBe('Ulaşılamıyor');
    expect(screen.queryByTestId('knowledge-profile-unreadable')).toBeNull();
  });
});

describe('B5: the empty source list where banks are attached', () => {
  const ready = { kind: 'ready', list: knowledgeList([]), health: UNREADABLE } as const;
  const TEXT = 'Bilgi hazır bankalardan geliyor. İstersen buradan ayrıca kaynak ekleyebilirsin.';

  it('says where the knowledge comes from, in the overview and in the sources section', () => {
    const { rerender } = render(<KnowledgeScreen state={ready} attachedBanks />);
    expect(screen.getByTestId('knowledge-empty').textContent).toContain(TEXT);
    expect(screen.getByTestId('knowledge-empty').dataset.attached).toBe('true');
    rerender(<KnowledgeScreen state={ready} tab="sources" attachedBanks />);
    expect(screen.getByTestId('knowledge-empty').textContent).toContain(TEXT);
  });

  it('without attached banks the text is the one it was', () => {
    render(<KnowledgeScreen state={ready} />);
    const empty = screen.getByTestId('knowledge-empty');
    expect(empty.textContent).not.toContain(TEXT);
    expect(empty.textContent).toContain('Kaynak eklediğinde belgeler önce önizlenir');
  });
});
