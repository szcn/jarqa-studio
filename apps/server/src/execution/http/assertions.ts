/**
 * `HttpSession.check`: bir yanıt üzerinde deterministik doğrulamalar.
 *
 * Durumlar: `passed` / `failed` ürün davranışını, `error` ise doğrulamanın yapılamadığını
 * söyler (yanıt yok, yol ya da şema bozuk, belge yüklenmemiş, gövde okuma sınırında kesilmiş).
 * Hiçbir şeyi sınamayan doğrulama (boş şema, "en az 0 öğe", boş metni içerme) da `error`
 * verir: her yanıtta geçeceği için "geçti" demesi kanıt değildir.
 *
 * Doğrulamalar maskesiz `response.json` ve maskesiz başlıklarla çalışır; sonuçtaki `actual`
 * ise kayda girdiği için maskelenir.
 */
import type { ApiAssertionSpec, Json } from '@studio/contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

import type { ApiAssertionOutcome, HttpExchange } from '../ports.ts';
import { MASK, isSensitiveField, isSensitiveHeader, maskJson, maskJsonValues } from './mask.ts';
import type { LoadedOpenApi } from './openapi.ts';
import { describeSchemaErrors, resolveLocalRef } from './openapi.ts';
import { parsePath, readPath } from './path.ts';
import type { PathSegment } from './path.ts';
import { exchangePrivate } from './request.ts';
import { regexSubjectTooLong, scanSchema, schemaConstrains } from './schema-guard.ts';

const MAX_ACTUAL_CHARS = 4000;

type Result = Pick<ApiAssertionOutcome, 'status' | 'expected' | 'actual' | 'reason'>;
type Response = NonNullable<HttpExchange['response']>;

function typeOf(value: Json): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

export function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index] as Json));
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key] as Json, b[key] as Json));
}

export function describeAssertion(spec: ApiAssertionSpec): string {
  switch (spec.type) {
    case 'status':
      return `Durum kodu ${spec.expected} olmalı`;
    case 'status_in':
      return `Durum kodu şunlardan biri olmalı: ${spec.expected.join(', ')}`;
    case 'field_exists':
      return `"${spec.path}" alanı yanıtta bulunmalı`;
    case 'field_absent':
      return `"${spec.path}" alanı yanıtta bulunmamalı`;
    case 'field_equals':
      return `"${spec.path}" alanı beklenen değere eşit olmalı`;
    case 'field_type':
      return `"${spec.path}" alanının türü ${spec.expected} olmalı`;
    case 'array_length': {
      const word = { eq: 'tam', gte: 'en az', lte: 'en çok' }[spec.compare ?? 'eq'];
      return `"${spec.path}" dizisinin uzunluğu ${word} ${spec.expected} olmalı`;
    }
    case 'header':
      return spec.match === 'contains'
        ? `"${spec.name}" başlığı beklenen metni içermeli`
        : `"${spec.name}" başlığı beklenen değere eşit olmalı`;
    case 'response_time':
      return `Yanıt süresi en çok ${spec.maxMs} ms olmalı`;
    case 'schema':
      return 'Yanıt gövdesi verilen JSON şemasına uymalı';
    case 'openapi':
      return 'Yanıt, yüklenen OpenAPI belgesindeki tanıma uymalı';
  }
}

function expectedOf(spec: ApiAssertionSpec): Json {
  switch (spec.type) {
    case 'status':
    case 'status_in':
    case 'field_equals':
    case 'field_type':
      return spec.expected;
    case 'field_exists':
      return { path: spec.path, exists: true };
    case 'field_absent':
      return { path: spec.path, exists: false };
    case 'array_length':
      return { compare: spec.compare ?? 'eq', length: spec.expected };
    case 'header':
      return { name: spec.name, match: spec.match ?? 'equals', value: spec.expected };
    case 'response_time':
      return { maxMs: spec.maxMs };
    case 'schema':
      return spec.schema;
    case 'openapi':
      return null;
  }
}

