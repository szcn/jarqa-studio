import { z } from 'zod';
import { Timestamp, Version } from './common.ts';
import {
  DefinitionIssue,
  DefinitionName,
  DefinitionRevision,
  DefinitionSource,
} from './definition.ts';

/**
 * Skill = diskteki gerçek `SKILL.md` (+ `references/`, `scripts/`, `assets/`).
 *
 * Biçim Claude'un yerel skill biçimiyle uyumludur: ön bilgide yalnız taşınabilir alanlar
 * (`name`, `description`, `license`, `compatibility`, `allowed-tools`, `metadata`) yazılır.
 * Studio'ya özgü üst veri `metadata` haritasında `studio-` önekli DİZGE değerler olarak durur
 * (liste değerleri virgülle ayrılır); böylece dosya başka Claude yüzeylerinde de geçerlidir.
 * Girdi, çıktı, ön koşul, iş akışı, kalite kapısı ve kanıt gereksinimi GÖVDEDE başlıklı
 * bölümlerdir: ajan bunları okur, görsel düzenleyici bunları ayrıştırır.
 */

export const SkillSectionKind = z.enum([
  'purpose',
  'when_to_use',
  'inputs',
  'outputs',
  'preconditions',
  'workflow',
  'rules',
  'decision_points',
  'quality_gates',
  'evidence',
  'references',
  'other',
]);
export type SkillSectionKind = z.infer<typeof SkillSectionKind>;

