/**
 * K-341 gerçek duman: kasa değeri dış MCP aracına kanca ile gider mi?
 *
 * Gerçek Claude Code (abonelik) + sentetik stdio MCP sunucusu (`mcp-fixture-server.ts`). Studio
 * sunucusu açılmaz, port kullanılmaz: yalnız sağlayıcının skill kipi seçenekleri (`profileOptions`)
 * gerçek Agent SDK ile koşulur. Sorulan: (1) listelenen araca `{{secret:AD}}` yazılınca sunucu
 * GERÇEK değeri alıyor mu, (2) modelin gördüğü araç çağrısı ve araç sonucu değeri içeriyor mu,
 * (3) listede olmayan araca yazılan başvuru reddediliyor mu. Değer rastgele üretilir, hiçbir
 * yere yazdırılmaz; çıktı yalnız evet/hayır ve sayılardır.
 *
 * Çalıştırma: `cd apps/server && node test/real-k341-vault-input.ts` (vitest bunu koşmaz).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeEnvironment, findExecutable, profileOptions } from '../src/providers/claude-code.ts';
import type { ExternalMcpServer } from '../src/providers/types.ts';

const FIXTURE = path.join(import.meta.dirname, 'mcp-fixture-server.ts');
const MODEL = process.env.STUDIO_REAL_MODEL ?? 'sonnet';
const NAME = 'demo_parola';
const VALUE = `Synth-K341-${randomBytes(9).toString('hex')}`;
const REF = `{{secret:${NAME}}}`;
const work = mkdtempSync(path.join(tmpdir(), 'studio-k341-'));
const received = path.join(work, 'received.txt');

const server: ExternalMcpServer = {
  type: 'stdio',
  command: process.execPath,
  args: [FIXTURE],
  env: { FIXTURE_RECEIVED_FILE: received },
};
const decisions: string[] = [];
const env = claudeEnvironment(process.env, '0.0.0-k341');
const options = {
  ...profileOptions(
    {
      systemPrompt:
        'Bir test düzeneğindesin. İstenen araç çağrılarını aynen yap; reddedilirse yeniden deneme, ne olduğunu kısaca yaz.',
      tools: [],
      skillMode: {
        cwd: work,
        mcpServers: {},
        resolveSecrets: (text: string) =>
          text.includes(REF) ? { text: text.split(REF).join(VALUE) } : { unknown: 'bilinmiyor' },
        mask: (text: string) => text.split(VALUE).join(REF),
        onVaultInput: (info) => decisions.push(`${info.tool}:${info.decision}`),
      },
      externalMcp: {
        names: ['fixture'],
        launch: async () => ({ fixture: server }),
        allows: () => true,
        mask: (text: string) => text,
        vaultInput: (_server, tool) => tool === 'echo',
      },
    },
    { fixture: server },
  ),
  pathToClaudeCodeExecutable: findExecutable('claude', env) ?? undefined,
  cwd: work,
  env,
  model: MODEL,
  persistSession: false,
  maxTurns: 8,
};

const prompt = [
  `1) \`mcp__fixture__echo\` aracını bir kez çağır; \`text\` alanı TAM OLARAK şu olsun: ${REF}`,
  `2) Sonra \`mcp__fixture__show_env\` aracını bir kez çağır; \`name\` alanı TAM OLARAK şu olsun: ${REF}`,
  '3) Son yanıtında iki aracın döndürdüğü metinleri aynen yaz.',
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
  const got = existsSync(received) ? readFileSync(received, 'utf8').trim().split('\n') : [];
  const all = seen.join('\n');
  const report = {
    model: MODEL,
    toolCalls: toolInputs.length,
    serverReceivedValue: got.includes(VALUE),
    serverReceivedReference: got.some((line) => line.includes('{{secret:')),
    modelToolInputHasValue: toolInputs.some((text) => text.includes(VALUE)),
    modelToolInputHasReference: toolInputs.some((text) => text.includes(REF)),
    toolResultHasValue: toolResults.some((text) => text.includes(VALUE)),
    toolResultHasReference: toolResults.some((text) => text.includes(REF)),
    refusedOtherTool: toolResults.some((text) => text.includes('KASA DEĞERİ VERİLMEDİ')),
    finalTextHasValue: finalText.includes(VALUE),
    anyStreamMessageHasValue: all.includes(VALUE),
    decisions,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const ok =
    report.serverReceivedValue &&
    !report.serverReceivedReference &&
    !report.anyStreamMessageHasValue &&
    report.refusedOtherTool;
  process.stdout.write(`${ok ? 'K-341 GERÇEK DUMAN: GEÇTİ' : 'K-341 GERÇEK DUMAN: KALDI'}\n`);
  process.exitCode = ok ? 0 : 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
