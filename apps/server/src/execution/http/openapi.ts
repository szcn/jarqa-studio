/**
 * OpenAPI 3.0 / 3.1 belgesi: işlem listesi ve yanıtın belgedeki şemaya göre doğrulanması.
 *
 * Belge bir kez Ajv'ye kaydedilir; içindeki yerel `$ref`'ler belgenin mutlak kimliğine
 * çevrilir, böylece belgenin herhangi bir yerindeki şema tek başına derlenebilir ve
 * özyinelemeli başvurular Ajv tarafından çözülür. Uzak `$ref` desteklenmez.
 */
import type { ApiOperation, HttpMethod, Json } from '@studio/contracts';
import type { ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse as parseYaml } from 'yaml';

import { regexSubjectTooLong, scanSchema, schemaConstrains } from './schema-guard.ts';

export const MAX_OPENAPI_BYTES = 5 * 1024 * 1024;
const DOCUMENT_ID = 'https://openapi.studio.invalid/document.json';
const METHODS: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const MAX_SCHEMA_ERRORS = 10;

type Node = { [key: string]: unknown };
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface Route {
  method: HttpMethod;
  template: string;
  segments: string[];
  literalCount: number;
  responses: Node;
}

export interface OpenApiVerdict {
  status: 'passed' | 'failed' | 'error';
  expected: Json;
  actual: Json;
  reason: string | null;
}

export interface LoadedOpenApi {
  title: string;
  version: string;
  operations: ApiOperation[];
  validate(input: {
    method: string;
    url: string;
    status: number;
    contentType: string | null;
    json: Json | undefined;
    hasBody: boolean;
  }): OpenApiVerdict;
}

/** Ajv hata listesini okunur, kısa satırlara çevirir (değer içermez). */
export function describeSchemaErrors(validate: ValidateFunction): string[] {
  return (validate.errors ?? []).slice(0, MAX_SCHEMA_ERRORS).map((error) => {
    const extra =
      typeof error.params.additionalProperty === 'string'
        ? ` (${error.params.additionalProperty})`
        : '';
    return `${error.instancePath || '/'}: ${error.message ?? error.keyword}${extra}`;
  });
}

function parseDocument(text: string): Node {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = parseYaml(text);
    } catch (error) {
      throw new Error(
        `OpenAPI belgesi JSON ya da YAML olarak ayrıştırılamadı: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : ''}`,
        { cause: error },
      );
    }
  }
  if (!isNode(parsed)) throw new Error('OpenAPI belgesi bir nesne değil.');
  return parsed;
}

function pointerOf(ref: string): string[] | null {
  const local = ref.startsWith(DOCUMENT_ID) ? ref.slice(DOCUMENT_ID.length) : ref;
  if (!local.startsWith('#')) return null;
  let fragment = local.slice(1);
  try {
    fragment = decodeURIComponent(fragment);
  } catch {
    // Olduğu gibi kullan.
  }
  if (fragment === '') return [];
  if (!fragment.startsWith('/')) return null;
  return fragment
    .slice(1)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** Belge içi `$ref` hedefi; uzak ya da çözülemeyen başvuruda `undefined`. Hiçbir şey indirmez. */
export function resolveLocalRef(document: unknown, ref: string): unknown {
  const pointer = pointerOf(ref);
  if (pointer === null) return undefined;
  let target: unknown = document;
  for (const part of pointer) {
    target = isNode(target)
      ? Object.hasOwn(target, part)
        ? target[part]
        : undefined
      : Array.isArray(target)
        ? (target as unknown[])[Number(part)]
        : undefined;
  }
  return target;
}

/** Yerel `$ref` zincirini izler (en çok 10 halka). */
function deref(document: Node, value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < 10; depth += 1) {
    if (!isNode(current) || typeof current.$ref !== 'string') return current;
    const pointer = pointerOf(current.$ref);
    if (pointer === null) {
      throw new Error(`Yalnız belge içi $ref desteklenir: ${current.$ref.slice(0, 200)}`);
    }
    let target: unknown = document;
    for (const part of pointer) {
      target = isNode(target)
        ? target[part]
        : Array.isArray(target)
          ? (target as unknown[])[Number(part)]
          : undefined;
    }
    if (target === undefined) throw new Error(`$ref çözülemedi: ${current.$ref.slice(0, 200)}`);
    current = target;
  }
  throw new Error('$ref zinciri çok uzun ya da döngülü.');
}

/**
 * Belgeyi yerinde derlemeye hazırlar: yerel `$ref` → mutlak; OpenAPI 3.0'ın mantıksal
 * `exclusiveMinimum/Maximum` alanları 2020-12'nin sayısal biçimine çevrilir.
 * (`nullable` Ajv tarafından doğrudan desteklenir.)
 */
