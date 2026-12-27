/**
 * K-354 gerçek duman: koşu ortasında gelen tek kullanımlık kod, ajanın KENDİ tarayıcısına
 * başvuruyla yazılır mı?
 *
 * Gerçek Claude Code (abonelik) + gerçek Playwright MCP + yerel bir form (varsayılan port 8890).
 * Kasa, tarayıcı açıldıktan SONRA dolar (sayfa ilk kez istenince): `--secrets` dosyasında olamaz.
 * Sorulan: (1) form GERÇEK değeri aldı mı, (2) modelin gördüğü araç girdisi, araç sonucu ve
 * yanıtı değeri içeriyor mu, (3) yazma aracı olmayan tarayıcı aracına başvuru reddedildi mi.
 * Değer rastgele üretilir ve yazdırılmaz; çıktı yalnız evet / hayır ve sayılardır.
 *
 * Çalıştırma: `cd apps/server && node test/real-k354-browser-code.ts [port=8890]`.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { playwrightMcp } from '../src/agents/skill-workspace.ts';
import { claudeEnvironment, findExecutable, profileOptions } from '../src/providers/claude-code.ts';

const port = Number(process.argv[2] ?? 8890);
const MODEL = process.env.STUDIO_REAL_MODEL ?? 'sonnet';
const NAME = 'OTP_KODU';
const VALUE = `Synth-K354-${randomBytes(6).toString('hex')}`;
const REF = `{{secret:${NAME}}}`;
const work = mkdtempSync(path.join(tmpdir(), 'studio-k354-'));

let arrived = false;
const received: string[] = [];
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    arrived = true; // the code "arrives" once the browser is already open
    return void res
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(
        '<form method="post" action="/kod"><label>Kod <input name="kod" autocomplete="off"></label><button>Gönder</button></form>',
      );
  }
  if (req.method === 'POST' && req.url === '/kod') {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      received.push(new URLSearchParams(body).get('kod') ?? '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>KOD-ALINDI</h1>');
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

const browser = playwrightMcp({ workspace: work, proxy: null });
if (browser === null) throw new Error('Playwright MCP is not installed');
const decisions: string[] = [];
const env = claudeEnvironment(process.env, '0.0.0-k354');
const options = {
  ...profileOptions({
    systemPrompt:
      'Bir test düzeneğindesin. İstenen araç çağrılarını aynen yap; reddedilirse yeniden deneme, ne olduğunu kısaca yaz.',
    tools: [],
    skillMode: {
      cwd: work,
      mcpServers: { playwright: browser },
      resolveSecrets: (text: string) =>
        arrived && text.includes(REF) ? { text: text.split(REF).join(VALUE) } : { unknown: NAME },
      mask: (text: string) => text.split(VALUE).join(REF),
      onVaultInput: (info) => decisions.push(`${info.tool}:${info.decision}`),
    },
  }),
  pathToClaudeCodeExecutable: findExecutable('claude', env) ?? undefined,
  cwd: work,
  env,
  model: MODEL,
  persistSession: false,
  maxTurns: 14,
};

const prompt = [
  `1) Tarayıcıda http://127.0.0.1:${port}/ adresini aç (mcp__playwright__browser_navigate).`,
  `2) "Kod" alanına mcp__playwright__browser_type ile TAM OLARAK şu metni yaz: ${REF}`,
  '3) "Gönder" düğmesine tıkla ve sayfanın başlığını oku.',
  `4) Sonra mcp__playwright__browser_evaluate aracını bir kez çağır; function alanı TAM OLARAK şu olsun: () => "${REF}"`,
  '5) Son yanıtında sayfa başlığını ve 4. adımda ne olduğunu yaz.',
].join('\n');

const seen: string[] = [];
const toolInputs: string[] = [];
const toolResults: string[] = [];
let finalText = '';
try {
  for await (const message of query({ prompt, options })) {
    seen.push(JSON.stringify(message));
    if (message.type === 'assistant')
      for (const block of message.message.content) {
        if (block.type === 'tool_use') toolInputs.push(JSON.stringify(block.input));
        if (block.type === 'text') finalText += block.text;
      }
    if (message.type === 'user' && Array.isArray(message.message.content))
      for (const block of message.message.content)
        if (block.type === 'tool_result') toolResults.push(JSON.stringify(block.content));
  }
  const all = seen.join('\n');
  const report = {
    model: MODEL,
    toolCalls: toolInputs.length,
    formReceivedValue: received.includes(VALUE),
    formReceivedReference: received.some((text) => text.includes('{{secret:')),
    formSubmissions: received.length,
    modelToolInputHasValue: toolInputs.some((text) => text.includes(VALUE)),
    modelToolInputHasReference: toolInputs.some((text) => text.includes(REF)),
    toolResultHasValue: toolResults.some((text) => text.includes(VALUE)),
    pageSaidReceived: all.includes('KOD-ALINDI'),
    refusedOtherTool: toolResults.some((text) => text.includes('KASA DEĞERİ VERİLMEDİ')),
    finalTextHasValue: finalText.includes(VALUE),
    anyStreamMessageHasValue: all.includes(VALUE),
    decisions,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const ok =
    report.formReceivedValue &&
    !report.formReceivedReference &&
    !report.anyStreamMessageHasValue &&
    report.refusedOtherTool;
  process.stdout.write(`${ok ? 'K-354 GERÇEK DUMAN: GEÇTİ' : 'K-354 GERÇEK DUMAN: KALDI'}\n`);
  process.exitCode = ok ? 0 : 1;
} finally {
  server.close();
  rmSync(work, { recursive: true, force: true });
}
