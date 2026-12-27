/**
 * `{{var:ad}}` (oturum değişkeni) ve `{{secret:AD}}` (kasa) başvurularının çözülmesi.
 *
 * Tek geçişte çözülür: yerine konan değer yeniden taranmaz. Böylece bir yanıttan çıkarılmış
 * değişkenin içine yazılmış `{{secret:…}}` metni sır sızdırmak için kullanılamaz.
 *
 * Motor sır bilmez; çözülen değerleri yalnız bu çağrının maskesini kurmak için izler.
 */
import type { Json } from '@studio/contracts';

const REFERENCE = /\{\{\s*(var|secret):([^{}\s]+)\s*\}\}/g;

export interface TemplateResolver {
  text(value: string): string;
  record(value: Record<string, string> | undefined): Record<string, string>;
  /** Yalnız metin yaprakları çözülür; anahtarlara dokunulmaz. */
  json(value: Json): Json;
  /** Bu çağrıda çözülen sırlar: ad → değer. */
  secrets: Map<string, string>;
}

export function createTemplateResolver(
  variables: ReadonlyMap<string, string>,
  resolveSecret: (text: string) => string,
): TemplateResolver {
  const secrets = new Map<string, string>();

  const text = (value: string): string =>
    value.replace(REFERENCE, (_match, kind: string, name: string) => {
      if (kind === 'var') {
        const found = variables.get(name);
        if (found === undefined) {
          const known = [...variables.keys()].join(', ') || 'yok';
          throw new Error(
            `Bilinmeyen değişken: {{var:${name}}}. Önce bir isteğin "extract" alanıyla tanımlanmalı. Tanımlı değişkenler: ${known}.`,
          );
        }
        return found;
      }
      const reference = `{{secret:${name}}}`;
      const cached = secrets.get(name);
      if (cached !== undefined) return cached;
      const resolved = resolveSecret(reference);
      if (resolved === reference) {
        throw new Error(`Sır çözülemedi: ${reference}.`);
      }
      secrets.set(name, resolved);
      return resolved;
    });

  const record = (value: Record<string, string> | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, inner] of Object.entries(value ?? {})) out[key] = text(inner);
    return out;
  };

  const json = (value: Json): Json => {
    if (typeof value === 'string') return text(value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(json);
    const out: { [key: string]: Json } = {};
    for (const [key, inner] of Object.entries(value)) out[key] = json(inner);
    return out;
  };

  return { text, record, json, secrets };
}
