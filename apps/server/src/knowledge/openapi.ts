/**
 * OpenAPI 3.x / Swagger 2.0 → readable Markdown (7.3 §5, K-203): endpoints, parameters, request
 * bodies, responses and error codes, and the schemas they use. Deterministic (no model), so an
 * unchanged file renders to the same text.
 *
 * - `servers` / `host` are left out: an internal host name does not go where a model reads it
 *   (K-127).
 * - Local `$ref`s (`#/components/...`, `#/definitions/...`) are resolved one level for
 *   parameters and responses and shown by name for schemas. Remote `$ref`s are shown as written.
 * - YAML with aliases off (a "billion laughs" file is refused), at most `ENDPOINTS_MAX` operations
 *   and `SCHEMAS_MAX` schemas.
 */
import { parse as parseYaml } from 'yaml';

export const OPENAPI_RENDER_VERSION = '1';
const ENDPOINTS_MAX = 300;
const SCHEMAS_MAX = 200;
const PROPS_MAX = 60;
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 300): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    ? String(v).replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
/** A table cell: no pipe, no line break. */
const cell = (v: string): string => (v === '' ? '—' : v.replace(/\|/g, '\\|'));

export interface RenderedApi {
  title: string;
  version: string | null;
  markdown: string;
  endpoints: number;
}

/** Name pattern of a file taken as an API description. */
export const OPENAPI_FILE = /(?:^|\/)(?:openapi|swagger)(?:[._-][^/]*)?\.(?:ya?ml|json)$/i;

export function parseApiDocument(text: string): Obj | null {
  try {
    const data: unknown = parseYaml(text, { maxAliasCount: 0, prettyErrors: false });
    if (!isObj(data)) return null;
    if (typeof data.openapi !== 'string' && typeof data.swagger !== 'string') return null;
    return isObj(data.paths) ? data : null;
  } catch {
    return null;
  }
}

function refName(ref: string): string {
  return ref.startsWith('#/') ? ref.slice(ref.lastIndexOf('/') + 1) : ref;
}

function resolve(doc: Obj, value: unknown): Obj | null {
  if (!isObj(value)) return null;
  const ref = value.$ref;
  if (typeof ref !== 'string') return value;
  if (!ref.startsWith('#/')) return null;
  let node: unknown = doc;
  for (const part of ref.slice(2).split('/'))
    node = isObj(node) ? node[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
  return isObj(node) ? node : null;
}

/** A short type text: `Favorite`, `array<Favorite>`, `integer (1–50, varsayılan 20)`. */
export function typeText(schema: unknown, depth = 0): string {
  if (!isObj(schema) || depth > 4) return '';
  if (typeof schema.$ref === 'string') return refName(schema.$ref);
  for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
    const list = schema[key];
    if (Array.isArray(list)) return `${key}(${list.map((s) => typeText(s, depth + 1)).join(', ')})`;
  }
  let base = str(schema.type) || (isObj(schema.properties) ? 'object' : '');
  if (base === 'array') base = `array<${typeText(schema.items, depth + 1) || 'any'}>`;
  if (schema.format) base += ` (${str(schema.format)})`;
  const limits: string[] = [];
  if (schema.minimum !== undefined || schema.maximum !== undefined)
    limits.push(`${str(schema.minimum) || '…'}–${str(schema.maximum) || '…'}`);
  if (schema.minLength !== undefined) limits.push(`en az ${str(schema.minLength)} karakter`);
  if (schema.maxLength !== undefined) limits.push(`en çok ${str(schema.maxLength)} karakter`);
  if (schema.minItems !== undefined) limits.push(`en az ${str(schema.minItems)} öğe`);
  if (schema.maxItems !== undefined) limits.push(`en çok ${str(schema.maxItems)} öğe`);
  if (schema.pattern !== undefined) limits.push(`desen \`${str(schema.pattern, 120)}\``);
  if (Array.isArray(schema.enum))
    limits.push(`değerler: ${schema.enum.map((v) => str(v, 60)).join(', ')}`);
  if (schema.default !== undefined) limits.push(`varsayılan ${str(schema.default, 60)}`);
  if (schema.nullable === true) limits.push('null olabilir');
  return limits.length > 0 ? `${base} (${limits.join('; ')})` : base;
}