function normalize(value: unknown, legacy: boolean): void {
  if (Array.isArray(value)) {
    for (const inner of value) normalize(inner, legacy);
    return;
  }
  if (!isNode(value)) return;
  if (typeof value.$ref === 'string' && value.$ref.startsWith('#')) {
    let fragment = value.$ref;
    try {
      fragment = encodeURI(decodeURI(fragment));
    } catch {
      // Olduğu gibi kullan.
    }
    value.$ref = `${DOCUMENT_ID}${fragment}`;
  }
  if (legacy) {
    for (const [limit, exclusive] of [
      ['minimum', 'exclusiveMinimum'],
      ['maximum', 'exclusiveMaximum'],
    ] as const) {
      if (typeof value[exclusive] === 'boolean') {
        if (value[exclusive] === true && typeof value[limit] === 'number') {
          value[exclusive] = value[limit];
          delete value[limit];
        } else {
          delete value[exclusive];
        }
      }
    }
  }
  for (const inner of Object.values(value)) normalize(inner, legacy);
}

function basePaths(document: Node): string[] {
  const out = new Set<string>(['']);
  const servers = Array.isArray(document.servers) ? document.servers : [];
  for (const server of servers) {
    if (!isNode(server) || typeof server.url !== 'string') continue;
    const variables = isNode(server.variables) ? server.variables : {};
    const filled = server.url.replace(/\{([^}]+)\}/g, (_match, name: string) => {
      const variable = variables[name];
      return isNode(variable) && typeof variable.default === 'string' ? variable.default : '';
    });
    try {
      out.add(new URL(filled, 'http://placeholder.invalid').pathname.replace(/\/+$/, ''));
    } catch {
      // Geçersiz sunucu adresi yok sayılır.
    }
  }
  return [...out];
}

const splitPath = (path: string): string[] =>
  path
    .replace(/\/+$/, '')
    .split('/')
    .filter((part, index) => index > 0 || part !== '');

