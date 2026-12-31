/**
 * `app.acquire` (`docs/APP-BUILDS.md`): finds the test build of a Jira issue,
 * downloads it, installs it on the test device, verifies it and writes down what it did.
 *
 * - The device: of a run that the device bridge drives (K-413) the one it drives, an emulator or a
 *   phone on the person's own computer; of any other run an emulator of this machine or a phone on
 *   its USB cable (K-414).
 * - The package that counts is the one in the downloaded file's own manifest (`apk.ts`), read
 *   before every installation, also of a cached file. Not on the app's permission list: it never
 *   reaches a device, whatever link, number or Bitrise answer led to it.
 * - One installation per device at a time, by its label (`Target`). A device on which somebody else
 *   still tests what they installed is left alone (`cihaz_mesgul`).
 * - Every call has one record, and every way out closes it: a result `finished`; a stopped call, or
 *   an error nobody expected, `interrupted`. The contract has no code for those two.
 * - Log lines carry codes, reasons and Studio's own ids: no address, path, device or `adb` output.
 */
import { randomUUID } from 'node:crypto';
import type {
  AppAcquireCode,
  AppAcquireResult,
  AppAcquireToolRequest,
  AppBuildDefinition,
  AppBuildRecord,
  AppBuildWarning,
  AppPhoneReason,
  DeviceBridgeAppReason,
  ExecutionEventInput,
  RunAppBuild,
} from '@studio/contracts';
import type { ExecutionEngine, RunGraphBinding } from '../execution/index.ts';
import type { Logger } from '../logger.ts';
import type { AndroidInstaller } from './adb.ts';
import { apkPackageName } from './apk.ts';
import type { BitriseClient } from './bitrise.ts';
import { resolveBuild } from './resolve.ts';
import type { AppBuildStore } from './store.ts';
import { BitriseError, DownloadError } from './types.ts';
import type { ApkDownloader, AppBuildTarget, BitriseRefsSource, BridgedDevice } from './types.ts';

/**
 * K-414: what the bridge says that the person can put right on the device, so that asking once more
 * makes sense. The rest (another Android, a broken download) stays `kurulum_basarisiz`.
 */
const BRIDGE_PHONE_REASONS: Partial<Record<DeviceBridgeAppReason, AppPhoneReason>> = {
  older: 'surum_yeni',
  signature: 'imza_farkli',
  user_restricted: 'kurulum_engellendi',
  space: 'yer_yok',
  timeout: 'sure_doldu',
};

export interface AppBuildCaller {
  /** The agent run that calls: the one a device bridge drives a device for. */
  runId: string;
  /** The agent run a test run would belong to (`RunCaller.agentRunId`), not a delegated expert's. */
  agentRunId: string;
  conversationId: string | null;
  graph: RunGraphBinding | null;
  /** Aborted when the agent run is stopped. */
  signal: AbortSignal;
}

export interface AppBuildServiceDeps {
  definitions: readonly AppBuildDefinition[];
  refs: BitriseRefsSource;
  /** A new client for each call: its request ceiling covers one. */
  reader: () => BitriseClient;
  downloader: ApkDownloader;
  installer: AndroidInstaller;
  /** K-413: the device a bridged run drives; null: the run has none. Absent: no bridge here. */
  bridge?: ((runId: string) => BridgedDevice | null) | undefined;
  store: AppBuildStore;
  runs: Pick<ExecutionEngine, 'activeFor' | 'attachAppBuild'>;
  publish: (event: ExecutionEventInput) => void;
  logger: Logger;
}

/** What a call has come to so far: its result without the code. */
interface Progress extends Omit<AppAcquireResult, 'code' | 'appBuildId'> {
  /** The device's label (`Target`) or, of a bridged run, its name; once it is known. */
  device: string | null;
}
/** `reason` is for the log; `message` is the bridge's sentence for the person. */
type Finish = (code: AppAcquireCode, reason?: string | null, message?: string) => AppAcquireResult;

