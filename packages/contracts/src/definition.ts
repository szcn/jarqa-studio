import { z } from 'zod';
import { Timestamp, Version } from './common.ts';

/**
 * Ajan ve skill tanımlarının ortak yapı taşları. İkisi de diskte okunabilir bir Markdown
 * dosyasıdır (`SKILL.md`, `AGENT.md`): YAML ön bilgi + gövde. Tek doğruluk kaynağı dosyadır;
 * veritabanı tanım içeriği tutmaz. Her kayıt yeni bir revizyon üretir.
 */

/** Dizin adı ve kimlik: küçük harf, rakam, tire. */
export const DefinitionName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'küçük harf, rakam ve tire');
export type DefinitionName = z.infer<typeof DefinitionName>;

/** `builtin`: ürünle gelir, salt okunur (düzenlemek kullanıcı kopyası üretir). */
export const DefinitionSource = z.enum(['builtin', 'user', 'imported']);
export type DefinitionSource = z.infer<typeof DefinitionSource>;

export const DefinitionIssue = z.object({
  severity: z.enum(['error', 'warning']),
  /** Makinece okunur neden: `frontmatter.missing_description`, `workflow.empty`, `path.traversal`… */
  code: z.string().max(80),
  message: z.string().max(500),
  /** Dosyadaki 1 tabanlı satır; bilinmiyorsa yok. */
  line: z.number().int().positive().optional(),
});
export type DefinitionIssue = z.infer<typeof DefinitionIssue>;

export const RevisionOrigin = z.enum([
  'builtin',
  'user',
  'agent',
  'import',
  'rollback',
  'duplicate',
]);
export type RevisionOrigin = z.infer<typeof RevisionOrigin>;

export const DefinitionRevision = z.object({
  /** 1'den başlar, her kayıtta bir artar. */
  revision: z.number().int().positive(),
  version: Version,
  origin: RevisionOrigin,
  note: z.string().max(300).nullable(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: Timestamp,
});
export type DefinitionRevision = z.infer<typeof DefinitionRevision>;

/** Satır tabanlı fark. `context` satırları iki sürümde de vardır. */
export const DiffLine = z.object({
  kind: z.enum(['context', 'added', 'removed']),
  text: z.string(),
  oldLine: z.number().int().positive().nullable(),
  newLine: z.number().int().positive().nullable(),
});
export type DiffLine = z.infer<typeof DiffLine>;

export const DefinitionDiff = z.object({
  from: z.number().int().positive(),
  to: z.number().int().positive(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  hunks: z.array(z.object({ lines: z.array(DiffLine) })),
});
export type DefinitionDiff = z.infer<typeof DefinitionDiff>;

export const DEFINITION_MARKDOWN_MAX = 200_000;
export const DefinitionMarkdown = z.string().min(1).max(DEFINITION_MARKDOWN_MAX);
