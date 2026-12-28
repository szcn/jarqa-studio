#!/usr/bin/env node
// Davet kodu üretir / yeniler (K-360). Kodun kendisi yalnız SAHİBİNİN dosyasına (0600) yazılır;
// MCP sunucusunun okuduğu dosyaya (STUDIO_MCP_INVITE_FILE) yalnız SHA-256 özeti girer. Kod ekrana
// yazılmaz. Yeniden çalıştırınca eski kod geçersiz olur; verilmiş anahtarlar çalışmaya devam eder.
//   node apps/mcp/scripts/davet-kodu.mjs <özet-dosyası> <sahibinin-kod-dosyası>
/* global process, console */
/* eslint-disable no-console */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';

const [digestFile, codeFile] = process.argv.slice(2);
if (!digestFile || !codeFile || digestFile === codeFile) {
  console.error('Kullanım: davet-kodu.mjs <özet-dosyası> <sahibinin-kod-dosyası>');
  process.exit(2);
}
// Okunaklı, 100 bit: karıştırılan harfler (0/O, 1/I/L) yok.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const bytes = randomBytes(20);
const code = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length])
  .join('')
  .replace(/(.{5})(?=.)/g, '$1-');
writeFileSync(codeFile, code + '\n', { mode: 0o600 });
chmodSync(codeFile, 0o600);
writeFileSync(digestFile, createHash('sha256').update(code).digest('hex') + '\n', { mode: 0o600 });
chmodSync(digestFile, 0o600);
console.log(`Davet kodu yenilendi. Kod: ${codeFile} (0600; yalnız sahibine). Özet: ${digestFile}`);
