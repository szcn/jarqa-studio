/**
 * K-391: reads what an uploaded mobile app file is (platform, package id, version, build, name)
 * from the file on disk, without extracting anything and without a library. The file name's
 * extension decides the kind; the content is then verified.
 *
 * - ".apk": a ZIP with a binary "AndroidManifest.xml" at its root; a name the manifest only
 *   points at is read from "resources.arsc".
 * - ".zip": an iPhone simulator build, exactly one top-level "<Name>.app" directory with its
 *   "Info.plist".
 * - ".aab" and ".ipa" are refused with their own sentence, everything else as unsupported.
 */
import { readStringResource } from './arsc.ts';
import { AxmlError, readAndroidManifest } from './axml.ts';
import { PlistError, readInfoPlist } from './plist.ts';
import { ZIP_MAX_ENTRY_BYTES, ZipError, openZip } from './zip.ts';
import type { ZipArchive, ZipEntry } from './zip.ts';

export interface InspectedTestApp {
  platform: 'android' | 'ios';
  name: string;
  package: string;
  version: string;
  build: string;
}

export type InspectResult =
  | { ok: true; app: InspectedTestApp }
  | { ok: false; code: 'aab' | 'ipa' | 'unsupported' | 'invalid'; message: string };

export const TEST_APP_REFUSALS: { aab: string; ipa: string; unsupported: string; invalid: string } =
  {
    aab: 'AAB dosyası telefona kurulamaz; APK yükle.',
    ipa: 'Gerçek iPhone henüz desteklenmiyor; simülatör için derlenmiş .app dosyasını zip olarak yükle.',
    unsupported:
      'Bu dosya türü desteklenmiyor. Android için .apk, iPhone simülatörü için içinde tek .app olan .zip yükle.',
    invalid: 'Dosya okunamadı: bozuk ya da beklenen biçimde değil.',
  };

const NAME_MAX = 120;
const PACKAGE_MAX = 200;
const VERSION_MAX = 60;
const BUILD_MAX = 40;
/** The largest "resources.arsc" that is read for a name (it is held in memory meanwhile). */
const RESOURCES_MAX_BYTES = 64 * 1024 * 1024;
const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Thrown inside this module for content that is not what its extension promises. */
class Refused extends Error {
  readonly code: 'ipa' | 'unsupported' | 'invalid';

  constructor(code: 'ipa' | 'unsupported' | 'invalid') {
    super(code);
    this.code = code;
  }
}

const refusal = (code: 'aab' | 'ipa' | 'unsupported' | 'invalid'): InspectResult => ({
  ok: false,
  code,
  message: TEST_APP_REFUSALS[code],
});

/** Control characters out, trimmed, clipped without cutting a surrogate pair in two. */
function clean(value: string | null, max: number): string {
  let text = (value ?? '').replace(/\p{Cc}/gu, '').trim();
  if (text.length > max) {
    text = text.slice(0, max);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = text.trimEnd();
  }
  return text;
}

function describe(
  platform: 'android' | 'ios',
  fields: {
    names: (string | null)[];
    package: string | null;
    version: string | null;
    build: string | null;
  },
): InspectedTestApp {
  const id = clean(fields.package, PACKAGE_MAX + 1);
  if (!PACKAGE_ID.test(id)) throw new Refused('invalid');
  const name = fields.names.map((candidate) => clean(candidate, NAME_MAX)).find((n) => n !== '');
  return {
    platform,
    name: name ?? clean(id, NAME_MAX),
    package: id,
    version: clean(fields.version, VERSION_MAX) || '0',
    build: clean(fields.build, BUILD_MAX) || '0',
  };
}

function baseName(fileName: string): string {
  return fileName.split(/[\\/]/).pop() ?? '';
}

function withoutExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The one entry of that exact name; a name listed twice is refused (readers disagree on which wins). */
function only(archive: ZipArchive, name: string): ZipEntry {
  const found = archive.entries.filter((entry) => entry.name === name);
  const entry = found[0];
  if (entry === undefined || found.length !== 1) throw new Refused('invalid');
  return entry;
}

