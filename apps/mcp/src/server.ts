import { readFileSync } from 'node:fs';
import { createApp } from './app.js';
import { inviteFromFile, keysFromFile } from './personal-keys.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.STUDIO_MCP_PORT ?? 8925);
const STUDIO_BASE = (process.env.STUDIO_BASE ?? 'http://127.0.0.1:8901').replace(/\/+$/, '');
const TOKEN = process.env.STUDIO_MCP_TOKEN ?? '';
const days = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** İzleme sayfasından yanıt: tanınmayan değer varsayılana (`all`) düşer. */
const watchAnswers = (value: string | undefined): 'all' | 'no-environment' | 'off' =>
  value === 'off' || value === '0' ? 'off' : value === 'no-environment' ? 'no-environment' : 'all';

/** Kurulumun kendi bağlam metni (dosya yoksa ya da boşsa eklenmez). */
const instructionsOf = (file: string | undefined): string | undefined => {
  if (!file) return undefined;
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    console.error(`STUDIO_MCP_INSTRUCTIONS_FILE okunamadı: ${file}`);
    return undefined;
  }
};

// K-358: kişisel anahtarlar. Dosya verildiyse Studio ile ortak sır da verilmelidir.
const KEYS_FILE = process.env.STUDIO_MCP_KEYS_FILE || undefined;
const IDENTITY_SECRET = process.env.STUDIO_MCP_IDENTITY_SECRET || undefined;
if (KEYS_FILE && (!IDENTITY_SECRET || IDENTITY_SECRET.length < 16)) {
  console.error(
    'STUDIO_MCP_KEYS_FILE verildi ama STUDIO_MCP_IDENTITY_SECRET (en az 16 karakter; Studio’dakiyle aynı) yok.',
  );
  process.exit(1);
}

if (!TOKEN) {
  console.error('STUDIO_MCP_TOKEN tanımlı değil; sunucu kimlik doğrulamasız başlatılmaz.');
  process.exit(1);
}

const app = createApp({
  studioBase: STUDIO_BASE,
  token: TOKEN,
  timeoutMs: Number(process.env.STUDIO_TIMEOUT_MS ?? 30_000),
  // Rapor bağlantılarının (reportUrl) tabanı; tünel / ters vekil arkasında dış adres verilir.
  publicBase: process.env.PUBLIC_BASE ?? `http://${HOST}:${PORT}`,
  linkTtlSec: Math.round(days('REPORT_LINK_TTL_DAYS', 30) * 86_400),
  mediaTtlSec: 86_400,
  codeLinkTtlSec: Number(process.env.STUDIO_MCP_CODE_LINK_TTL_SEC) || undefined,
  watchAnswers: watchAnswers(process.env.STUDIO_MCP_WATCH_ANSWERS),
  templatesDir: process.env.STUDIO_MCP_TEMPLATES_DIR || undefined,
  instructions: instructionsOf(process.env.STUDIO_MCP_INSTRUCTIONS_FILE),
  personalKeys: KEYS_FILE
    ? keysFromFile(KEYS_FILE, (message) => console.error(message))
    : undefined,
  identitySecret: KEYS_FILE ? IDENTITY_SECRET : undefined,
  // K-360: davet kodlu kayıt; davet dosyası (kodun özeti) verilmediyse kapalı.
  registration:
    KEYS_FILE && process.env.STUDIO_MCP_INVITE_FILE
      ? { keysFile: KEYS_FILE, invite: inviteFromFile(process.env.STUDIO_MCP_INVITE_FILE) }
      : undefined,
  trustProxy: process.env.STUDIO_MCP_TRUST_PROXY === '1',
});

const httpServer = app.listen(PORT, HOST, () => {
  // the one start-up line of this process
  // eslint-disable-next-line no-console
  console.log(`jarqa-studio-mcp dinliyor: http://${HOST}:${PORT}/mcp  (Studio: ${STUDIO_BASE})`);
});
httpServer.on('error', (err: NodeJS.ErrnoException) => {
  console.error(`Dinleme başarısız (${HOST}:${PORT}): ${err.code ?? err.message}`);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => httpServer.close(() => process.exit(0)));
}
