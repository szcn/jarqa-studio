import { TEST_APP_MAX_BYTES, TEST_APP_NOTICE, type TestApp } from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { deviceBridgeApi } from '../api/deviceBridge';
import { testAppsApi } from '../api/testApps';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { formatBytes } from '../workspace/panels/evidence/shared';
import { TestAppSettings } from './TestAppSettings';

const WARNING = 'Yalnız test sürümünü yükle; canlı uygulamayı yükleme.';

const app = (over: Partial<TestApp> = {}): TestApp => ({
  id: 'app-1',
  platform: 'android',
  fileName: 'deneme-test.apk',
  name: 'Deneme Uygulaması',
  package: 'com.example.deneme',
  version: '4.2.1',
  build: '902',
  sizeBytes: 48_300_000,
  sha256: 'a'.repeat(64),
  uploadedBy: 'Deneme Kişi',
  uploadedAt: '2026-12-30T09:00:00.000Z',
  ...over,
});
const iosApp = app({
  id: 'app-2',
  platform: 'ios',
  fileName: 'Deneme.zip',
  package: 'com.example.deneme.ios',
  version: '4.2.0',
  build: '880',
  uploadedBy: null,
});
const fresh = app({ id: 'app-9', version: '4.3.0', build: '910' });

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const unreachable = () => new ApiClientError('network', 'Server unreachable: /api/x');
const refusal = (status: number, message: string) =>
  new ApiClientError('api', message, { status, code: 'unknown', serverCode: 'test_app' });
const apk = (bytes = 10, name = 'deneme-test.apk') => new File([new Uint8Array(bytes)], name);

function gate() {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, open };
}

/** The list Studio answers with: each read takes the next entry, the last one stays. */
function lists(...answers: (TestApp[] | Error)[]) {
  let read = 0;
  return vi.spyOn(testAppsApi, 'list').mockImplementation(async () => {
    const answer = answers[Math.min(read, answers.length - 1)]!;
    read += 1;
    if (answer instanceof Error) throw answer;
    return { items: answer };
  });
}

/**
 * Studio's upload endpoints. `chunk` runs for each attempt of a chunk (it may wait or throw),
 * `complete` gives the last answer.
 */
function uploads(
  over: {
    chunkBytes?: number;
    create?: () => Response;
    chunk?: (n: number, attempt: number) => void | Promise<void>;
    complete?: () => Response;
  } = {},
) {
  const calls: string[] = [];
  const sizes: number[] = [];
  const attempts = new Map<number, number>();
  const send = vi.spyOn(testAppsApi, 'send').mockImplementation(async (path, init) => {
    calls.push(`${init.method} ${path}`);
    if (path.endsWith('/uploads')) {
      return over.create?.() ?? json({ uploadId: 'up-1', chunkBytes: over.chunkBytes ?? 4 }, 201);
    }
    if (path.endsWith('/complete')) return over.complete?.() ?? json(fresh, 201);
    const n = Number(path.split('/').at(-1));
    const attempt = attempts.get(n) ?? 0;
    attempts.set(n, attempt + 1);
    await over.chunk?.(n, attempt);
    sizes.push((init.body as Blob).size);
    return new Response(null, { status: 204 });
  });
  return { send, calls, sizes };
}

function mount() {
  render(
    <ToastProvider closeLabel={t('common.close')}>
      <TestAppSettings retryPauseMs={0} />
    </ToastProvider>,
  );
  // The refusals are tested with files the picker's `accept` would hide in a real browser
  // (a person can still choose them through "all files").
  return userEvent.setup({ applyAccept: false });
}

const text = (id: string) => screen.getByTestId(id).textContent ?? '';
const picker = () => screen.getByTestId('test-app-file') as HTMLInputElement;
const uploadButton = () => screen.getByTestId('test-app-upload') as HTMLButtonElement;
const bar = () => screen.getByRole('progressbar');
const rowIds = () =>
  within(screen.getByTestId('test-app-list'))
    .getAllByRole('listitem')
    .map((item) => item.getAttribute('data-testid'));

async function choose(user: ReturnType<typeof userEvent.setup>, file: File) {
  await screen.findByTestId('test-app-accepts');
  await user.upload(picker(), file);
}

