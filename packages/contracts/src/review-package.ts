/**
 * FAZ 8 §14–§16 (FAZ 9'da genişletildi): FAZ 1–9 toplu inceleme paketinin üst verisi. Arayüz ve sunucu kullanmaz; inceleme
 * betikleri (`scripts/review-zip.ts`, ekran görüntüsü betiği) ve belge ajanı aynı biçimde yazar ve
 * doğrular. İçerik taşımaz: yol, boyut, özet, durum.
 */
import { z } from 'zod';
import { Timestamp } from './common.ts';

export const REVIEW_PACKAGE_DIR = 'docs/review/phase-01-09';
export const REVIEW_ZIP_NAME = 'jarqa-studio-review-phase-1-9.zip';

/** Paketin kapsadığı son faz; matrisin `Phase` sütunu `1` … bu değer ya da `7.1` … `7.4`. */
export const REVIEW_LAST_PHASE = 9;
/** Özellik matrisi satırının fazı: `1` … `9`, ya da `7.1` … `7.4`. */
export const REVIEW_PHASE_PATTERN = /^[1-9](\.[1-4])?$/;

/** §14 zorunlu belgeler, sırasıyla. */
export const REVIEW_PACKAGE_FILES = [
  '00-INDEX.md',
  '01-PRODUCT-SUMMARY.md',
  '02-ARCHITECTURE.md',
  '03-FEATURE-MATRIX.md',
  '04-AGENT-RUNTIME.md',
  '05-SKILL-ENGINE.md',
  '06-CLAUDE-INTEGRATION.md',
  '07-EXECUTION-ENGINE.md',
  '08-DYNAMIC-WORKSPACE.md',
  '09-JIRA-INTEGRATION.md',
  '10-HINDSIGHT.md',
  '11-KNOWLEDGE-QUALITY.md',
  '12-SECURITY-PRIVACY.md',
  '13-TEST-RESULTS.md',
  '14-PERFORMANCE.md',
  '15-KNOWN-ISSUES.md',
  '16-EFFORT.md',
  '17-ACCEPTANCE.md',
  '18-REVIEW-GUIDE.md',
] as const;

/** §15 ekranları (1 tabanlı sıra = dizindeki konum). */
export const REVIEW_SCREENS = [
  'landing',
  'skill-mode',
  'conversation',
  'claude-connection',
  'agents',
  'agent-details',
  'custom-agent-creation',
  'skill-library',
  'skill-editor',
  'skill-version-diff',
  'skill-workflow',
  'dynamic-workspace',
  'live-browser',
  'api-inspector',
  'multi-agent-execution',
  'execution-timeline',
  'assertions',
  'failed-test',
  'evidence-viewer',
  'runs',
  'reports',
  'jira-integration',
  'jira-analysis',
  'coverage-matrix',
  'knowledge-overview',
  'knowledge-sources',
  'knowledge-explorer',
  'hindsight-dashboard',
  'knowledge-aware-execution',
  'final-report',
] as const;
export const ReviewScreen = z.enum(REVIEW_SCREENS);

/**
 * §15'in numaralı listesinin DIŞINDAKİ faz görüntüleri: `screenshots/<dir>/<dosya>`. Numaralı liste
 * sabittir (`REVIEW_SCREENS`); sonraki fazların gerçek tarayıcı görüntüleri burada adıyla durur ve
 * `review:zip` her birinin varlığını denetler.
 */
export const REVIEW_PHASE_SCREENSHOTS = [
  {
    phase: '9',
    dir: 'faz9',
    /** K-332a: dış MCP kartı ve korumalar rozeti (22.12, gerçek derleme, sentetik veri). */
    files: [
      'mcp-list-desktop.png',
      'mcp-form-top-desktop.png',
      'mcp-form-refused-desktop.png',
      'mcp-secret-set-desktop.png',
      'mcp-test-result-desktop.png',
      'guards-badge-off-desktop.png',
      'mcp-list-mobile.png',
      'mcp-secret-mobile.png',
      'guards-badge-off-mobile.png',
    ],
  },
] as const;
export type ReviewScreen = z.infer<typeof ReviewScreen>;

/** Masaüstü ve mobil görüntüsü de istenen kritik ekranlar. */
export const REVIEW_CRITICAL_SCREENS = [
  'landing',
  'conversation',
  'dynamic-workspace',
  'live-browser',
  'multi-agent-execution',
  'failed-test',
  'evidence-viewer',
  'reports',
  'knowledge-overview',
  'final-report',
] as const satisfies readonly ReviewScreen[];

export const FeatureImplementation = z.enum(['complete', 'partial', 'missing', 'blocked']);
export type FeatureImplementation = z.infer<typeof FeatureImplementation>;

/** Doğrulama düzeyi: gerçek kabul, otomatik test, elle, doğrulanmadı, engelli. */
export const FeatureVerification = z.enum([
  'verified_real',
  'verified_automated',
  'verified_manual',
  'unverified',
  'blocked',
]);
export type FeatureVerification = z.infer<typeof FeatureVerification>;

/** §14 özellik matrisi satırı. */
export const FeatureMatrixRow = z.object({
  id: z.string().regex(/^F\d{1,2}(\.\d)?-\d{2,3}$/),
  /** `1` … `9`, ya da `7.1` … `7.4`. */
  phase: z.string().regex(REVIEW_PHASE_PATTERN),
  requirement: z.string().min(1).max(400),
  implementation: FeatureImplementation,
  verification: FeatureVerification,
  sourceFiles: z.array(z.string().max(300)).max(30),
  testEvidence: z.array(z.string().max(300)).max(30),
  knownLimitations: z.array(z.string().max(400)).max(20),
  /** `docs/KNOWN_ISSUES.md` numaraları. */
  knownIssues: z.array(z.number().int().positive()).max(30),
});
export type FeatureMatrixRow = z.infer<typeof FeatureMatrixRow>;

/** ZIP'in bildirimi (`MANIFEST.json`): betik yazar, açılan kopya buna göre denetlenir. */
export const ReviewPackageManifest = z.object({
  name: z.literal(REVIEW_ZIP_NAME),
  generatedAt: Timestamp,
  git: z.object({
    head: z.string().regex(/^[0-9a-f]{40}$/),
    describe: z.string().max(200),
    branch: z.string().max(200),
    dirty: z.boolean(),
  }),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        bytes: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .max(20_000),
  screenshots: z
    .array(
      z.object({
        screen: ReviewScreen,
        viewport: z.enum(['desktop', 'mobile']),
        path: z.string().max(500),
      }),
    )
    .max(200),
  /** `REVIEW_PHASE_SCREENSHOTS`'tan bulunanlar (eklemeli; FAZ 9). */
  phaseScreenshots: z
    .array(
      z.object({
        phase: z.string().regex(REVIEW_PHASE_PATTERN),
        path: z.string().max(500),
      }),
    )
    .max(200)
    .optional(),
  /** Temizlik taraması: aranan kalıpların ADLARI ve bulgu sayısı (bulgu metni yazılmaz). */
  sanitization: z.object({
    scannedFiles: z.number().int().nonnegative(),
    patterns: z.array(z.string().max(80)).max(50),
    findings: z.number().int().nonnegative(),
  }),
  excluded: z.array(z.string().max(200)).max(100),
});
export type ReviewPackageManifest = z.infer<typeof ReviewPackageManifest>;
