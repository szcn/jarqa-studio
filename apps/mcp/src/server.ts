import { readFileSync } from 'node:fs';
import { createApp } from './app.js';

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
