import { TEST_APP_MAX_BYTES, type TestApp } from '@studio/contracts';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiClientError } from '../api/client';
import { deviceBridgeApi } from '../api/deviceBridge';
import { readFailureText } from '../api/readFailure';
import { testAppsApi } from '../api/testApps';
import { Button, Dialog, Panel, toast } from '../ds';
import { t, type MessageKey } from '../i18n';
import { formatDateTime } from '../lib/format';
import { testAppRefusal, uploadPercent, uploadTestApp } from '../test-apps/upload';
import { formatBytes } from '../workspace/panels/evidence/shared';

const MAX_MB = TEST_APP_MAX_BYTES / (1024 * 1024);

/**
 * One line for a failure: Studio's own sentence when it refused (`error.message`), the usual
 * wording when it could not be reached, else the shared summary of a failed request.
 */
function failureLine(error: unknown): string {
  if (error instanceof ApiClientError && error.kind === 'api' && !error.isUnreachable) {
    return error.message;
  }
  return readFailureText(error).summary;
}

/** "4.2.1 (902)"; whichever half the file did not carry is left out. */
const versionOf = (app: TestApp): string =>
  [app.version, app.build === '' ? '' : `(${app.build})`].filter((part) => part !== '').join(' ');

const nameOf = (app: TestApp): string => (app.name === '' ? app.fileName : app.name);

function RemoveDialog({
  app,
  onClose,
  onRemoved,
}: {
  app: TestApp;
  onClose(): void;
  onRemoved(): void;
}) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (removing) return;
    setRemoving(true);
    setError(null);
    try {
      await testAppsApi.remove(app.id);
    } catch (cause) {
      // Already gone is what was asked for.
      if (!(cause instanceof ApiClientError && cause.status === 404)) {
        setRemoving(false);
        return setError(`${t('settings.testApps.removeFailed')} ${failureLine(cause)}`);
      }
    }
    toast({ tone: 'success', title: t('settings.testApps.removed') });
    onRemoved();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !removing) onClose();
      }}
      title={t('settings.testApps.removeTitle')}
      description={t('settings.testApps.removeBody', { name: nameOf(app) })}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button variant="ghost" disabled={removing} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="danger"
            loading={removing}
            onClick={() => void remove()}
            data-testid="test-app-remove-confirm"
          >
            {t('settings.testApps.remove')}
          </Button>
        </>
      }
    >
      <p className="font-mono text-sm break-all text-fg" data-testid="test-app-remove-file">
        {[app.fileName, versionOf(app)].filter((part) => part !== '').join(' · ')}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-failure" data-testid="test-app-remove-error">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

function AppRow({
  app,
  disabled,
  onRemove,
}: {
  app: TestApp;
  disabled: boolean;
  onRemove(): void;
}) {
  const name = nameOf(app);
  const version = versionOf(app);
  return (
    <li
      className="flex flex-wrap items-start gap-x-3 gap-y-1.5"
      data-testid={'test-app-' + app.id}
      data-platform={app.platform}
    >
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
          <span className="font-medium break-words text-fg" data-testid="test-app-name">
            {name}
          </span>
          <span className="text-xs text-fg-secondary" data-testid="test-app-platform">
            {t(('settings.testApps.platform.' + app.platform) as MessageKey)}
          </span>
          {version === '' ? null : (
            <span className="font-mono text-xs text-fg-body" data-testid="test-app-version">
              {version}
            </span>
          )}
        </span>
        <span
          className="font-mono text-xs break-all text-fg-secondary"
          data-testid="test-app-package"
        >
          {app.package}
        </span>
        <span className="text-xs text-fg-muted" data-testid="test-app-facts">
          {[
            formatBytes(app.sizeBytes),
            app.uploadedBy === null
              ? null
              : t('settings.testApps.uploadedBy', { name: app.uploadedBy }),
            formatDateTime(app.uploadedAt),
          ]
            .filter((part) => part !== null)
            .join(' · ')}
        </span>
      </div>
      {/* K-429: a Test mühendisi deletes only what they uploaded; absent means "as before". */}
      {app.canDelete === false ? null : (
        <Button
          size="sm"
          variant="danger"
          disabled={disabled}
          aria-label={t('settings.testApps.removeNamed', { name })}
          onClick={onRemove}
          data-testid="test-app-remove"
        >
          {t('settings.testApps.remove')}
        </Button>
      )}
    </li>
  );
}

interface Progress {
  fileName: string;
  sent: number;
  total: number;
}

/**
 * K-391: "Test uygulamaları". A test build of the mobile app is uploaded to Studio once and the
 * device bridge installs it on the person's device when a mobile test runs. The list is the
 * installation's, shared by everybody. The section has one error line: Studio's own sentence
 * when it refused, and the same sentences (from the contract) for what is refused before
 * anything is sent.
 */
/**
 * K-391: the test apps are what the device bridge installs on a person's device, so the section
 * is there only where the installation has a device bridge (the server says so); elsewhere an
 * uploaded app would be used by nothing. A failed read keeps it hidden.
 */
