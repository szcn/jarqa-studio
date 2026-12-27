/**
 * K-332: puts one secret value of an external MCP connection into Studio's keychain, through the
 * running Studio's API (`PUT /api/mcp-connections/:id/secrets/:name`). The value is read from
 * STDIN only: it never appears on the command line, in the shell history or in this script's
 * output.
 *
 *   printf '%s' "$DEGER" | node scripts/mcp-secret.ts <bağlantı-adı> <GIZLI_AD>
 *   node scripts/mcp-secret.ts veritabani DB_TOKEN < ~/gizli/db-token
 *   node scripts/mcp-secret.ts veritabani DB_TOKEN --delete
 *
 * Studio'nun adresi: `STUDIO_URL` (varsayılan `http://127.0.0.1:8901`). Yalnız bu makinede.
 */
import { readFileSync } from 'node:fs';

const [name, secretName, flag] = process.argv.slice(2);
if (!name || !secretName || (flag !== undefined && flag !== '--delete')) {
  process.stderr.write(
    "Kullanım: node scripts/mcp-secret.ts <bağlantı-adı> <GIZLI_AD> [--delete]  (değer stdin'den)\n",
  );
  process.exit(2);
}
const base = new URL(process.env.STUDIO_URL ?? 'http://127.0.0.1:8901');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) {
  process.stderr.write('STUDIO_URL yalnız bu makinedeki Studio olabilir\n');
  process.exit(2);
}

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(new URL(path, base), {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const list = await call('GET', '/api/mcp-connections');
if (!list.ok) {
  process.stderr.write(`Studio yanıt vermedi (${list.status})\n`);
  process.exit(1);
}
const { items } = (await list.json()) as { items: Array<{ id: string; name: string }> };
const connection = items.find((item) => item.name === name);
if (!connection) {
  process.stderr.write(`"${name}" adlı MCP bağlantısı yok\n`);
  process.exit(1);
}
const path = `/api/mcp-connections/${encodeURIComponent(connection.id)}/secrets/${encodeURIComponent(secretName)}`;
if (flag === '--delete') {
  const res = await call('DELETE', path);
  process.stdout.write(res.status === 204 ? 'silindi\n' : `silinemedi (${res.status})\n`);
  process.exit(res.status === 204 ? 0 : 1);
}
const value = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (value === '') {
  process.stderr.write('stdin boş: değer yok\n');
  process.exit(2);
}
const res = await call('PUT', path, { value });
if (res.status === 204) {
  process.stdout.write(`yazıldı: ${name} / ${secretName} (${value.length} karakter)\n`);
} else {
  // The error body never echoes the value (validation names the field only).
  process.stderr.write(`yazılamadı (${res.status})\n`);
  process.exit(1);
}
