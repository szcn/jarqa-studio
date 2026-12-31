import { z } from 'zod';
import { Id, Timestamp } from './common.ts';

/**
 * K-391: test apps. A test build of the mobile app is uploaded to Studio once and the device
 * bridge (K-379) installs it on the person's own device. The list is the installation's: shared
 * by everybody, like the test environments.
 *
 * The file goes up in chunks (`POST /api/test-apps/uploads`, `PUT …/uploads/:id/:n`,
 * `POST …/uploads/:id/complete`); Studio reads the platform, package and version out of it.
 */

/** The largest single file. */
export const TEST_APP_MAX_BYTES = 500 * 1024 * 1024;
/** One chunk of an upload: every chunk but the last is exactly this long. */
export const TEST_APP_CHUNK_BYTES = 900_000;
/** Versions kept per platform + package; an older one is deleted when a newer one arrives. */
export const TEST_APP_VERSIONS_KEPT = 3;

export const TestAppPlatform = z.enum(['android', 'ios']);
export type TestAppPlatform = z.infer<typeof TestAppPlatform>;

export const TestApp = z.object({
  id: Id,
  platform: TestAppPlatform,
  /** The uploaded file's base name, for display only; never a path on Studio's disk. */
  fileName: z.string().min(1).max(200),
  /** The app's own display name, read out of the file. */
  name: z.string().max(200),
  /** Android: the application id; iOS: the bundle identifier. */
  package: z.string().min(1).max(200),
  version: z.string().max(100),
  build: z.string().max(100),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** The uploader's display name; null when unknown (a local installation has no sign-in). */
  uploadedBy: z.string().max(200).nullable(),
  uploadedAt: Timestamp,
  /**
   * K-429 (roles on): may the person who asked delete this app? Filled only for a Test mühendisi:
   * `true` for what they uploaded themselves, `false` for anybody else's. Additive: absent
   * (roles off, an administrator) means "as before: may delete".
   */
  canDelete: z.boolean().optional(),
});
export type TestApp = z.infer<typeof TestApp>;

/** `GET /api/test-apps`: newest first. */
export const TestAppListResponse = z.object({ items: z.array(TestApp) });
export type TestAppListResponse = z.infer<typeof TestAppListResponse>;

/** `POST /api/test-apps/uploads`. */
export const CreateTestAppUploadRequest = z.object({
  /** As the browser names the file; Studio keeps its base name only. */
  fileName: z.string().min(1).max(1000),
  sizeBytes: z.number().int().positive(),
});
export type CreateTestAppUploadRequest = z.infer<typeof CreateTestAppUploadRequest>;

export const CreateTestAppUploadResponse = z.object({
  uploadId: Id,
  /** Chunk `n` (0-based) holds the bytes from `n * chunkBytes`; the last one is the rest. */
  chunkBytes: z.number().int().positive().max(TEST_APP_CHUNK_BYTES),
});
export type CreateTestAppUploadResponse = z.infer<typeof CreateTestAppUploadResponse>;

/**
 * Why a request was refused: `error.details[0] = { path: 'testApp', message: <code> }`. The
 * sentence itself is `error.message`.
 */
export const TestAppNoticeCode = z.enum([
  'aab',
  'ipa',
  'unsupported',
  'too_large',
  'storage_full',
  'disk_full',
  'busy',
  'incomplete',
  'completing',
  'chunk_size',
  'chunk_index',
  'upload_not_found',
  'not_found',
  'invalid',
]);
export type TestAppNoticeCode = z.infer<typeof TestAppNoticeCode>;

/** One table: the web and Studio's MCP server show the same sentence. */
export const TEST_APP_NOTICE: Record<TestAppNoticeCode, string> = {
  aab: 'AAB dosyası telefona kurulamaz; APK yükle.',
  ipa: 'Gerçek iPhone henüz desteklenmiyor; simülatör için derlenmiş .app dosyasını zip olarak yükle.',
  unsupported:
    'Bu dosya türü desteklenmiyor. Android için .apk, iPhone simülatörü için içinde tek .app olan .zip yükle.',
  too_large: 'Dosya çok büyük; en çok 500 MB yüklenebilir.',
  storage_full:
    'Test uygulamaları için ayrılan alan doldu. Eski uygulamalardan birini silip yeniden yükle.',
  disk_full: "Studio'nun diskinde yer yok. Eski uygulamalardan birini silip yeniden yükle.",
  busy: 'Süren başka yüklemeler var; bitmelerini bekle.',
  incomplete: 'Yükleme tamamlanmadı; eksik parça var.',
  completing: 'Bu yükleme tamamlanıyor; yeni parça kabul edilmez.',
  chunk_size: 'Parça boyutu beklenenle uyuşmuyor; yüklemeyi yeniden başlat.',
  chunk_index: 'Parça numarası bu dosyanın parça sayısının dışında.',
  upload_not_found: 'Yükleme bulunamadı ya da süresi doldu; dosyayı yeniden yükle.',
  not_found: 'Test uygulaması bulunamadı.',
  invalid: 'Dosya okunamadı; geçerli bir .apk ya da içinde tek .app olan .zip yükle.',
};
