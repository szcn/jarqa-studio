/**
 * K-352 gerçek duman: uzun süren bir Studio araç çağrısı sırasında tur ve tarayıcı yaşıyor mu?
 *
 * Gerçek Claude Code (abonelik) + gerçek Playwright MCP (skill kipindeki gibi stdio alt süreç) +
 * yerel sayfa. Studio sunucusu açılmaz. Sorulan: (1) araç çağrısı N saniye (varsayılan 330; beş
 * dakikanın üstü) açık kaldıktan sonra sonucu modele ulaşıyor mu, (2) aynı turda tarayıcı ve
 * sayfa yerinde mi (sayfa yalnız BİR kez yüklenmiş, başlığı aynı). Çıktı: sayılar ve evet/hayır.
 *
 * Çalıştırma: `cd apps/server && node test/real-k352-long-tool.ts [saniye=330] [port=8890]`.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { playwrightMcp } from '../src/agents/skill-workspace.ts';
import { claudeEnvironment, findExecutable, profileOptions } from '../src/providers/claude-code.ts';

const SECONDS = Number(process.argv[2] ?? 330);
const PORT = Number(process.argv[3] ?? 8890);
const MODEL = process.env.STUDIO_REAL_MODEL ?? 'sonnet';
const TOKEN = `YANIT-${randomBytes(4).toString('hex')}`;
const work = mkdtempSync(path.join(tmpdir(), 'studio-k352-'));
let loads = 0;
const server = http.createServer((req, res) => {
  if (req.url !== '/') return void res.writeHead(404).end();
  loads += 1;
  res.writeHead(200, { 'content-type': 'text/html' }).end(`<h1>YUKLEME-${loads}</h1>`);
});
await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const playwright = playwrightMcp({ workspace: work, proxy: null });
if (playwright === null) throw new Error('Playwright MCP kurulu değil');
const waited: number[] = [];
const env = claudeEnvironment(process.env, '0.0.0-k352');
const options = {
  ...profileOptions({
    systemPrompt:
      'Bir test düzeneğindesin. İstenen adımları sırayla, aynen yap. Bir araç uzun sürerse bekle; yeniden çağırma.',
    tools: [
      {
        id: 'user.ask',
        description: 'Kullanıcıya soru sorar ve yanıtını döndürür (yanıt dakikalar sürebilir).',
        input: { text: z.string() },
        summarize: () => 'soru',
        run: async () => {
          const started = Date.now();
          await new Promise((resolve) => setTimeout(resolve, SECONDS * 1000));
          waited.push(Math.round((Date.now() - started) / 1000));
          return { text: `Kullanıcı yanıtladı: ${TOKEN}` };
        },
      },
    ],
    skillMode: { cwd: work, mcpServers: { playwright } },
  }),
  pathToClaudeCodeExecutable: findExecutable('claude', env) ?? undefined,
  cwd: work,
  env,
  model: MODEL,
  persistSession: false,
  maxTurns: 10,
};
const prompt = [
  `1) Playwright tarayıcısıyla http://127.0.0.1:${PORT}/ adresini aç (browser_navigate).`,
  '2) Studio soru aracını (adı user_ask ile biten araç) BİR kez çağır; `text`: "Kod nedir?". Sonucu gelene kadar bekle.',
  '3) Sayfayı YENİDEN AÇMADAN browser_evaluate ile `() => document.querySelector("h1").textContent` değerini oku.',
  '4) Son yanıtında yalnız şunu yaz: soru aracının döndürdüğü yanıt ve 3. adımda okuduğun metin.',
].join('\n');

const started = Date.now();
const tools: string[] = [];
const results: string[] = [];
let finalText = '';
let failure = '';
try {
  for await (const message of query({ prompt, options })) {
    if (message.type === 'assistant')
      for (const block of message.message.content) {
        if (block.type === 'tool_use') tools.push(block.name);
        if (block.type === 'text') finalText += block.text;
      }
    if (message.type === 'user' && Array.isArray(message.message.content))
      for (const block of message.message.content)
        if (block.type === 'tool_result') results.push(JSON.stringify(block.content));
    if (message.type === 'result' && message.subtype !== 'success') failure = message.subtype;
  }
} catch (err) {
  failure = err instanceof Error ? err.name : 'error';
} finally {
  server.close();
  rmSync(work, { recursive: true, force: true });
}
const report = {
  model: MODEL,
  waitSeconds: SECONDS,
  toolWaited: waited,
  totalSeconds: Math.round((Date.now() - started) / 1000),
  tools,
  answerReachedModel: results.some((text) => text.includes(TOKEN)),
  finalHasAnswer: finalText.includes(TOKEN),
  pageLoads: loads,
  pageStillThere: results.some((text) => text.includes('YUKLEME-1')) && loads === 1,
  failure,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
const ok = report.answerReachedModel && report.pageStillThere && failure === '';
process.stdout.write(`${ok ? 'K-352 GERÇEK DUMAN: GEÇTİ' : 'K-352 GERÇEK DUMAN: KALDI'}\n`);
process.exitCode = ok ? 0 : 1;
