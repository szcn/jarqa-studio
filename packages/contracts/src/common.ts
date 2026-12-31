import { z } from 'zod';

/** Opak kimlik: sunucu üretir (UUID önerilir), istemci yorumlamaz. */
export const Id = z.string().min(1).max(128);

/**
 * K-374: bir sohbetin ya da koşunun sahibi. Yalnız ortak kurulumda ve yalnız yöneticiye, iş
 * BAŞKASININ ise yazılır; alan yoksa iş bakanın kendisinindir (ya da kurulum yereldir).
 */
export const WorkOwner = z.object({ id: Id, name: z.string().max(200) });
export type WorkOwner = z.infer<typeof WorkOwner>;
export type Id = z.infer<typeof Id>;

/** ISO-8601 UTC zaman damgası. */
export const Timestamp = z.iso.datetime();
export type Timestamp = z.infer<typeof Timestamp>;

/**
 * FAZ 8 (K-245): görev grafiğinde bir görevin kimliği (`t1`, `ui-plan`, `api_check`). Grafik içinde
 * tekildir ve modelin yazdığı grafikte okunur kalsın diye kısadır; genel kimlik (`Id`) değildir:
 * grafik dışında `graphId` ile birlikte anlamlıdır. Burada durur ki ajan, koşu ve grafik
 * sözleşmeleri döngüsüz başvurabilsin.
 */
export const GraphTaskId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
export type GraphTaskId = z.infer<typeof GraphTaskId>;

/** Jira kayıt anahtarı: `PROJE-123`. Burada durur ki koşu ve mobil build sözleşmeleri döngüsüz başvurabilsin. */
export const JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-[1-9]\d{0,9}$/;
export const JiraIssueKey = z.string().max(40).regex(JIRA_ISSUE_KEY_PATTERN);
export type JiraIssueKey = z.infer<typeof JiraIssueKey>;

/** Semver benzeri sürüm (1.0.0). */
export const Version = z.string().regex(/^\d+\.\d+\.\d+$/);

/** JSON'a serileşebilen değer. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** İç içe derinlik sınırı: kötü niyetli derin girdi yığını taşırmasın. */
export const JSON_MAX_DEPTH = 32;

/** Özyinelemesiz denetim: derinlik sınırını aşan ya da JSON olmayan değeri reddeder. */
export function isJson(value: unknown, maxDepth: number = JSON_MAX_DEPTH): value is Json {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    const current = item.value;
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== 'object') return false;
    if (item.depth >= maxDepth) return false;
    if (Array.isArray(current)) {
      for (const child of current) stack.push({ value: child, depth: item.depth + 1 });
      continue;
    }
    const proto = Object.getPrototypeOf(current);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const child of Object.values(current)) stack.push({ value: child, depth: item.depth + 1 });
  }
  return true;
}

export const Json = z.custom<Json>((value) => isJson(value), {
  message: `JSON değeri olmalı ve en çok ${JSON_MAX_DEPTH} düzey iç içe olabilir`,
});