export function TestAppSettings(props: { retryPauseMs?: number }) {
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    let alive = true;
    void deviceBridgeApi.deviceBridge().then(
      (view) => {
        if (alive) setOffered(view.available);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);
  return offered ? <TestAppList {...props} /> : null;
}

function TestAppList({ retryPauseMs }: { retryPauseMs?: number }) {
  const [items, setItems] = useState<TestApp[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [removing, setRemoving] = useState<TestApp | null>(null);
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const hintId = useId();

  /** Reads the list; a failed read keeps what is on screen and says why. */
  const load = useCallback(
    () =>
      testAppsApi.list().then(
        (answer) => ({ items: answer.items, failure: null }),
        (cause: unknown) => ({ items: null, failure: failureLine(cause) }),
      ),
    [],
  );

  useEffect(() => {
    let alive = true;
    void load().then((read) => {
      if (!alive) return;
      if (read.items !== null) setItems(read.items);
      else setError(read.failure);
    });
    return () => {
      alive = false;
      // Leaving the page gives the upload up; Studio removes the half-finished file itself.
      controller.current?.abort();
    };
  }, [load]);

  const refresh = async () => {
    const read = await load();
    if (read.items !== null) setItems(read.items);
  };

  const uploading = progress !== null;

  const choose = (next: File | null) => {
    setNotice(null);
    setError(next === null ? null : testAppRefusal(next));
    setFile(next);
  };

  const upload = async () => {
    if (file === null || uploading) return;
    const refusal = testAppRefusal(file);
    if (refusal !== null) return setError(refusal);
    const abort = new AbortController();
    controller.current = abort;
    setError(null);
    setNotice(null);
    setProgress({ fileName: file.name, sent: 0, total: file.size });
    try {
      const result = await uploadTestApp({
        file,
        send: testAppsApi.send,
        signal: abort.signal,
        retryPauseMs,
        onProgress: (sent, total) => setProgress({ fileName: file.name, sent, total }),
      });
      if (result.outcome === 'cancelled') setNotice(t('settings.testApps.cancelled'));
      else {
        setNotice(
          result.outcome === 'existing'
            ? t('settings.testApps.existing')
            : t('settings.testApps.uploaded', { name: nameOf(result.app) }),
        );
        setFile(null);
        if (input.current) input.current.value = '';
      }
    } catch (cause) {
      setError(failureLine(cause));
    } finally {
      controller.current = null;
      // Whatever happened, the list on screen is Studio's own again.
      await refresh();
      setProgress(null);
    }
  };

  const percent = progress === null ? 0 : uploadPercent(progress.sent, progress.total);

  return (
    <Panel flush title={t('settings.testApps.title')}>
      <div className="flex flex-col gap-3 px-4 py-3.5" data-testid="test-app-settings">
        <p className="text-sm font-medium text-pretty text-fg" data-testid="test-app-warning">
          {t('settings.testApps.warning')}
        </p>
        <p className="text-xs text-pretty text-fg-muted" id={hintId} data-testid="test-app-accepts">
          {t('settings.testApps.accepts', { max: MAX_MB })}
        </p>

        {items === null ? (
          error === null ? (
            <p className="text-sm text-fg-muted" role="status">
              {t('settings.testApps.loading')}
            </p>
          ) : null
        ) : items.length === 0 ? (
          <p className="text-sm text-pretty text-fg-muted" data-testid="test-app-empty">
            {t('settings.testApps.empty')}
          </p>
        ) : (
          <ul
            className="flex flex-col gap-3"
            aria-label={t('settings.testApps.listLabel')}
            data-testid="test-app-list"
          >
            {items.map((app) => (
              <AppRow
                key={app.id}
                app={app}
                disabled={uploading}
                onRemove={() => setRemoving(app)}
              />
            ))}
          </ul>
        )}

        <div className="flex flex-col gap-2">
          <label htmlFor={inputId} className="text-sm font-medium text-fg">
            {t('settings.testApps.fileLabel')}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={input}
              id={inputId}
              type="file"
              accept=".apk,.zip"
              disabled={uploading}
              aria-describedby={hintId}
              onChange={(event) => choose(event.target.files?.[0] ?? null)}
              className="min-w-0 text-sm text-fg-body file:mr-3 file:h-8 file:rounded-sm file:border file:border-line file:bg-panel file:px-3 file:text-sm file:font-medium file:text-fg"
              data-testid="test-app-file"
            />
            {uploading ? (
              <Button onClick={() => controller.current?.abort()} data-testid="test-app-cancel">
                {t('settings.testApps.cancel')}
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={file === null || testAppRefusal(file) !== null}
                onClick={() => void upload()}
                data-testid="test-app-upload"
              >
                {t('settings.testApps.upload')}
              </Button>
            )}
          </div>
        </div>

        {progress !== null ? (
          <div className="flex flex-col gap-1.5" data-testid="test-app-progress">
            <div className="flex items-center gap-3">
              <div
                role="progressbar"
                aria-label={t('settings.testApps.progressLabel', { file: progress.fileName })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-raised"
              >
                <div
                  className="h-full rounded-full bg-brand-fill transition-[width] motion-fast"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <span
                className="font-mono text-xs text-fg tabular-nums"
                data-testid="test-app-percent"
              >
                {t('settings.testApps.percent', { n: percent })}
              </span>
            </div>
            <p className="text-xs break-all text-fg-secondary" role="status">
              {t(
                progress.sent >= progress.total
                  ? 'settings.testApps.checking'
                  : 'settings.testApps.uploading',
                { file: progress.fileName },
              )}
            </p>
          </div>
        ) : null}

        {notice !== null ? (
          <p
            className="text-sm text-pretty text-fg-body"
            role="status"
            data-testid="test-app-notice"
          >
            {notice}
          </p>
        ) : null}
        {error !== null ? (
          <p className="text-sm text-pretty text-failure" role="alert" data-testid="test-app-error">
            {error}
          </p>
        ) : null}
      </div>

      {removing !== null ? (
        <RemoveDialog
          key={removing.id}
          app={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null);
            setError(null);
            void refresh();
          }}
        />
      ) : null}
    </Panel>
  );
}
