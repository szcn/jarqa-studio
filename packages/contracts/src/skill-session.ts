import { z } from 'zod';
import { Timestamp } from './common.ts';

/**
 * K-351: skill kipinde saklanan tarayıcı oturumu (`STUDIO_SKILL_STORAGE_STATE`, varsayılan
 * kapalı). Ortam başına bir dosya; içerik (çerez ve yerel depolama DEĞERLERİ) hiçbir uçtan
 * dönmez: yalnız sayılar ve zaman.
 */
export const SkillSessionKey = z.string().regex(/^s[0-9a-f]{16}$/);
export type SkillSessionKey = z.infer<typeof SkillSessionKey>;

export const SkillSessionInfo = z.object({
  key: SkillSessionKey,
  /** Bu oturumun ait olduğu kayıtlı ortamların adları (adresi eşleşenler); bilinmiyorsa boş. */
  environments: z.array(z.string().max(200)).max(50),
  /** Ortak oturum: ortamı tarayıcı açılırken bilinmeyen koşuların (hiç ya da birden çok ortam) oturumu. */
  shared: z.boolean().optional(),
  updatedAt: Timestamp,
  /** Saklanan çerez sayısı ve yerel depolaması olan kaynak sayısı (değer yok). */
  cookies: z.number().int().nonnegative(),
  origins: z.number().int().nonnegative(),
});
export type SkillSessionInfo = z.infer<typeof SkillSessionInfo>;

/** `GET /api/skill-sessions`. `enabled: false`: özellik kapalı; kalan dosyalar yine listelenir. */
export const SkillSessionListResponse = z.object({
  enabled: z.boolean(),
  items: z.array(SkillSessionInfo),
});
export type SkillSessionListResponse = z.infer<typeof SkillSessionListResponse>;

/** `DELETE /api/skill-sessions` ve `DELETE /api/skill-sessions/:key`. */
export const SkillSessionDeleteResponse = z.object({
  deleted: z.number().int().nonnegative(),
});
export type SkillSessionDeleteResponse = z.infer<typeof SkillSessionDeleteResponse>;