/** What Studio says about its device bridge: the section is there only where one is offered. */
const bridge = (available: boolean) =>
  vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue({
    available,
    code: 'not_connected',
    message: '',
    computers: [],
    installMac: null,
    installWindows: null,
  });

beforeEach(() => {
  bridge(true);
});
afterEach(() => vi.restoreAllMocks());

describe('TestAppSettings (K-391)', () => {
  it('is not there where the installation has no device bridge, or cannot say', async () => {
    const list = lists([app()]);
    bridge(false);
    mount();
    await waitFor(() => expect(deviceBridgeApi.deviceBridge).toHaveBeenCalled());
    expect(screen.queryByTestId('test-app-settings')).toBeNull();
    expect(list).not.toHaveBeenCalled();

    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockRejectedValue(unreachable());
    mount();
    await waitFor(() => expect(deviceBridgeApi.deviceBridge).toHaveBeenCalled());
    expect(screen.queryByTestId('test-app-settings')).toBeNull();
  });

  it('lists each app: name, platform, package, version and build, size, who and when', async () => {
    lists([app(), iosApp]);
    mount();
    const android = await screen.findByTestId('test-app-app-1');
    expect(screen.getByText(t('settings.testApps.title'))).toBeTruthy();
    expect(within(android).getByTestId('test-app-name').textContent).toBe('Deneme Uygulaması');
    expect(within(android).getByTestId('test-app-platform').textContent).toBe('Android');
    expect(within(android).getByTestId('test-app-package').textContent).toBe('com.example.deneme');
    expect(within(android).getByTestId('test-app-version').textContent).toBe('4.2.1 (902)');
    const facts = within(android).getByTestId('test-app-facts').textContent ?? '';
    expect(facts).toContain(formatBytes(48_300_000));
    expect(facts).toContain(t('settings.testApps.uploadedBy', { name: 'Deneme Kişi' }));
    expect(facts).toContain(formatDateTime('2026-12-30T09:00:00.000Z'));

    const ios = screen.getByTestId('test-app-app-2');
    expect(within(ios).getByTestId('test-app-platform').textContent).toBe('iPhone simülatörü');
    expect(within(ios).getByTestId('test-app-version').textContent).toBe('4.2.0 (880)');
    // Nobody is named when Studio does not know who uploaded it.
    expect(within(ios).getByTestId('test-app-facts').textContent).not.toContain('Yükleyen');
    expect(rowIds()).toEqual(['test-app-app-1', 'test-app-app-2']);
    expect(screen.queryByTestId('test-app-empty')).toBeNull();
    expect(text('test-app-warning')).toBe(WARNING);
  });

  it('nothing uploaded yet: says so, and that a mobile test uses the app on the device', async () => {
    lists([]);
    mount();
    expect((await screen.findByTestId('test-app-empty')).textContent).toBe(
      t('settings.testApps.empty'),
    );
    expect(text('test-app-empty')).toContain('cihazda');
    expect(screen.queryByTestId('test-app-list')).toBeNull();
    expect(uploadButton().disabled).toBe(true);
    expect(picker().accept).toBe('.apk,.zip');
  });

  it('always shows the one sentence and what may be uploaded, also when the list cannot be read', async () => {
    lists(unreachable());
    mount();
    expect((await screen.findByTestId('test-app-error')).textContent).toBe(
      t('common.failure.unreachable'),
    );
    expect(text('test-app-warning')).toBe(WARNING);
    expect(text('test-app-warning')).toBe(t('settings.testApps.warning'));
    expect(text('test-app-accepts')).toContain('.apk');
    expect(text('test-app-accepts')).toContain('.zip');
    expect(text('test-app-accepts')).toContain(`${TEST_APP_MAX_BYTES / (1024 * 1024)} MB`);
    expect(text('test-app-accepts')).toContain('500 MB');
    // A list that could not be read is not an empty list.
    expect(screen.queryByTestId('test-app-empty')).toBeNull();
  });

  it.each([
    ['a file over the limit', 'buyuk.apk', TEST_APP_MAX_BYTES + 1, TEST_APP_NOTICE.too_large],
    ['an .aab', 'uygulama.aab', 10, TEST_APP_NOTICE.aab],
    ['an .ipa', 'uygulama.ipa', 10, TEST_APP_NOTICE.ipa],
    ['another type', 'notlar.txt', 10, TEST_APP_NOTICE.unsupported],
  ])(
    'refuses %s before anything is sent, in Studio’s sentence',
    async (_what, name, size, sentence) => {
      lists([]);
      const { send } = uploads();
      const user = mount();
      const file = apk(1, name);
      Object.defineProperty(file, 'size', { value: size });
      await choose(user, file);
      expect(text('test-app-error')).toBe(sentence);
      expect(uploadButton().disabled).toBe(true);
      await user.click(uploadButton());
      expect(send).not.toHaveBeenCalled();
      expect(screen.queryByRole('progressbar')).toBeNull();
    },
  );

  it('uploads in three chunks, in order, with the progress going up, and reads the list again', async () => {
    const list = lists([app()], [fresh, app()]);
    const gates = [gate(), gate(), gate()];
    const { calls, sizes } = uploads({ chunkBytes: 4, chunk: (n) => gates[n]!.passed });
    const user = mount();
    await choose(user, apk(10));
    expect(screen.queryByRole('progressbar')).toBeNull();
    await user.click(uploadButton());

    // The first chunk is on its way: nothing accepted yet, the picker is closed.
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(bar().getAttribute('aria-valuenow')).toBe('0');
    expect(text('test-app-percent')).toBe(t('settings.testApps.percent', { n: 0 }));
    expect(picker().disabled).toBe(true);
    expect(screen.queryByTestId('test-app-upload')).toBeNull();

    gates[0]!.open();
    await waitFor(() => expect(bar().getAttribute('aria-valuenow')).toBe('40'));
    // One at a time: the third chunk waits for the second.
    expect(calls).toHaveLength(3);
    gates[1]!.open();
    await waitFor(() => expect(bar().getAttribute('aria-valuenow')).toBe('80'));
    expect(text('test-app-percent')).toBe(t('settings.testApps.percent', { n: 80 }));
    gates[2]!.open();

    expect((await screen.findByTestId('test-app-notice')).textContent).toBe(
      t('settings.testApps.uploaded', { name: fresh.name }),
    );
    expect(calls).toEqual([
      'POST /api/test-apps/uploads',
      'PUT /api/test-apps/uploads/up-1/0',
      'PUT /api/test-apps/uploads/up-1/1',
      'PUT /api/test-apps/uploads/up-1/2',
      'POST /api/test-apps/uploads/up-1/complete',
    ]);
    expect(sizes).toEqual([4, 4, 2]);
    // The list is Studio's own again, the new app on top.
    await waitFor(() => expect(rowIds()).toEqual(['test-app-app-9', 'test-app-app-1']));
    expect(list).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull());
    expect(picker().disabled).toBe(false);
    expect(screen.queryByTestId('test-app-error')).toBeNull();
  });

  it('says so when Studio already had the same file (200)', async () => {
    lists([app()]);
    uploads({ chunkBytes: 10, complete: () => json(app(), 200) });
    const user = mount();
    await choose(user, apk(10));
    await user.click(uploadButton());
    expect((await screen.findByTestId('test-app-notice')).textContent).toBe(
      t('settings.testApps.existing'),
    );
    expect(rowIds()).toEqual(['test-app-app-1']);
  });

  it('sends a chunk that failed twice a third time, and finishes', async () => {
    lists([], [fresh]);
    const { calls } = uploads({
      chunkBytes: 10,
      chunk: (_n, attempt) => {
        if (attempt < 2) throw unreachable();
      },
    });
    const user = mount();
    await choose(user, apk(10));
    await user.click(uploadButton());
    expect((await screen.findByTestId('test-app-notice')).textContent).toBe(
      t('settings.testApps.uploaded', { name: fresh.name }),
    );
    expect(calls.filter((call) => call.endsWith('/up-1/0'))).toHaveLength(3);
    expect(calls.at(-1)).toBe('POST /api/test-apps/uploads/up-1/complete');
    expect(screen.queryByTestId('test-app-error')).toBeNull();
  });

  it('a chunk that fails four times ends the upload with the unreachable wording', async () => {
    lists([]);
    const { calls } = uploads({
      chunkBytes: 4,
      chunk: () => {
        throw unreachable();
      },
    });
    const user = mount();
    await choose(user, apk(10));
    await user.click(uploadButton());
    expect((await screen.findByTestId('test-app-error')).textContent).toBe(
      t('common.failure.unreachable'),
    );
    expect(calls.filter((call) => call.endsWith('/up-1/0'))).toHaveLength(4);
    expect(calls).toHaveLength(5);
    expect(calls.some((call) => call.endsWith('/up-1/1') || call.endsWith('/complete'))).toBe(
      false,
    );
    await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull());
    expect(picker().disabled).toBe(false);
    expect(screen.queryByTestId('test-app-notice')).toBeNull();
  });

  it('cancel stops after the chunk on its way and never completes', async () => {
    const list = lists([]);
    const first = gate();
    const { calls } = uploads({
      chunkBytes: 4,
      chunk: (n) => (n === 0 ? first.passed : undefined),
    });
    const user = mount();
    await choose(user, apk(10));
    await user.click(uploadButton());
    await waitFor(() => expect(calls).toHaveLength(2));
    await user.click(screen.getByTestId('test-app-cancel'));
    first.open();
    expect((await screen.findByTestId('test-app-notice')).textContent).toBe(
      t('settings.testApps.cancelled'),
    );
    expect(calls).toEqual(['POST /api/test-apps/uploads', 'PUT /api/test-apps/uploads/up-1/0']);
    await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull());
    expect(picker().disabled).toBe(false);
    expect(screen.queryByTestId('test-app-error')).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('shows Studio’s sentence when the file cannot be read at complete (422)', async () => {
    lists([]);
    uploads({
      chunkBytes: 10,
      complete: () => {
        throw refusal(422, TEST_APP_NOTICE.invalid);
      },
    });
    const user = mount();
    await choose(user, apk(10));
    await user.click(uploadButton());
    expect((await screen.findByTestId('test-app-error')).textContent).toBe(TEST_APP_NOTICE.invalid);
    expect(screen.queryByTestId('test-app-notice')).toBeNull();
    expect(screen.getByTestId('test-app-empty')).toBeTruthy();
  });

  it('shows Studio’s sentence when the upload is refused at the start (409)', async () => {
    lists([]);
    const { calls } = uploads({
      create: () => {
        throw refusal(409, TEST_APP_NOTICE.storage_full);
      },
    });
    const user = mount();
    await choose(user, apk(10));
    await user.click(uploadButton());
    expect((await screen.findByTestId('test-app-error')).textContent).toBe(
      TEST_APP_NOTICE.storage_full,
    );
    expect(calls).toEqual(['POST /api/test-apps/uploads']);
  });

  it('deletes only after the confirmation, then reads the list again', async () => {
    lists([app(), iosApp], [iosApp]);
    const remove = vi.spyOn(testAppsApi, 'remove').mockResolvedValue(undefined);
    const user = mount();
    const row = await screen.findByTestId('test-app-app-1');
    await user.click(
      within(row).getByRole('button', {
        name: t('settings.testApps.removeNamed', { name: 'Deneme Uygulaması' }),
      }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(t('settings.testApps.removeTitle'));
    expect(within(dialog).getByTestId('test-app-remove-file').textContent).toContain(
      'deneme-test.apk',
    );
    // Cancelling deletes nothing.
    await user.click(within(dialog).getByRole('button', { name: t('common.cancel') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(remove).not.toHaveBeenCalled();

    await user.click(within(row).getByTestId('test-app-remove'));
    await user.click(await screen.findByTestId('test-app-remove-confirm'));
    await waitFor(() => expect(rowIds()).toEqual(['test-app-app-2']));
    expect(remove).toHaveBeenCalledExactlyOnceWith('app-1');
    expect(await screen.findByText(t('settings.testApps.removed'))).toBeTruthy();
  });

  it('keeps the app and says why when the delete is refused', async () => {
    lists([app()]);
    vi.spyOn(testAppsApi, 'remove').mockRejectedValue(refusal(409, 'Bu uygulama şu an kuruluyor.'));
    const user = mount();
    await user.click(
      within(await screen.findByTestId('test-app-app-1')).getByTestId('test-app-remove'),
    );
    await user.click(await screen.findByTestId('test-app-remove-confirm'));
    expect((await screen.findByTestId('test-app-remove-error')).textContent).toBe(
      `${t('settings.testApps.removeFailed')} Bu uygulama şu an kuruluyor.`,
    );
    // The dialog is still open (the page behind it is hidden from the accessibility tree).
    expect(screen.getByTestId('test-app-app-1')).toBeTruthy();
  });
});
