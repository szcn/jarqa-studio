/**
 * K-415 (#647): koşu henüz yokken konuşmanın ne durumda olduğu. İki kaynak: Studio'nun bildirdiği
 * sıra yeri (koşu boş yer bekliyor) ve konuşmanın son iletisi (ajan o an ne yapıyor, ya da koşu
 * açmadan yanıtını bitirdi mi). Buradaki her şey Studio'nun kaydından okunur; süre tahmini ve
 * uydurma durum yoktur. `get_run_status` ve bekleme sayfası aynı cümleleri kullanır.
 */

type Rec = Record<string, unknown>;

/** Studio'nun bildirdiği sıra yeri (`GET /api/test-runs?conversationId=` → `queue`). */
export interface RunQueue {
  ahead: number;
  running: number;
  limit: number;
  since: string | null;
  /** K-419: `memory`: koşu sayısı dolu değil, sunucunun belleği yetmiyor. */
  reason: 'slots' | 'memory';
}

/** Studio'nun yanıtındaki `queue` alanı; biçimi tutmuyorsa null (sıra uydurulmaz). */
export function runQueueOf(value: unknown): RunQueue | null {
  if (typeof value !== 'object' || value === null) return null;
  const q = value as Rec;
  const whole = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (!whole(q.ahead) || !whole(q.running) || !whole(q.limit) || q.limit < 1) return null;
  return {
    ahead: q.ahead,
    running: q.running,
    limit: q.limit,
    since: typeof q.since === 'string' ? q.since : null,
    reason: q.reason === 'memory' ? 'memory' : 'slots',
  };
}

/** Sıradaki yerin cümlesi; kullanıcıya aynen söylenir. */
export function queueSentence(queue: RunQueue): string {
  const place = queue.ahead === 0 ? 'Sıradaki ilk test bu.' : `Önünde ${queue.ahead} test var.`;
  const why =
    queue.reason === 'memory'
      ? `sunucunun belleği şu an yeni bir koşuya yetmiyor (${queue.running} koşu sürüyor)`
      : `aynı anda en çok ${queue.limit} koşu yürür ve hepsi dolu`;
  return `Test sırada: ${why}. ${place} Süren koşulardan biri bitince kendiliğinden başlar.`;
}

export const REPLY_MAX = 800;

/**
 * Koşusu olmayan konuşmanın hazırlık durumu. `working`: ajanın yanıtı sürüyor (ya da henüz
 * başlamadı); `ended`: ajan koşu açmadan yanıtını bitirdi (soru sordu, açamadığını yazdı,
 * durduruldu, hata aldı). `seconds`: süren yanıtın başından beri geçen süre. `activity`:
 * yanıttaki son araç çağrısı, Studio'nun kendi özetiyle. `reply`: biten yanıtın düz metni.
 */
export interface Preparation {
  state: 'working' | 'ended';
  seconds: number | null;
  activity: { tool: string; summary: string; running: boolean } | null;
  reply: string | null;
  error: string | null;
}

const textOf = (message: Rec): string => {
  const parts = Array.isArray(message.parts) ? (message.parts as Rec[]) : [];
  return parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => String(p.text))
    .join('\n')
    .trim();
};

const secondsSince = (iso: unknown, now: number): number | null => {
  const at = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(at) && at <= now ? Math.floor((now - at) / 1000) : null;
};

export function preparationOf(messages: unknown, now: number): Preparation | null {
  const list = Array.isArray(messages) ? (messages as Rec[]) : [];
  const last = list[list.length - 1];
  if (last === undefined) return null;
  if (last.role !== 'assistant')
    // Kullanıcının iletisi alındı, ajanın yanıtı henüz açılmadı.
    return {
      state: 'working',
      seconds: secondsSince(last.createdAt, now),
      activity: null,
      reply: null,
      error: null,
    };
  if (last.status === 'streaming') {
    const tools = (Array.isArray(last.parts) ? (last.parts as Rec[]) : []).filter(
      (p) => p.type === 'tool_activity' && typeof p.summary === 'string',
    );
    const tool =
      [...tools].reverse().find((p) => p.status === 'running') ?? tools[tools.length - 1];
    return {
      state: 'working',
      seconds: secondsSince(last.createdAt, now),
      activity: tool
        ? {
            tool: String(tool.tool ?? ''),
            summary: String(tool.summary).slice(0, 200),
            running: tool.status === 'running',
          }
        : null,
      reply: null,
      error: null,
    };
  }
  const text = textOf(last);
  const error = (last.error as Rec | null | undefined)?.message;
  return {
    state: 'ended',
    seconds: null,
    activity: null,
    reply: text === '' ? null : text.length > REPLY_MAX ? `${text.slice(0, REPLY_MAX)}…` : text,
    error: typeof error === 'string' && error !== '' ? error.slice(0, 400) : null,
  };
}

/** "1 dk 10 sn", "45 sn". */
export function fmtElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m} dk ${s} sn` : `${s} sn`;
}

/** Hazırlığın tek cümlesi: ajan o an ne yapıyor ve ne zamandır. */
export function preparationSentence(p: Preparation): string {
  if (p.state === 'ended')
    return p.error !== null
      ? `Test başlamadı: ajanın yanıtı hata ile bitti (${p.error}).`
      : 'Test başlamadı: ajan koşu açmadan yanıtını bitirdi.';
  const time = p.seconds !== null ? ` (${fmtElapsed(p.seconds)})` : '';
  if (p.activity === null) return `Test hazırlanıyor${time}: ajan işi okuyor.`;
  return `Test hazırlanıyor${time}. Ajanın ${p.activity.running ? 'şu anki' : 'son'} adımı: ${p.activity.summary}`;
}