/** As many as the contract allows. */
const WARNINGS_MAX = 20;

export class AppBuildService {
  readonly #deps: AppBuildServiceDeps;
  readonly #locks = new Locks();
  /** Calls and clean-ups that are still going. */
  readonly #active = new Set<Promise<unknown>>();

  constructor(deps: AppBuildServiceDeps) {
    this.#deps = deps;
  }

  /** At startup: closes what an earlier process left open, and tidies the cache. */
  recover(): void {
    const { store, logger } = this.#deps;
    const left = store.interruptLeftovers(new Date().toISOString());
    for (const record of left) this.#publish(record);
    if (left.length > 0)
      logger.warn({ appBuilds: left.length }, 'app builds interrupted by the previous shutdown');
    this.#cleanUp();
  }

  /** Resolves when nothing is going any more, at the latest after `ms`. */
  async idle(ms: number): Promise<void> {
    const timeout = AbortSignal.timeout(Math.max(1, ms));
    await Promise.race([
      Promise.allSettled(this.#active),
      new Promise((resolve) => timeout.addEventListener('abort', resolve, { once: true })),
    ]);
  }

  recent(limit: number): AppBuildRecord[] {
    return this.#deps.store.list(limit);
  }

  installedBy(agentRunId: string): RunAppBuild[] {
    return this.#deps.store.installedBy(agentRunId);
  }

  /**
   * Where a build is installed for this agent run: the person's computer (the device bridge drives
   * its device), an emulator beside this server, or nowhere (a shared server has no `adb`, and no
   * bridge drives this run).
   */
  target(runId: string): AppBuildTarget {
    const { bridge, installer } = this.#deps;
    if ((bridge?.(runId) ?? null) !== null) return 'bridge';
    return bridge !== undefined && !installer.available ? 'nowhere' : 'here';
  }

  /** `cancelled`: the agent run was stopped. `technical_error`: not foreseen; the log has its name. */
  async acquire(
    request: AppAcquireToolRequest,
    caller: AppBuildCaller,
  ): Promise<AppAcquireResult | 'cancelled' | 'technical_error'> {
    const { store, logger } = this.#deps;
    const { agentRunId, conversationId } = caller;
    const ids = { id: randomUUID(), agentRunId, conversationId };
    store.insert({ ...ids, issueKey: request.issueKey, startedAt: new Date().toISOString() });
    this.#publish({ ...ids, state: 'running', code: null });
    try {
      return await this.#track(this.#acquire(ids, request, caller));
    } catch (err) {
      store.interrupt(ids.id, new Date().toISOString());
      this.#publish({ ...ids, state: 'interrupted', code: null });
      const cancelled = caller.signal.aborted;
      // The error itself could name an address or a path.
      const errorName = cancelled ? null : err instanceof Error ? err.name : typeof err;
      logger[cancelled ? 'info' : 'error'](
        { appBuildId: ids.id, issueKey: request.issueKey, errorName },
        'app build interrupted',
      );
      return cancelled ? 'cancelled' : 'technical_error';
    }
  }

  async #acquire(
    ids: { id: string; agentRunId: string; conversationId: string | null },
    request: AppAcquireToolRequest,
    caller: AppBuildCaller,
  ): Promise<AppAcquireResult> {
    const { definitions, refs, reader, downloader, installer, store, runs, logger } = this.#deps;
    const { signal } = caller;
    const { issueKey, clearData = false } = request;
    const client = reader();
    const startedAt = Date.now();
    let progress: Progress = {
      build: null,
      source: null,
      warnings: [],
      candidates: [],
      questionReason: null,
      phoneReason: null,
      device: null,
    };

    const finish: Finish = (code, reason = null, message) => {
      const { device, ...result } = progress;
      const { build, source, warnings } = result;
      const finishedAt = new Date().toISOString();
      store.finish(ids.id, { code, build, source, warnings, device, finishedAt });
      if (code === 'kuruldu' && build && source)
        runs.attachAppBuild(
          {
            appBuildId: ids.id,
            issueKey,
            build,
            source,
            warnings,
            device,
            installedAt: finishedAt,
          },
          caller,
        );
      // Last: whoever hears it reads the record and the test run again.
      this.#publish({ ...ids, state: 'finished', code });
      logger.info(
        {
          appBuildId: ids.id,
          issueKey,
          code,
          reason,
          buildNumber: build?.buildNumber ?? null,
          requests: client.requests,
          ms: Date.now() - startedAt,
        },
        'app build acquired',
      );
      return { code, appBuildId: ids.id, ...result, ...(message === undefined ? {} : { message }) };
    };

    /* Which build? */
    const { result, picked, failure } = await resolveBuild(
      { definitions, refs, reader: client },
      request,
      { conversationId: caller.conversationId, signal },
    );
    signal.throwIfAborted();
    const { code: selected, ...selection } = result;
    progress = { ...progress, ...selection };
    if (selected !== 'secildi') return finish(selected, failure);
    if (picked === null || selection.build === null) throw new Error('seçilen build eksik');

    /* Which device? Asked before the download: without one it would be for nothing. */
    const bridgedDevice = () => {
      const found = this.#deps.bridge?.(caller.runId) ?? null;
      if (found === null) return null;
      progress.device = found.name;
      if (found.blocked !== null) return finish('cihaz_yok', 'kopru', found.blocked);
      return found.platform === picked.app.platform
        ? found
        : finish('cihaz_desteklenmiyor', 'kopru_platform');
    };
    const bridged = bridgedDevice();
    if (bridged && 'code' in bridged) return bridged;
    const targetFor = async (device: string) => {
      const found = await installer.find(device, signal);
      if ('code' in found) {
        progress.phoneReason = 'phoneReason' in found ? found.phoneReason : null;
        return found;
      }
      const { label } = found.target;
      progress.device = label;
      const testRunId = runs.activeFor(caller)?.id ?? null;
      return store.isTaken(label, { agentRunId: caller.agentRunId, testRunId })
        ? ({ code: 'cihaz_mesgul', reason: null } as const)
        : found;
    };
    const { device } = request;
    const first = bridged !== null || device === undefined ? null : await targetFor(device);
    if (first && 'code' in first) return finish(first.code, first.reason);

    /* The file. Named in the record first, so that no clean-up takes it from here on. */
    const { artifactSlug } = picked.artifact;
    const { appSlug, buildSlug } = picked.build;
    store.setArtifact(ids.id, artifactSlug);
    let apk;
    try {
      apk = await downloader.download({
        artifactSlug,
        // With the download's signal: it may go on for somebody else.
        freshAddress: (shared) =>
          client.downloadAddress({ appSlug, buildSlug, artifactSlug }, shared),
        signal,
      });
    } catch (err) {
      signal.throwIfAborted();
      if (err instanceof DownloadError || err instanceof BitriseError)
        return finish(err.code, err.reason);
      throw err;
    }
    this.#cleanUp();

    /* What is in it? From here on the file's own name counts, not the one Bitrise gave. */
    const { sha256, sizeBytes } = apk;
    const packageName = await apkPackageName(apk.path);
    progress.build = { ...selection.build, sha256, sizeBytes };
    if (packageName === null) return finish('indirme_basarisiz', 'paket_adi_okunamadi');
    progress.build.packageName = packageName;
    const allowedPackages = picked.app.packages;
    if (!allowedPackages.includes(packageName)) return finish('uretim_paketi', 'dosyadaki_paket');
    if (bridged !== null) {
      // Again: the run may have moved to another device while the file was downloading.
      const now = bridgedDevice();
      if (now === null) return finish('cihaz_yok', 'kopru_bitti');
      if ('code' in now) return now;
      const { buildNumber, versionName, versionCode } = progress.build;
      const installed = await now.install(
        {
          id: ids.id,
          file: apk.path,
          sha256,
          title: picked.app.title,
          packageName,
          versionName: versionName ?? `#${buildNumber}`,
          versionCode: versionCode ?? String(buildNumber),
        },
        signal,
      );
      if (installed.status === 'failed') {
        const { reason, message } = installed;
        progress.phoneReason = BRIDGE_PHONE_REASONS[reason] ?? null;
        return finish(
          progress.phoneReason === null ? 'kurulum_basarisiz' : 'telefonda_islem_gerekli',
          `kopru_${reason}`,
          message,
        );
      }
      progress.device = installed.device;
      // The bridge never clears an app's data. An older one does not say whether there was any.
      if (installed.kept === true || (clearData && installed.kept === null)) {
        const codes: AppBuildWarning['code'][] = ['veri_korundu'];
        if (clearData) codes.push('veri_temizlenmedi');
        progress.warnings = [
          ...progress.warnings,
          ...codes.map((code): AppBuildWarning => ({ code, buildNumbers: [] })),
        ].slice(-WARNINGS_MAX);
      }
      return finish('kuruldu');
    }
    if (device === undefined || first === null) return finish('indirildi');

    return this.#locks.run(first.target.label, signal, async () => {
      // Again: somebody may have installed theirs while this one was downloading or waiting.
      const now = await targetFor(device);
      if ('code' in now) return finish(now.code, now.reason);
      if (now.target.label !== first.target.label) return finish('cihaz_yok', 'cihaz_degisti');
      const { code, reason, phoneReason, warnings } = await installer.install(
        now.target,
        { path: apk.path, sha256, packageName, allowedPackages, clearData },
        signal,
      );
      const more = warnings.map((warning): AppBuildWarning => ({
        code: warning,
        buildNumbers: [],
      }));
      progress.warnings = [...progress.warnings, ...more].slice(-WARNINGS_MAX);
      progress.phoneReason = phoneReason ?? null;
      return finish(code, reason);
    });
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#active.add(work);
    const forget = (): void => void this.#active.delete(work);
    work.then(forget, forget);
    return work;
  }

  /** In the background; a file that could not be removed is no reason to stop anything. */
  #cleanUp(): void {
    const work = this.#deps.downloader.cleanUp().catch((err: unknown) => {
      const reason = err instanceof DownloadError ? err.reason : 'bilinmiyor';
      this.#deps.logger.warn({ reason }, 'app build cache could not be cleaned up');
    });
    void this.#track(work);
  }

  #publish({
    id,
    agentRunId,
    conversationId,
    state,
    code,
  }: Pick<AppBuildRecord, 'id' | 'agentRunId' | 'conversationId' | 'state' | 'code'>): void {
    this.#deps.publish({
      type: 'app.build.changed',
      sessionId: conversationId,
      payload: { appBuildId: id, agentRunId, conversationId, state, code },
    });
  }
}

/** One at a time for each name, in the order they came. */
class Locks {
  readonly #last = new Map<string, Promise<void>>();

  /** Throws when `signal` is aborted while waiting. */
  async run<T>(name: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const before = this.#last.get(name) ?? Promise.resolve();
    const mine = Promise.withResolvers<void>();
    // Whoever comes next waits for those before as well: this one may give up its place early.
    const last = before.then(() => mine.promise);
    this.#last.set(name, last);
    try {
      signal.throwIfAborted();
      const stopped = Promise.withResolvers<never>();
      const stop = (): void => stopped.reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      try {
        await Promise.race([before, stopped.promise]);
      } finally {
        signal.removeEventListener('abort', stop);
      }
      signal.throwIfAborted();
      return await work();
    } finally {
      mine.resolve();
      if (this.#last.get(name) === last) this.#last.delete(name);
    }
  }
}