function requiresAuth(operation: Node, document: Node): boolean {
  const security = Array.isArray(operation.security) ? operation.security : document.security;
  if (!Array.isArray(security) || security.length === 0) return false;
  // Boş gereksinim (`{}`) kimlik doğrulamanın isteğe bağlı olduğunu söyler.
  return !security.some((item) => isNode(item) && Object.keys(item).length === 0);
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;

export function parseOpenApi(source: string): LoadedOpenApi {
  if (Buffer.byteLength(source, 'utf8') > MAX_OPENAPI_BYTES) {
    throw new Error('OpenAPI belgesi 5 MB sınırını aşıyor.');
  }
  const document = parseDocument(source);
  if (typeof document.swagger === 'string' || typeof document.swagger === 'number') {
    throw new Error(
      `Swagger ${String(document.swagger)} belgesi desteklenmiyor; OpenAPI 3.0 ya da 3.1 gerekir.`,
    );
  }
  const declared = typeof document.openapi === 'string' ? document.openapi : '';
  if (!/^3\.[01](\.|$)/.test(declared)) {
    throw new Error(
      `Desteklenmeyen belge: "openapi" alanı 3.0.x ya da 3.1.x olmalı (bulunan: ${declared || 'yok'}).`,
    );
  }
  normalize(document, declared.startsWith('3.0'));

  const ajv = new Ajv2020({ strict: false, allErrors: true, validateSchema: false });
  addFormats(ajv);
  ajv.addSchema(document, DOCUMENT_ID, undefined, false);

  const routes: Route[] = [];
  const operations: ApiOperation[] = [];
  const paths = isNode(document.paths) ? document.paths : {};
  for (const [template, rawItem] of Object.entries(paths)) {
    if (!template.startsWith('/')) continue;
    const item = deref(document, rawItem);
    if (!isNode(item)) continue;
    const segments = splitPath(template);
    for (const method of METHODS) {
      const operation = item[method.toLowerCase()];
      if (!isNode(operation)) continue;
      const responses = isNode(operation.responses) ? operation.responses : {};
      routes.push({
        method,
        template,
        segments,
        literalCount: segments.filter((segment) => !/^\{.+\}$/.test(segment)).length,
        responses,
      });
      operations.push({
        method,
        path: template.slice(0, 500),
        operationId: text(operation.operationId, 200),
        summary: text(operation.summary, 500) ?? text(operation.description, 500),
        requiresAuth: requiresAuth(operation, document),
        responses: Object.keys(responses).map((code) => code.slice(0, 10)),
      });
    }
  }

  const bases = basePaths(document);
  const findRoute = (method: string, pathname: string): Route | null => {
    let best: Route | null = null;
    for (const base of bases) {
      if (base !== '' && pathname !== base && !pathname.startsWith(`${base}/`)) continue;
      const actual = splitPath(pathname.slice(base.length) || '/');
      for (const route of routes) {
        if (route.method !== method || route.segments.length !== actual.length) continue;
        const matches = route.segments.every((segment, index) => {
          const part = actual[index] ?? '';
          if (/^\{.+\}$/.test(segment)) return part.length > 0;
          try {
            return segment === part || segment === decodeURIComponent(part);
          } catch {
            return false;
          }
        });
        // Sabit parçası çok olan şablon önceliklidir (`/users/me`, `/users/{id}`'den önce).
        if (matches && (best === null || route.literalCount > best.literalCount)) best = route;
      }
    }
    return best;
  };

  const info = isNode(document.info) ? document.info : {};
  return {
    title: text(info.title, 300) ?? 'Adsız API',
    version: text(info.version, 100) ?? '',
    operations,
    validate(input): OpenApiVerdict {
      const method = input.method.toUpperCase();
      let pathname: string;
      try {
        pathname = new URL(input.url).pathname;
      } catch {
        return { status: 'error', expected: null, actual: null, reason: 'İstek adresi okunamadı.' };
      }
      const route = findRoute(method, pathname);
      if (route === null) {
        return {
          status: 'error',
          expected: null,
          actual: { method, path: pathname },
          reason: `OpenAPI belgesinde bu istek için işlem yok: ${method} ${pathname}`,
        };
      }
      const operationName = `${route.method} ${route.template}`;
      const code = String(input.status);
      const keys = Object.keys(route.responses);
      const key =
        keys.find((candidate) => candidate === code) ??
        keys.find((candidate) => candidate.toUpperCase() === `${code[0]}XX`) ??
        keys.find((candidate) => candidate === 'default');
      if (key === undefined) {
        return {
          status: 'failed',
          expected: { operation: operationName, statuses: keys },
          actual: { status: input.status },
          reason: `durum kodu sözleşmede yok (${code}; belgelenenler: ${keys.join(', ') || 'yok'})`,
        };
      }

      let schema: unknown;
      let mediaType: string | null;
      try {
        const response = deref(document, route.responses[key]);
        const content = isNode(response) && isNode(response.content) ? response.content : {};
        const types = Object.keys(content);
        const actualType = (input.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        mediaType =
          types.find((type) => type.toLowerCase() === actualType) ??
          types.find((type) => type.toLowerCase() === 'application/json') ??
          types.find((type) => /[/+]json/i.test(type)) ??
          types.find((type) => type === '*/*' || type.toLowerCase() === 'application/*') ??
          null;
        const media = mediaType === null ? undefined : deref(document, content[mediaType]);
        schema = isNode(media) ? media.schema : undefined;
        if (types.length > 0 && mediaType === null && input.hasBody) {
          return {
            status: 'failed',
            expected: { operation: operationName, status: key, mediaTypes: types },
            actual: { status: input.status, contentType: input.contentType },
            reason: `yanıtın içerik türü sözleşmede yok (${input.contentType ?? 'belirtilmemiş'})`,
          };
        }
      } catch (error) {
        return {
          status: 'error',
          expected: { operation: operationName, status: key },
          actual: null,
          reason: error instanceof Error ? error.message : 'OpenAPI yanıt tanımı okunamadı.',
        };
      }

      const expected: Json = { operation: operationName, status: key, mediaType };
      if (schema === undefined || schema === null || !schemaConstrains(schema)) {
        // Durum kodu belgeli ama gövde şeması yok (ya da boş): bu doğrulama her gövdede
        // geçerdi. "Geçti" demek kanıt olmaz; durum kodu `status` ile ayrıca doğrulanır.
        return {
          status: 'error',
          expected,
          actual: { status: input.status },
          reason: `Doğrulama hiçbir şeyi sınamıyor: sözleşmede ${operationName} işleminin ${key} yanıtı için gövde şeması yok ya da boş. Durum kodu "status" doğrulamasıyla sınanmalı.`,
        };
      }
      let scan = scanSchema(schema, (ref) => resolveLocalRef(document, ref));
      // İzlenemeyen başvuru (`$id` / `$anchor` üzerinden) varsa belgenin tamamı taranır.
      if (scan.unresolvedRef) scan = scanSchema(document, (ref) => resolveLocalRef(document, ref));
      if (scan.unsafe !== null) {
        return {
          status: 'error',
          expected,
          actual: null,
          reason: `OpenAPI şeması reddedildi: ${scan.unsafe}`,
        };
      }
      if (input.json === undefined) {
        return {
          status: 'failed',
          expected,
          actual: { status: input.status, contentType: input.contentType },
          reason: 'sözleşme JSON gövde tanımlıyor ama yanıt gövdesi JSON değil',
        };
      }
      let validator: ValidateFunction;
      try {
        validator = ajv.compile(schema as object);
      } catch (error) {
        return {
          status: 'error',
          expected,
          actual: null,
          reason: `OpenAPI şeması derlenemedi: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const tooLong = regexSubjectTooLong(scan, input.json);
      if (tooLong !== null) return { status: 'error', expected, actual: null, reason: tooLong };
      if (validator(input.json)) {
        return { status: 'passed', expected, actual: { status: input.status }, reason: null };
      }
      const errors = describeSchemaErrors(validator);
      return {
        status: 'failed',
        expected,
        actual: errors,
        reason: `yanıt sözleşmedeki şemaya uymuyor (${validator.errors?.length ?? errors.length} hata)`,
      };
    },
  };
}
