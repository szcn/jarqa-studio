import { z } from 'zod';
import { Timestamp } from './common.ts';

/**
 * Ortak kaynak başvurusu (FAZ 7.1 §6, H-03, K-160). Bir bilginin hangi kayda dayandığını
 * bağlayıcıdan bağımsız söyler: Jira kaydı, Confluence sayfası, kod dosyası, Markdown belgesi,
 * Studio koşusu, kanıt dosyası ya da bilgi deposundan (gelecekte self-hosted Hindsight) dönen
 * bir bilgi. Bugün tek kullanıcısı Jira kaynak belgesidir (`JiraSourceDocument.ref`) ve ajan
 * bağlamı katkı noktasıdır (sunucu içi); bilgi deposu HENÜZ YOK.
 *
 * - `id`: türün içinde kararlı kimlik (Jira'da `JiraSourceId`). Sır taşımaz. Site adı
 *   taşıyabilir: bu yüzden modele gönderilmez (K-127); model yalnız `kind` + `title` + sıra
 *   numarası görür.
 * - `uri`: YALNIZ kullanıcının açabileceği, Studio'da kayıtlı bir siteye (ör. Jira bağlantısı)
 *   giden bağlantı. Sunucu kayıtlı olmayan adresi buraya yazmaz; şema yalnız `http(s)` ister.
 * - `revision`: kaynağın o anki sürümü (içerik özeti, sayfa sürümü, commit).
 * - `retrievedAt`: Studio'nun kaynağı okuduğu an.
 */
export const SourceKind = z.enum([
  'jira',
  'confluence',
  'code',
  'markdown',
  'run',
  'evidence',
  'knowledge',
]);
export type SourceKind = z.infer<typeof SourceKind>;

export const SourceRef = z.object({
  kind: SourceKind,
  id: z.string().min(1).max(300),
  title: z.string().min(1).max(300).optional(),
  uri: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
  revision: z.string().min(1).max(200).optional(),
  retrievedAt: Timestamp,
});
export type SourceRef = z.infer<typeof SourceRef>;

/**
 * Bir içeriğin nereye gidebileceği, kaynaktan bağımsız (`JiraContentPolicy` ile aynı değerler,
 * K-115): `local_only` içerik dış modele (Claude) gönderilmez.
 */
export const SourceContentPolicy = z.enum(['external_model_allowed', 'local_only']);
export type SourceContentPolicy = z.infer<typeof SourceContentPolicy>;
