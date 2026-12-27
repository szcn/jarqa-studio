/**
 * Kayıtlı test şablonları: test metni istemcideki modelin elinden geçmez.
 *
 * İstemci (ör. Claude Desktop) yalnız şablonun adını, ortamı ve boşlukların değerlerini verir;
 * metnin kendisi bu makinedeki dosyadan okunur ve Studio'ya olduğu gibi gider. Böylece istemcinin
 * metni özetlemesi, yumuşatması ya da cümle eklemesi söz konusu olmaz.
 *
 * Dosya biçimi: `<ad>.md`. İlk satır `# Başlık` ise başlık odur (metne girmez). Boşluklar
 * `{{ad}}` biçimindedir (harf, rakam, alt çizgi). `{{secret:...}}` gibi iki nokta içerenler boşluk
 * sayılmaz; Studio'ya aynen gider.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const TEMPLATE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** Bir boşluğa konan değerin en uzun hâli. */
export const PARAM_MAX = 2000;

export interface Template {
  name: string;
  title: string;
  /** Doldurulması gereken boşluklar, metindeki sırayla, yinelemesiz. */
  params: string[];
  body: string;
}

export class TemplateError extends Error {}

function parse(name: string, raw: string): Template {
  const text = raw.replace(/\r\n/g, '\n');
  const first = /^# +(.+)\n/.exec(text);
  const body = (first ? text.slice(first[0].length) : text).trim();
  const params: string[] = [];
  for (const m of body.matchAll(PLACEHOLDER)) if (!params.includes(m[1]!)) params.push(m[1]!);
  return { name, title: first ? first[1]!.trim() : name, params, body };
}

/** Dizindeki şablonlar, ada göre sıralı. Dizin yoksa ya da okunamıyorsa boş liste. */
export function listTemplates(dir: string | undefined): Template[] {
  if (!dir) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Template[] = [];
  for (const file of names.sort()) {
    if (!file.endsWith('.md')) continue;
    const name = file.slice(0, -3);
    if (!TEMPLATE_NAME.test(name)) continue;
    try {
      out.push(parse(name, readFileSync(path.join(dir, file), 'utf8')));
    } catch {
      /* okunamayan dosya listede yer almaz */
    }
  }
  return out.filter((t) => t.body.length > 0);
}

export function findTemplate(dir: string | undefined, name: string): Template {
  if (!TEMPLATE_NAME.test(name)) throw new TemplateError(`Geçersiz şablon adı: ${name}`);
  const found = listTemplates(dir).find((t) => t.name === name);
  if (!found) throw new TemplateError(`Şablon yok: ${name}`);
  return found;
}

/** Boşlukları doldurur. Eksik ya da fazladan değer hatadır; metnin geri kalanına dokunulmaz. */
export function renderTemplate(template: Template, values: Record<string, string>): string {
  const given = Object.keys(values);
  const missing = template.params.filter((p) => !given.includes(p));
  const extra = given.filter((p) => !template.params.includes(p));
  if (missing.length > 0) throw new TemplateError(`Eksik değer: ${missing.join(', ')}`);
  if (extra.length > 0) throw new TemplateError(`Şablonda olmayan değer: ${extra.join(', ')}`);
  for (const [key, value] of Object.entries(values)) {
    if (value.length === 0 || value.length > PARAM_MAX)
      throw new TemplateError(`"${key}" değeri 1–${PARAM_MAX} karakter olmalı`);
    // Değer yeni bir boşluk ya da gizli girdi başvurusu taşıyamaz.
    if (value.includes('{{') || value.includes('}}'))
      throw new TemplateError(`"${key}" değeri {{ ya da }} içeremez`);
  }
  return template.body.replace(PLACEHOLDER, (_all, key: string) => values[key]!);
}