interface Param {
  name: string;
  in: string;
  required: boolean;
  type: string;
  description: string;
}

function params(doc: Obj, list: unknown): Param[] {
  if (!Array.isArray(list)) return [];
  const out: Param[] = [];
  for (const raw of list) {
    const p = resolve(doc, raw);
    if (!p) continue;
    if (p.in === 'body') continue; // Swagger 2 body: shown as the request body
    out.push({
      name: str(p.name, 80),
      in: str(p.in, 20),
      required: p.required === true || p.in === 'path',
      type: typeText(p.schema ?? p),
      description: str(p.description),
    });
  }
  return out;
}

function bodyText(doc: Obj, op: Obj, pathParams: unknown): string | null {
  const body = resolve(doc, op.requestBody);
  if (body && isObj(body.content)) {
    const parts = Object.entries(body.content).map(
      ([type, media]) => `\`${type}\`: ${typeText(isObj(media) ? media.schema : null) || 'any'}`,
    );
    return `${body.required === true ? 'zorunlu' : 'isteğe bağlı'}; ${parts.join(', ')}`;
  }
  // Swagger 2.
  const all = [
    ...(Array.isArray(pathParams) ? pathParams : []),
    ...(Array.isArray(op.parameters) ? op.parameters : []),
  ];
  for (const raw of all) {
    const p = resolve(doc, raw);
    if (p?.in === 'body')
      return `${p.required === true ? 'zorunlu' : 'isteğe bağlı'}; ${typeText(p.schema) || 'any'}`;
  }
  return null;
}

