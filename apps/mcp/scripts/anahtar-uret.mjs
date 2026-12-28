#!/usr/bin/env node
// Kişisel MCP anahtarı üretir (K-358). Anahtar yalnız BİR KEZ ekrana yazılır; dosyaya özeti girer.
//   node apps/mcp/scripts/anahtar-uret.mjs <dosya> <kullanıcı>            → ekler (aynı kişinin eskisi kalır)
//   node apps/mcp/scripts/anahtar-uret.mjs <dosya> <kullanıcı> --yenile   → kişinin eski anahtarlarını siler, yenisini ekler
//   node apps/mcp/scripts/anahtar-uret.mjs <dosya> <kullanıcı> --kaldir   → kişinin anahtarlarını siler
// Rol (K-360): elle üretilen anahtar `admin` (tam yetki). Kişi davet koduyla kayıt olmuşsa (`user`)
// yenilenen anahtar da `user` kalır; rolü değiştirmek için sona `--rol admin` ya da `--rol user`.
/* global process, console */
/* eslint-disable no-console */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const rolAt = argv.indexOf('--rol');
const rol = rolAt >= 0 ? argv.splice(rolAt, 2)[1] : undefined;
const [file, rawUser, flag] = argv;
const user = (rawUser ?? '').trim().toLowerCase();
if (!file || !/^\S{1,254}$/.test(user) || (rolAt >= 0 && rol !== 'admin' && rol !== 'user')) {
  console.error(
    'Kullanım: anahtar-uret.mjs <dosya> <kullanıcı> [--yenile | --kaldir] [--rol admin|user]',
  );
  process.exit(2);
}
let keys = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
if (!Array.isArray(keys)) throw new Error('anahtar dosyası bir dizi olmalı');
// Kayıtla gelen kişinin rolü yenilemede korunur (sessizce tam yetkiye çıkmaz).
const role = rol ?? (keys.some((k) => k.user === user && k.role === 'user') ? 'user' : 'admin');
if (flag === '--yenile' || flag === '--kaldir') keys = keys.filter((k) => k.user !== user);
if (flag === '--kaldir') {
  writeFileSync(file, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  console.log(`${user}: anahtarlar kaldırıldı.`);
  process.exit(0);
}
const key = 'jsk_' + randomBytes(32).toString('base64url');
keys.push({ user, sha256: createHash('sha256').update(key).digest('hex'), role });
writeFileSync(file, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
console.log(
  `${user} için anahtar (rol: ${role}; yalnız şimdi gösterilir; kişiye güvenli yoldan iletin):`,
);
console.log(key);
