import { TestAppListResponse } from '@studio/contracts';
import { TEST_APPS_PATH, type UploadSender } from '../test-apps/upload';
import { createApiClient, type ApiClientOptions } from './client';
import { seg, write } from './request';

/**
 * K-391: the test apps of the installation, shared by everybody. A test build is uploaded once
 * and the device bridge installs it on the person's device when a mobile test runs. The upload
 * itself (chunks) is `test-apps/upload.ts`; `send` is the sender it uses.
 */
export type TestAppsApi = ReturnType<typeof createTestAppsApi>;

export function createTestAppsApi(options: ApiClientOptions = {}) {
  const { request, requestEmpty, requestRaw } = createApiClient(options);
  const send: UploadSender = (path, init) => requestRaw(path, init);
  return {
    /** Newest first. */
    list: () => request(TestAppListResponse, TEST_APPS_PATH),
    /** 204. */
    remove: (id: string) => requestEmpty(`${TEST_APPS_PATH}/${seg(id)}`, write('DELETE')),
    /** One request of an upload: the 2xx `Response`, or an `ApiClientError`. */
    send,
  };
}

export const testAppsApi = createTestAppsApi();
