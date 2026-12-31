import { readFileSync } from 'node:fs';
import { createApp, normalBasePath } from './app.js';
import { inviteFromFile, keysFromFile } from './personal-keys.js';

// K-371: varsayılan yalnız bu makine. Başka bir adrese (kümede 0.0.0.0) bağlanmak açık ayar ister.
const HOST = process.env.STUDIO_MCP_HOST || '127.0.0.1';
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];
if (!LOOPBACK_HOSTS.includes(HOST) && process.env.STUDIO_MCP_ALLOW_REMOTE !== '1') {
  console.error(
    `STUDIO_MCP_HOST=${HOST} bu makinenin dışına açar; bilerek yapılıyorsa STUDIO_MCP_ALLOW_REMOTE=1 verin.`,
  );
  process.exit(1);
}
const PORT = Number(process.env.STUDIO_MCP_PORT ?? 8925);
/** K-371: yol öneki (ör. /mcp); boşsa önek yok. */
let BASE_PATH = '';
try {
  BASE_PATH = normalBasePath(process.env.STUDIO_MCP_BASE_PATH);
} catch (err) {
  console.error(`STUDIO_MCP_BASE_PATH: ${err instanceof Error ? err.message : 'geçersiz'}`);
  process.exit(1);
}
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
  // K-371: yol öneki varsa dış adres öneki İÇERİR (ör. https://studio.ornek.com/mcp).
  publicBase: process.env.PUBLIC_BASE ?? `http://${HOST}:${PORT}${BASE_PATH}`,
  basePath: BASE_PATH,
  // K-430: "Studio’da izle" bağlantısının tabanı. Yol önekiyle (aynı alan adı) kurulan MCP'de gerekmez.
  studioPublicUrl: process.env.STUDIO_PUBLIC_URL || undefined,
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
  console.log(
    `jarqa-studio-mcp dinliyor: http://${HOST}:${PORT}${BASE_PATH || '/mcp'}  (Studio: ${STUDIO_BASE})`,
  );
});
httpServer.on('error', (err: NodeJS.ErrnoException) => {
  console.error(`Dinleme başarısız (${HOST}:${PORT}): ${err.code ?? err.message}`);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => httpServer.close(() => process.exit(0)));
}