/** Damaged content, as opposed to a file that cannot be read from the disk. */
const isBadContent = (error: unknown): boolean =>
  error instanceof ZipError ||
  error instanceof AxmlError ||
  error instanceof PlistError ||
  error instanceof RangeError;

/**
 * The texts of string resources; null for one that is absent. A table that is missing, damaged or
 * too large costs only these texts: the app itself can still be installed, so it is not refused.
 */
async function resourceTexts(
  archive: ZipArchive,
  ids: readonly (number | null)[],
): Promise<(string | null)[]> {
  if (ids.every((id) => id === null)) return ids.map(() => null);
  try {
    const table = await archive.readEntry(only(archive, 'resources.arsc'), RESOURCES_MAX_BYTES);
    return ids.map((id) => (id === null ? null : readStringResource(table, id)));
  } catch (error) {
    if (error instanceof Refused || isBadContent(error)) return ids.map(() => null);
    throw error;
  }
}

async function inspectApk(archive: ZipArchive, fileName: string): Promise<InspectedTestApp> {
  const bytes = await archive.readEntry(only(archive, 'AndroidManifest.xml'), ZIP_MAX_ENTRY_BYTES);
  const manifest = readAndroidManifest(bytes);
  const [label, versionName] = await resourceTexts(archive, [
    manifest.labelResource,
    manifest.versionNameResource,
  ]);
  return describe('android', {
    names: [manifest.label, label ?? null, withoutExtension(fileName)],
    package: manifest.package,
    version: manifest.versionName ?? versionName ?? null,
    build: manifest.versionCode,
  });
}

async function inspectSimulatorZip(archive: ZipArchive): Promise<InspectedTestApp> {
  const bundles = new Set<string>();
  let payload = false;
  for (const entry of archive.entries) {
    const segments = entry.name.split('/');
    const first = segments[0] ?? '';
    // What Finder's "Compress" adds beside the real content.
    if (first === '__MACOSX' || segments.includes('.DS_Store')) continue;
    if (segments.length < 2) continue;
    if (/\.app$/i.test(first) && first.length > 4) bundles.add(first);
    else if (first === 'Payload' && /\.app$/i.test(segments[1] ?? '')) payload = true;
  }
  const bundle = [...bundles][0];
  if (bundle === undefined || bundles.size !== 1) {
    // "Payload/<Name>.app" is how an .ipa is laid out: a device build, whatever the file is called.
    // Anything else (no .app, two of them, one inside a folder) gets the sentence that says what
    // the zip must hold.
    throw new Refused(bundles.size === 0 && payload ? 'ipa' : 'unsupported');
  }
  const bytes = await archive.readEntry(only(archive, bundle + '/Info.plist'), ZIP_MAX_ENTRY_BYTES);
  const plist = readInfoPlist(bytes);
  // Built for a real iPhone: a simulator would refuse it, but only when the test starts.
  if (plist.DTPlatformName?.toLowerCase() === 'iphoneos') throw new Refused('ipa');
  return describe('ios', {
    names: [plist.CFBundleDisplayName, plist.CFBundleName, bundle.slice(0, -4)],
    package: plist.CFBundleIdentifier,
    version: plist.CFBundleShortVersionString,
    build: plist.CFBundleVersion,
  });
}

/**
 * Never throws for a bad file: that is an "ok: false" answer with the sentence to show. It throws
 * only when the file itself cannot be read (an I/O error).
 */
export async function inspectTestApp(filePath: string, fileName: string): Promise<InspectResult> {
  const name = baseName(fileName);
  const dot = name.lastIndexOf('.');
  const extension = dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
  if (extension === 'aab') return refusal('aab');
  if (extension === 'ipa') return refusal('ipa');
  if (extension !== 'apk' && extension !== 'zip') return refusal('unsupported');

  let archive: ZipArchive | null = null;
  try {
    archive = await openZip(filePath);
    if (archive.entries.some((entry) => entry.unsafe)) return refusal('invalid');
    const app =
      extension === 'apk' ? await inspectApk(archive, name) : await inspectSimulatorZip(archive);
    return { ok: true, app };
  } catch (error) {
    if (error instanceof Refused) return refusal(error.code);
    if (isBadContent(error)) return refusal('invalid');
    throw error;
  } finally {
    await archive?.close();
  }
}