function responses(doc: Obj, op: Obj): { code: string; description: string; schema: string }[] {
  if (!isObj(op.responses)) return [];
  return Object.entries(op.responses)
    .map(([code, raw]) => {
      const r = resolve(doc, raw);
      let schema = '';
      if (r && isObj(r.content))
        schema = Object.values(r.content)
          .map((media) => typeText(isObj(media) ? media.schema : null))
          .filter((t) => t !== '')
          .join(', ');
      else if (r?.schema) schema = typeText(r.schema);
      const named = isObj(raw) && typeof raw.$ref === 'string' ? ` (${refName(raw.$ref)})` : '';
      return { code: str(code, 10), description: `${str(r?.description)}${named}`, schema };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
}

function schemaSection(name: string, schema: Obj): string[] {
  const lines = [`### ${name}`, ''];
  if (schema.description) lines.push(str(schema.description, 500), '');
  const props = isObj(schema.properties) ? Object.entries(schema.properties) : [];
  if (props.length === 0) {
    lines.push(`Tür: ${typeText(schema) || 'tanımsız'}`, '');
    return lines;
  }
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.map((r) => str(r)) : [],
  );
  lines.push('| Alan | Tür ve kısıtlar | Zorunlu | Açıklama |', '| --- | --- | --- | --- |');
  for (const [prop, value] of props.slice(0, PROPS_MAX))
    lines.push(
      `| \`${cell(str(prop, 80))}\` | ${cell(typeText(value))} | ${required.has(prop) ? 'evet' : 'hayır'} | ${cell(isObj(value) ? str(value.description) : '')} |`,
    );
  if (props.length > PROPS_MAX) lines.push('', `… ve ${props.length - PROPS_MAX} alan daha`);
  lines.push('');
  return lines;
}

/** Renders the document, or null when it is not an OpenAPI/Swagger description. */
export function renderOpenApi(text: string, sourcePath: string): RenderedApi | null {
  const doc = parseApiDocument(text);
  if (!doc) return null;
  const info = isObj(doc.info) ? doc.info : {};
  const title = str(info.title, 200) || sourcePath;
  const version = str(info.version, 40) || null;
  const spec =
    typeof doc.openapi === 'string' ? `OpenAPI ${str(doc.openapi)}` : `Swagger ${str(doc.swagger)}`;
  const lines: string[] = [`# ${title} — API özeti`, ''];
  lines.push(`Kaynak: \`${sourcePath}\` (${spec}${version ? `, sürüm ${version}` : ''}).`, '');
  if (info.description) lines.push(str(info.description, 2000), '');

  const errors = new Map<string, Set<string>>();
  let endpoints = 0;
  const pathLines: string[] = ['## Uç noktaları', ''];
  for (const [route, rawItem] of Object.entries(doc.paths as Obj)) {
    const item = resolve(doc, rawItem);
    if (!item) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      endpoints += 1;
      if (endpoints > ENDPOINTS_MAX) break;
      const head = `### ${method.toUpperCase()} ${route}`;
      pathLines.push(head, '');
      const summary = [str(op.summary), str(op.description, 1000)].filter((s) => s !== '');
      if (summary.length > 0) pathLines.push(summary.join(' — '), '');
      if (op.operationId) pathLines.push(`İşlem: \`${str(op.operationId, 100)}\``, '');
      if (op.deprecated === true) pathLines.push('**Kullanımdan kalkıyor.**', '');
      const ps = [...params(doc, item.parameters), ...params(doc, op.parameters)];
      if (ps.length > 0) {
        pathLines.push(
          'Parametreler:',
          '',
          '| Ad | Yer | Zorunlu | Tür ve kısıtlar | Açıklama |',
          '| --- | --- | --- | --- | --- |',
        );
        for (const p of ps)
          pathLines.push(
            `| \`${cell(p.name)}\` | ${cell(p.in)} | ${p.required ? 'evet' : 'hayır'} | ${cell(p.type)} | ${cell(p.description)} |`,
          );
        pathLines.push('');
      }
      const body = bodyText(doc, op, item.parameters);
      if (body) pathLines.push(`İstek gövdesi: ${body}`, '');
      const rs = responses(doc, op);
      if (rs.length > 0) {
        pathLines.push('Yanıtlar:', '', '| Kod | Açıklama | Gövde |', '| --- | --- | --- |');
        for (const r of rs) {
          pathLines.push(`| ${cell(r.code)} | ${cell(r.description)} | ${cell(r.schema)} |`);
          if (/^[45]/.test(r.code)) {
            const set = errors.get(r.code) ?? new Set<string>();
            set.add(`${method.toUpperCase()} ${route}${r.description ? `: ${r.description}` : ''}`);
            errors.set(r.code, set);
          }
        }
        pathLines.push('');
      }
    }
  }
  if (endpoints > ENDPOINTS_MAX) pathLines.push(`… ve ${endpoints - ENDPOINTS_MAX} işlem daha`, '');
  lines.push(...pathLines);

  if (errors.size > 0) {
    lines.push('## Hata yanıtları', '');
    for (const [code, uses] of [...errors.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`- **${code}**`);
      for (const use of uses) lines.push(`  - ${use}`);
    }
    lines.push('');
  }

  const schemas =
    isObj(doc.components) && isObj(doc.components.schemas)
      ? doc.components.schemas
      : isObj(doc.definitions)
        ? doc.definitions
        : null;
  if (schemas) {
    const entries = Object.entries(schemas).filter(([, v]) => isObj(v));
    if (entries.length > 0) {
      lines.push('## Şemalar', '');
      for (const [name, schema] of entries.slice(0, SCHEMAS_MAX))
        lines.push(...schemaSection(str(name, 100), schema as Obj));
      if (entries.length > SCHEMAS_MAX)
        lines.push(`… ve ${entries.length - SCHEMAS_MAX} şema daha`, '');
    }
  }
  return {
    title: `${title} — API özeti`,
    version,
    markdown: lines.join('\n').trim(),
    endpoints: Math.min(endpoints, ENDPOINTS_MAX),
  };
}
