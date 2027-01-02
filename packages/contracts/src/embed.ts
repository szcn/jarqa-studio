import { z } from 'zod';

/**
 * K-437: Studio, şirketin bir başka uygulamasının içinde (çerçevede) açıkken iki tarafın
 * `postMessage` ile konuştuğu iki ileti. Çerçeveleyebilen adresler `STUDIO_EMBED_ORIGINS`'tedir;
 * iki taraf da gönderenin adresini denetler. Adres (`path`) her zaman Studio'nun kendi yoludur.
 */
/**
 * K-469: bir yol parçası `.` ya da `..` mı (yüzde kodlu yazılmış olsa da)? Tarayıcı ve sunucu böyle
 * bir yolu başka bir yola çevirir; gösterilen adres ile açılan sayfa ayrışmasın diye hiç kabul edilmez.
 * Yalnız yol bölümüne bakılır: sorgudaki ve parçadaki (`#`) nokta bir yere çıkmaz.
 */
const hasDotSegment = (path: string): boolean =>
  (path.split(/[?#]/, 1)[0] ?? '')
    .split('/')
    .map((segment) => segment.replace(/%2e/gi, '.'))
    .some((segment) => segment === '.' || segment === '..');

const LocalPath = z
  .string()
  .max(2000)
  .refine(
    (path) =>
      path.startsWith('/') &&
      !path.startsWith('//') &&
      ![...path].some((c) => c === '\\' || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) &&
      !hasDotSegment(path),
    { message: "Studio'nun kendi yolu olmalı" },
  );

/** Studio → barındıran uygulama: açık sayfa değişti (adres çubuğu ve başlık için). */
export const EmbedRouteMessage = z.object({
  type: z.literal('studio:route'),
  path: LocalPath,
  title: z.string().max(300),
});
export type EmbedRouteMessage = z.infer<typeof EmbedRouteMessage>;

/** Barındıran uygulama → Studio: şu sayfayı aç (ör. kendi menüsünden "Sonuçlar"). */
export const EmbedNavigateMessage = z.object({
  type: z.literal('studio:navigate'),
  path: LocalPath,
});
export type EmbedNavigateMessage = z.infer<typeof EmbedNavigateMessage>;
