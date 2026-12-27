import { cx } from '../lib/cx';

/**
 * JARQA markası: #F2404F tile üzerinde blok "J" (sağda dikey gövde, altta sola ayak, sol uçta
 * kısa çıkıntı) ve sol üstte 4 köşeli ışıltı. Glyph, ham beyaz yerine tasarım sisteminin bu mark
 * için ayırdığı --brand-ink token'ıyla çizilir (marka tile'ında AA geçen kontrast).
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cx('size-5 shrink-0', className)} aria-hidden="true">
      <rect width="24" height="24" rx="6" fill="var(--brand)" />
      {/* "J": kalın sağ gövde + alçak ayak + kısa sol çıkıntı */}
      <path d="M13 3 H18.4 V18.2 H5.6 V13.3 H9.8 V15 H13 Z" fill="var(--brand-ink)" />
      {/* 4 köşeli ışıltı (sol üst) */}
      <path d="M8 5.2Q8 9.2 12 9.2 8 9.2 8 13.2 8 9.2 4 9.2 8 9.2 8 5.2Z" fill="var(--brand-ink)" />
    </svg>
  );
}

/** The two words are separated by a real space, so the text reads "JARQA Studio" to everyone. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cx('text-sm whitespace-nowrap', className)}>
      <span className="font-semibold tracking-wide text-fg">JARQA</span>{' '}
      <span className="text-fg-secondary">Studio</span>
    </span>
  );
}