/** Doğrulama her yanıtta geçecekse (hiçbir şeyi sınamıyorsa) Türkçe neden, değilse null. */
export function vacuousReason(spec: ApiAssertionSpec): string | null {
  switch (spec.type) {
    case 'array_length':
      return (spec.compare ?? 'eq') === 'gte' && spec.expected === 0
        ? 'Doğrulama hiçbir şeyi sınamıyor: dizi uzunluğu her zaman en az 0 olur. Beklenen en az uzunluk 1 ya da daha büyük olmalı.'
        : null;
    case 'header':
      return spec.match === 'contains' && spec.expected === ''
        ? 'Doğrulama hiçbir şeyi sınamıyor: her metin boş metni içerir. Beklenen metin boş olamaz.'
        : null;
    case 'schema':
      return schemaConstrains(spec.schema)
        ? null
        : 'Doğrulama hiçbir şeyi sınamıyor: şema boş ya da kısıtlayıcı anahtar içermiyor (ör. type, required, properties); her yanıt bu şemaya uyar.';
    default:
      return null;
  }
}

export interface CheckContext {
  openapi: LoadedOpenApi | null;
}

export function checkAssertions(
  exchange: HttpExchange,
  assertions: readonly ApiAssertionSpec[],
  context: CheckContext,
): ApiAssertionOutcome[] {
  const hidden = exchangePrivate(exchange);
  const maskValue = hidden?.maskValue ?? ((value: string) => value);

  /** Kayda girecek gerçek değer: hassas alanlar ve sır değerleri maskeli, boyutu sınırlı. */
  const shown = (value: Json, segments: readonly PathSegment[] = []): Json => {
    const underSensitiveKey = segments.some(
      (segment) => typeof segment === 'string' && isSensitiveField(segment),
    );
    const masked = underSensitiveKey ? MASK : maskJsonValues(maskJson(value), maskValue);
    const serialized = JSON.stringify(masked);
    return serialized.length > MAX_ACTUAL_CHARS
      ? `${serialized.slice(0, MAX_ACTUAL_CHARS)}… (kısaltıldı)`
      : masked;
  };

  const evaluate = (spec: ApiAssertionSpec, response: Response): Result => {
    const expected = expectedOf(spec);
    const verdict = (passed: boolean, actual: Json, reason: string): Result => ({
      status: passed ? 'passed' : 'failed',
      expected,
      actual,
      reason: passed ? null : reason,
    });
    const error = (reason: string, actual: Json = null): Result => ({
      status: 'error',
      expected,
      actual,
      reason,
    });
    /** JSON gövde gerektiren doğrulamalar için: gövde yoksa neden yok. */
    const noJson = (): Result => {
      const readTruncated = hidden?.readTruncated ?? response.truncated;
      if (readTruncated) {
        return error('Yanıt gövdesi okuma sınırını aştığı için JSON olarak ayrıştırılamadı.');
      }
      return verdict(false, null, 'yanıt gövdesi JSON değil');
    };

    const vacuous = vacuousReason(spec);
    if (vacuous !== null) return error(vacuous);

    switch (spec.type) {
      case 'status':
        return verdict(
          response.status === spec.expected,
          response.status,
          `durum kodu ${response.status}, beklenen ${spec.expected}`,
        );
      case 'status_in':
        return verdict(
          spec.expected.includes(response.status),
          response.status,
          `durum kodu ${response.status}, beklenenler: ${spec.expected.join(', ')}`,
        );
      case 'response_time':
        return verdict(
          exchange.durationMs <= spec.maxMs,
          exchange.durationMs,
          `yanıt ${exchange.durationMs} ms sürdü, sınır ${spec.maxMs} ms`,
        );
      case 'header': {
        const name = spec.name.trim().toLowerCase();
        const sensitive = isSensitiveHeader(name);
        let value: string | undefined;
        if (hidden !== null) {
          value = hidden.rawResponseHeaders[name];
        } else {
          const entry = Object.entries(response.headers).find(
            ([key]) => key.toLowerCase() === name,
          );
          value = entry?.[1];
          // Maskesiz başlıklar bu değişimle birlikte yaşamıyorsa (ör. yeniden yüklenmiş kayıt)
          // maskeli değerle karşılaştırma yapılmaz.
          if (value !== undefined && (sensitive || value.includes(MASK))) {
            return error('Başlık değeri maskeli; karşılaştırma yapılamaz.', MASK);
          }
        }
        if (value === undefined) return verdict(false, null, 'başlık yok');
        const actual = sensitive ? MASK : maskValue(value);
        return (spec.match ?? 'equals') === 'contains'
          ? verdict(value.includes(spec.expected), actual, 'başlık beklenen metni içermiyor')
          : verdict(value === spec.expected, actual, 'başlık değeri beklenenden farklı');
      }
      case 'field_exists':
      case 'field_absent':
      case 'field_equals':
      case 'field_type':
      case 'array_length': {
        const segments = parsePath(spec.path);
        if (response.json === undefined) return noJson();
        const read = readPath(response.json, segments);
        if (spec.type === 'field_exists') {
          return verdict(read.found, read.found ? shown(read.value, segments) : null, 'alan yok');
        }
        if (spec.type === 'field_absent') {
          return verdict(!read.found, read.found ? shown(read.value, segments) : null, 'alan var');
        }
        if (!read.found) return verdict(false, null, 'alan yok');
        if (spec.type === 'field_equals') {
          return verdict(
            deepEqual(read.value, spec.expected),
            shown(read.value, segments),
            'alan değeri beklenenden farklı',
          );
        }
        if (spec.type === 'field_type') {
          const actual = typeOf(read.value);
          // `number` tamsayıyı da kabul eder (JSON Schema ile aynı); `integer` kesirliyi etmez.
          const passed =
            actual === spec.expected || (spec.expected === 'number' && actual === 'integer');
          return verdict(passed, actual, `alanın türü ${actual}, beklenen ${spec.expected}`);
        }
        if (!Array.isArray(read.value)) {
          return verdict(false, null, `alan dizi değil (${typeOf(read.value)})`);
        }
        const length = read.value.length;
        const compare = spec.compare ?? 'eq';
        const passed =
          compare === 'eq'
            ? length === spec.expected
            : compare === 'gte'
              ? length >= spec.expected
              : length <= spec.expected;
        return verdict(passed, length, `dizi uzunluğu ${length}`);
      }
      case 'schema': {
        const scan = scanSchema(spec.schema, (ref) => resolveLocalRef(spec.schema, ref));
        if (scan.unsafe !== null) return error(`Şema reddedildi: ${scan.unsafe}`);
        // Her doğrulama kendi Ajv örneğini kullanır: şemadaki `$id` başka şemayla çakışmaz.
        const ajv = new Ajv2020({ strict: false, allErrors: true });
        addFormats(ajv);
        let validate;
        try {
          validate = ajv.compile(spec.schema);
        } catch (cause) {
          return error(`Şema geçersiz: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
        if (response.json === undefined) return noJson();
        const tooLong = regexSubjectTooLong(scan, response.json);
        if (tooLong !== null) return error(tooLong);
        if (validate(response.json)) return verdict(true, 'şemaya uygun', '');
        return verdict(
          false,
          describeSchemaErrors(validate),
          `yanıt şemaya uymuyor (${validate.errors?.length ?? 0} hata)`,
        );
      }
      case 'openapi': {
        if (context.openapi === null) {
          return error('OpenAPI belgesi yüklenmedi; önce http.openapi ile belge yüklenmeli.');
        }
        if (response.json === undefined && (hidden?.readTruncated ?? response.truncated)) {
          return noJson();
        }
        const result = context.openapi.validate({
          method: exchange.request.method,
          url: exchange.request.url,
          status: response.status,
          contentType:
            hidden?.rawResponseHeaders['content-type'] ?? response.headers['content-type'] ?? null,
          json: response.json,
          hasBody: response.sizeBytes > 0,
        });
        return result;
      }
    }
  };

  return assertions.map((spec): ApiAssertionOutcome => {
    const base = { spec, type: `api.${spec.type}`, description: describeAssertion(spec) };
    if (exchange.response === null) {
      const failure = exchange.failure;
      return {
        ...base,
        status: 'error',
        expected: expectedOf(spec),
        actual: null,
        reason: failure
          ? `Yanıt alınamadı (${failure.kind}): ${failure.message}`
          : 'Yanıt alınamadı.',
      };
    }
    try {
      return { ...base, ...evaluate(spec, exchange.response) };
    } catch (cause) {
      return {
        ...base,
        status: 'error',
        expected: expectedOf(spec),
        actual: null,
        reason: cause instanceof Error ? cause.message : String(cause),
      };
    }
  });
}