export const SkillSection = z.object({
  /** Belge içinde kararlı kimlik: başlıktan türetilir, yinelenirse sıra eki alır. */
  id: z.string().max(120),
  kind: SkillSectionKind,
  heading: z.string().max(200),
  level: z.number().int().min(1).max(6),
  /** Başlık satırı hariç bölüm gövdesi. */
  markdown: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type SkillSection = z.infer<typeof SkillSection>;

/** İş akışı bölümündeki sıralı liste öğesi. Görsel akış bundan çizilir. */
export const SkillWorkflowStep = z.object({
  index: z.number().int().nonnegative(),
  title: z.string().max(200),
  detail: z.string(),
  /** Adım metninde "(zorunlu)" / "(required)" işareti varsa. */
  required: z.boolean(),
});
export type SkillWorkflowStep = z.infer<typeof SkillWorkflowStep>;

export const SkillMetadata = z.object({
  name: DefinitionName,
  /** Okunur ad (`metadata.studio-title`); yoksa `name`. */
  title: z.string().max(120),
  description: z.string().max(1024),
  version: Version,
  author: z.string().max(120).nullable(),
  domain: z.string().max(80).nullable(),
  tags: z.array(z.string().max(40)).max(20),
  /** Bu skill'i kullanması öngörülen ajan kimlikleri; boşsa her ajan kullanabilir. */
  supportedAgents: z.array(DefinitionName).max(20),
  /**
   * Skill'in işe yaraması için ajanın sahip olması gereken yetenekler. Değerler `AgentCapability`
   * kümesinden seçilir; dosyada tanınmayan değer korunur ve doğrulamada uyarı olur.
   */
  requiredCapabilities: z.array(z.string().max(60)).max(20),
  /** `allowed-tools`: skill'in gerektirdiği Studio araçları. İzin vermez; ajan tavanı geçerlidir. */
  allowedTools: z.array(z.string().max(80)).max(40),
  /** Görev türleri: `TaskType` kümesinden; tanınmayan değer korunur, uyarı olur. */
  taskTypes: z.array(z.string().max(60)).max(20),
  license: z.string().max(200).nullable(),
});
export type SkillMetadata = z.infer<typeof SkillMetadata>;

/** `SKILL.md` ayrıştırma sonucu. Ayrıştırılamayan dosya için de döner (`issues` ile). */
export const SkillDocument = z.object({
  metadata: SkillMetadata,
  sections: z.array(SkillSection),
  workflow: z.array(SkillWorkflowStep),
  /** Studio'nun tanımadığı ön bilgi anahtarları: korunur, görsel düzenleyici dokunmaz. */
  unknownFrontmatterKeys: z.array(z.string()),
  /** Gövdeden başvurulan göreli dosyalar (`references/x.md`); var olup olmadığıyla birlikte. */
  links: z.array(z.object({ path: z.string(), exists: z.boolean() })),
});
export type SkillDocument = z.infer<typeof SkillDocument>;

export const SkillFile = z.object({
  /** Skill dizinine göreli yol, `/` ayraçlı. */
  path: z.string().max(300),
  size: z.number().int().nonnegative(),
  kind: z.enum(['skill', 'reference', 'script', 'asset', 'other']),
});
export type SkillFile = z.infer<typeof SkillFile>;

export const SkillSummary = z.object({
  ...SkillMetadata.shape,
  source: DefinitionSource,
  /** Hata düzeyinde sorun yoksa true. Geçersiz skill ajana atanamaz ve çalıştırılamaz. */
  valid: z.boolean(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  archived: z.boolean(),
  revision: z.number().int().positive(),
  workflowStepCount: z.number().int().nonnegative(),
  /** Bu skill'in atandığı ajanlar (ajan tanımlarından türetilir). */
  assignedAgents: z.array(DefinitionName),
  updatedAt: Timestamp,
});
export type SkillSummary = z.infer<typeof SkillSummary>;

export const SkillDetail = z.object({
  skill: SkillSummary,
  /** `SKILL.md` dosyasının tam metni. */
  markdown: z.string(),
  document: SkillDocument,
  issues: z.array(DefinitionIssue),
  files: z.array(SkillFile),
  revisions: z.array(DefinitionRevision),
});
export type SkillDetail = z.infer<typeof SkillDetail>;

/**
 * Görsel düzenleyicinin değişiklikleri. Sunucu bunları metne YEREL olarak uygular: dokunulmayan
 * satırlar, yorumlar, bilinmeyen alanlar ve kullanıcının yazdığı bölümler bayt bayt korunur.
 */
export const SkillEditOp = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('set_metadata'),
    field: z.enum([
      'title',
      'description',
      'version',
      'author',
      'domain',
      'tags',
      'supportedAgents',
      'requiredCapabilities',
      'allowedTools',
      'taskTypes',
    ]),
    value: z.union([z.string().max(1024), z.array(z.string().max(80)).max(40)]),
  }),
  z.object({ op: z.literal('set_section'), id: z.string(), markdown: z.string().max(50_000) }),
  z.object({
    op: z.literal('add_section'),
    kind: SkillSectionKind,
    heading: z.string().min(1).max(200),
    markdown: z.string().max(50_000),
    /** Bu bölümden sonra; yoksa sona. */
    afterId: z.string().optional(),
  }),
  z.object({ op: z.literal('remove_section'), id: z.string() }),
  z.object({
    op: z.literal('add_step'),
    title: z.string().min(1).max(200),
    detail: z.string().max(4000).default(''),
    required: z.boolean().default(false),
    /** Eklenecek konum; yoksa sona. */
    index: z.number().int().nonnegative().optional(),
  }),
  z.object({
    op: z.literal('update_step'),
    index: z.number().int().nonnegative(),
    title: z.string().min(1).max(200).optional(),
    detail: z.string().max(4000).optional(),
    required: z.boolean().optional(),
  }),
  z.object({ op: z.literal('remove_step'), index: z.number().int().nonnegative() }),
  z.object({
    op: z.literal('move_step'),
    from: z.number().int().nonnegative(),
    to: z.number().int().nonnegative(),
  }),
]);
export type SkillEditOp = z.infer<typeof SkillEditOp>;

/** Taşınabilir skill paketi (dışa/içe aktarım). İkili dosyalar base64. */
export const SkillBundle = z.object({
  format: z.literal('jarqa-skill/1'),
  name: DefinitionName,
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(300),
        encoding: z.enum(['utf8', 'base64']),
        content: z.string().max(2_000_000),
      }),
    )
    .min(1)
    .max(200),
});
export type SkillBundle = z.infer<typeof SkillBundle>;
