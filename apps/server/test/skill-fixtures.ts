import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { onCleanup } from './helpers.ts';

/** Small, valid skills written for the tests; nothing here depends on `library/`. */

export function skillMd(
  name: string,
  options: { version?: string; title?: string; body?: string; extra?: string } = {},
): string {
  return `---
name: ${name}
description: ${options.title ?? name} için deneme skill'i. Testlerde kullanılır.
metadata:
  studio-title: ${options.title ?? name}
  studio-version: ${options.version ?? '1.0.0'}
${options.extra ?? ''}---

# ${options.title ?? name}

## Amaç
${options.body ?? 'Deneme amaçlı.'}

## İş akışı
1. **İlk adım** (zorunlu) — Hazırlık yap.
2. **İkinci adım** — Sonucu yaz.
`;
}

/** A skill that exercises everything the editor must leave alone. */
export const RICH_SKILL = `---
# baş yorum: dokunulmamalı
name: form-validation
description: >-
  Form alanlarının doğrulama kurallarını sınar.
  Zorunlu alan ve biçim denetimleri için kullanılır.
custom-key: [1, 2]   # bilinmeyen anahtar
allowed-tools:
  - skill.read
  - skill.list
metadata:
  studio-title: Form Validation   # başlık yorumu
  studio-version: 1.0.0
  studio-tags: "form, doğrulama, negatif"
  vendor-note: 'elle yazıldı'
license: MIT
---

# Form Validation

Giriş paragrafı;   tuhaf   boşluklar korunur.

## Amaç
Formların doğrulama davranışını sınamak.

## İş akışı
Önce şu listeyi izle:

1. **Alan envanteri** (zorunlu) — Formdaki her alanı listele.
   - alt ayrıntı bir
   - alt ayrıntı iki
2. **Negatif senaryolar** — Hatalı girdileri dene.

3. Son adım: raporu yaz.

Liste sonrası not.

## Özel   Bölüm ##
serbest metin	sekmeli
\`\`\`
## kod içindeki sahte başlık
1. kod içindeki sahte adım
\`\`\`

## Referanslar
- [Sınır değerleri](references/boundaries.md)
`;

export function writeTree(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** Every entry under `root` with its content (or link marker), for before/after comparison. */
export function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, prefix: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      const rel = prefix === '' ? entry : `${prefix}/${entry}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out[rel] = '<link>';
      else if (stat.isDirectory()) {
        out[`${rel}/`] = '<dir>';
        visit(full, rel);
      } else out[rel] = readFileSync(full).toString('base64');
    }
  };
  visit(root, '');
  return out;
}

function chmodTree(root: string, dirMode: number, fileMode: number): void {
  const stat = lstatSync(root);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(root, 0o700);
    for (const entry of readdirSync(root)) chmodTree(path.join(root, entry), dirMode, fileMode);
    chmodSync(root, dirMode);
  } else chmodSync(root, fileMode);
}

/** Makes a tree read-only for the rest of the test (any write under it fails with EACCES). */
export function makeReadOnly(root: string): void {
  chmodTree(root, 0o500, 0o400);
  onCleanup(() => chmodTree(root, 0o700, 0o600));
}
