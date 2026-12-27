import type { TurnHistoryItem } from './types.ts';

/** Upper bound for a rebuilt context; the oldest turns are dropped first. */
export const RECONSTRUCTION_MAX_CHARS = 400_000;

/** Drops the oldest items until the history fits; reports whether anything was dropped. */
export function fitHistory(
  history: TurnHistoryItem[],
  maxChars: number = RECONSTRUCTION_MAX_CHARS,
): { items: TurnHistoryItem[]; truncated: boolean } {
  let total = 0;
  const kept: TurnHistoryItem[] = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i]!;
    if (item.text.trim() === '') continue;
    if (total + item.text.length > maxChars) return { items: kept.reverse(), truncated: true };
    total += item.text.length;
    kept.push(item);
  }
  return { items: kept.reverse(), truncated: false };
}

/**
 * A single prompt that carries the earlier conversation, for a provider session that has to be
 * started from scratch (its native session is gone, or a rewind point is unavailable).
 */
export function promptWithHistory(history: TurnHistoryItem[], prompt: string): string {
  const { items, truncated } = fitHistory(history);
  if (items.length === 0) return prompt;
  const lines = items.map(
    (item) =>
      `<${item.role === 'user' ? 'kullanici' : 'asistan'}>\n${item.text}\n</${item.role === 'user' ? 'kullanici' : 'asistan'}>`,
  );
  return [
    'Bu konuşmanın önceki bölümü aşağıdadır; oturum yeniden kurulduğu için sana metin olarak veriliyor.',
    'Bunu kendi konuşma geçmişin olarak kabul et ve kaldığın yerden devam et; bu açıklamadan söz etme.',
    truncated ? 'Not: geçmişin en eski bölümü sığmadığı için çıkarıldı.' : '',
    '',
    '<onceki_konusma>',
    ...lines,
    '</onceki_konusma>',
    '',
    'Kullanıcının yeni iletisi:',
    prompt,
  ]
    .filter((line, index) => line !== '' || index > 2)
    .join('\n');
}
