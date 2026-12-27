import { z } from 'zod';

/**
 * Yaşam döngüsü ile hüküm ayrıdır: "ajan bitirdi" (state = finished) "test geçti"
 * (verdict = passed) demek değildir.
 */

/** Yaşam döngüsü: iş nerede? Model ve çalışma zamanı bunu ilerletir. */
export const ExecutionState = z.enum([
  'pending',
  'running',
  'waiting_for_input',
  'paused',
  'finished',
  'cancelled',
]);
export type ExecutionState = z.infer<typeof ExecutionState>;

/**
 * Hüküm: sonuç ne? Yalnız deterministik doğrulamadan türetilir; model bu alanı yazamaz.
 * Eksik kanıt, dolan bütçe ya da bağlam taşması asla `passed` üretmez.
 */
export const Verdict = z.enum(['passed', 'failed', 'blocked', 'skipped', 'inconclusive', 'error']);
export type Verdict = z.infer<typeof Verdict>;

/** Kullanıcıya gösterilen tek durum; `state` ve `verdict` çiftinden türetilir. */
export const ExecutionStatus = z.enum([
  'pending',
  'running',
  'waiting_for_input',
  'paused',
  'passed',
  'failed',
  'blocked',
  'skipped',
  'inconclusive',
  'cancelled',
  'error',
]);
export type ExecutionStatus = z.infer<typeof ExecutionStatus>;

/**
 * Bitmiş ama hükmü olmayan iş `inconclusive` görünür: kanıt yoksa "geçti" denmez.
 * İptal edilen işin hükmü gösterilmez.
 */
export function deriveStatus(state: ExecutionState, verdict: Verdict | null): ExecutionStatus {
  if (state === 'finished') return verdict ?? 'inconclusive';
  return state;
}

export const TERMINAL_STATES = [
  'finished',
  'cancelled',
] as const satisfies readonly ExecutionState[];

export function isTerminalState(state: ExecutionState): boolean {
  return (TERMINAL_STATES as readonly ExecutionState[]).includes(state);
}

/** Sonucun sahibi: hata kimin alanında? Bot duvarı "uygulama hatası" diye raporlanmaz. */
export const ResultOwner = z.enum(['application', 'environment', 'scenario', 'infrastructure']);
export type ResultOwner = z.infer<typeof ResultOwner>;
