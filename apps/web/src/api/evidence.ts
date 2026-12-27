import { Evidence, EvidenceContentSlice } from '@studio/contracts';
import type { z } from 'zod';
import { ApiClientError, createApiClient, type ApiClientOptions } from './client';
import { queryString, seg } from './request';

/** Evidence files can be large (a full-page screenshot, a 256 kB response body). */
export const EVIDENCE_CONTENT_TIMEOUT_MS = 20_000;

export interface EvidenceApiOptions extends ApiClientOptions {
  contentTimeoutMs?: number;
}

/**
 * The file was removed by retention or the storage ceiling (HTTP 410). The metadata still
 * exists (`Evidence.missing`); this is not an error to retry.
 */
export interface EvidenceGone {
  kind: 'gone';
}
export const EVIDENCE_GONE: EvidenceGone = { kind: 'gone' };

export type EvidenceFile = { kind: 'file'; blob: Blob; mediaType: string } | EvidenceGone;
export type EvidenceText = { kind: 'text'; text: string; mediaType: string } | EvidenceGone;
export type EvidenceJson<T> = { kind: 'json'; data: T } | EvidenceGone;
/** A part of a text file. Offsets are UTF-8 BYTE positions in the stored (masked) file. */
export type EvidenceSlice = ({ kind: 'slice' } & EvidenceContentSlice) | EvidenceGone;

/** How much of a text file is read at a time (the server allows 256 kB per slice). */
export const EVIDENCE_SLICE_BYTES = 200_000;

/**
 * The address of an evidence file, for `<a href>`. With `download` the server always answers
 * with `Content-Disposition: attachment`. Never put this address in an `<iframe>` or open it
 * as a document: `sensitive` evidence and every type that is not png/jpeg/json/plain text is
 * an attachment anyway.
 */
export function evidenceContentUrl(id: string, options: { download?: boolean } = {}): string {
  return `/api/evidence/${seg(id)}/content${options.download === true ? '?download=1' : ''}`;
}

export type EvidenceApi = ReturnType<typeof createEvidenceApi>;

/**
 * `/api/evidence/:id`: one piece of evidence and its file. The file is read with `fetch` into
 * memory (a blob for an image, text, or JSON checked against a content schema), so the
 * interface decides how it is drawn; "the file is gone" is told apart by the HTTP status
 * alone (410; its error code is the same `not_found` as an unknown id, which is 404 and thrown).
 */
export function createEvidenceApi(options: EvidenceApiOptions = {}) {
  const { contentTimeoutMs, ...clientOptions } = options;
  const { request, requestRaw } = createApiClient(clientOptions);

  async function open(id: string): Promise<Response | null> {
    try {
      return await requestRaw(evidenceContentUrl(id), {
        headers: { accept: '*/*' },
        cache: 'no-store',
        timeoutMs: contentTimeoutMs ?? EVIDENCE_CONTENT_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 410) return null;
      throw error;
    }
  }
  const mediaTypeOf = (response: Response) =>
    (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();

  return {
    /** Metadata only. An unknown id is 404 `not_found`. */
    get: (id: string) => request(Evidence, `/api/evidence/${seg(id)}`),

    /** The raw file, for an image (`URL.createObjectURL`). */
    async content(id: string): Promise<EvidenceFile> {
      const response = await open(id);
      if (response === null) return EVIDENCE_GONE;
      return { kind: 'file', blob: await response.blob(), mediaType: mediaTypeOf(response) };
    },

    /** The file as text: `page_snapshot` (ARIA YAML), `log`, `summary`. Draw it as text only. */
    async text(id: string): Promise<EvidenceText> {
      const response = await open(id);
      if (response === null) return EVIDENCE_GONE;
      return { kind: 'text', text: await response.text(), mediaType: mediaTypeOf(response) };
    },

    /**
     * One part of a text file, from byte `offset`: a long log or body is read a slice at a
     * time and never downloaded whole. The server moves the borders so that no character,
     * secret reference or mask is cut, so the slice may start a little earlier and end a
     * little later than asked: always go on from `nextOffset`.
     *
     * The server slices text that is not `sensitive` only (415 otherwise). Such a file, which
     * the user asked to see, is read whole and comes back as one slice without a next one.
     */
    async slice(
      id: string,
      offset = 0,
      limit = EVIDENCE_SLICE_BYTES,
      options: { sensitive?: boolean } = {},
    ): Promise<EvidenceSlice> {
      // Known to be sensitive: the server would refuse the slice, so it is not asked for.
      if (options.sensitive !== true) {
        try {
          const slice = await request(
            EvidenceContentSlice,
            `/api/evidence/${seg(id)}/content${queryString({ offset, limit })}`,
            { cache: 'no-store', timeoutMs: contentTimeoutMs ?? EVIDENCE_CONTENT_TIMEOUT_MS },
          );
          return { kind: 'slice', ...slice };
        } catch (error) {
          if (!(error instanceof ApiClientError)) throw error;
          if (error.status === 410) return EVIDENCE_GONE;
          if (error.status !== 415) throw error;
        }
      }
      const response = await open(id);
      if (response === null) return EVIDENCE_GONE;
      const text = await response.text();
      const length = new TextEncoder().encode(text).length;
      return {
        kind: 'slice',
        evidenceId: id,
        mediaType: mediaTypeOf(response),
        offset: 0,
        length,
        totalBytes: length,
        nextOffset: null,
        hasMore: false,
        text,
      };
    },

    /**
     * The file as JSON checked against its content schema (`HttpExchangeContent`,
     * `ConsoleContent`, `NetworkContent`). Content that does not match is `invalid_response`.
     */
    async json<T>(id: string, schema: z.ZodType<T>): Promise<EvidenceJson<T>> {
      const response = await open(id);
      if (response === null) return EVIDENCE_GONE;
      let body: unknown;
      try {
        body = JSON.parse(await response.text()) as unknown;
      } catch {
        body = undefined;
      }
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw new ApiClientError(
          'invalid_response',
          `Evidence content does not match its schema: ${id}`,
          { status: response.status, cause: parsed.error },
        );
      }
      return { kind: 'json', data: parsed.data };
    },
  };
}

export const evidenceApi = createEvidenceApi();
