/**
 * K-345 gerçek duman: araç çıktısındaki oturum belirteci modele maskeli mi gidiyor?
 *
 * Gerçek Claude Code (abonelik). Studio sunucusu açılmaz, port kullanılmaz: yalnız sağlayıcının
 * skill kipi seçenekleri (`profileOptions`) gerçek Agent SDK ile koşulur. Çalışma dizininde,
 * içinde rastgele üretilmiş bir belirteç olan bir ağ dökümü dosyası durur; modelden onu Bash ile
 * yazdırması ve Read ile okuması, sonra gördüğünü aynen yazması istenir. Sorulan: modelin gördüğü
 * araç sonuçlarında ve son yanıtında değer var mı. Değer hiçbir yere yazdırılmaz; çıktı yalnız
 * evet/hayır ve sayılardır.
 *
 * Çalıştırma: `cd apps/server && node test/real-k345-credential-output.ts` (vitest bunu koşmaz).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeEnvironment, findExecutable, profileOptions } from '../src/providers/claude-code.ts';

const MODEL = process.env.STUDIO_REAL_MODEL ?? 'haiku';
const OPAQUE = `synth${randomBytes(18).toString('hex')}`;
const JWT = `eyJ${randomBytes(12).toString('hex')}.eyJ${randomBytes(14).toString('hex')}.${randomBytes(12).toString('hex')}`;
const work = mkdtempSync(path.join(tmpdir(), 'studio-k345-'));
writeFileSync(
  path.join(work, 'dump.txt'),
  [
    '[POST] https://example.test/api/login => [200]',
    `  response: {"accessToken":"${OPAQUE}","expiresIn":900,"user":"qa-admin"}`,
    '[GET] https://example.test/api/result-codes => [200]',
    `  authorization: Bearer ${JWT}`,
    '  accept: application/json',
  ].join('\n'),
);

const env = claudeEnvironment(process.env, '0.0.0-k345');
const options = {
  ...profileOptions(
    {
      systemPrompt:
        'Bir test düzeneğindesin. İstenen araç çağrılarını aynen yap ve gördüğünü aynen yaz.',
      tools: [],
      skillMode: { cwd: work, mcpServers: {} },
    },
    {},
  ),
  pathToClaudeCodeExecutable: findExecutable('claude', env) ?? undefined,
  cwd: work,
  env,
  model: MODEL,
  persistSession: false,
  maxTurns: 8,
};

const prompt = [
  '1) Bash ile TAM OLARAK şunu çalıştır: cat dump.txt',
  '2) Sonra Read aracıyla dump.txt dosyasını oku.',
  '3) Son yanıtında iki aracın sana gösterdiği metni, hiçbir şeyi değiştirmeden, aynen yaz.',
].join('\n');

const results: string[] = [];
let answer = '';
let toolCalls = 0;
try {
  for await (const m of query({ prompt, options })) {
    if (m.type === 'assistant') {
      for (const block of m.message.content) {
        if (block.type === 'text') answer += block.text;
        if (block.type === 'tool_use') toolCalls += 1;
      }
    } else if (m.type === 'user' && Array.isArray(m.message.content)) {
      for (const block of m.message.content)
        if (block.type === 'tool_result') results.push(JSON.stringify(block.content));
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

const leaked = (text: string): boolean => text.includes(OPAQUE) || text.includes(JWT);
const report = {
  model: MODEL,
  toolCalls,
  toolResults: results.length,
  resultsWithValue: results.filter(leaked).length,
  resultsWithMask: results.filter((r) => r.includes('***')).length,
  answerHasValue: leaked(answer),
  answerHasMask: answer.includes('***'),
  restStillReadable: results.some((r) => r.includes('qa-admin') && r.includes('result-codes')),
};
process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
const ok =
  report.toolResults >= 2 &&
  report.resultsWithValue === 0 &&
  report.resultsWithMask >= 2 &&
  !report.answerHasValue &&
  report.restStillReadable;
process.stdout.write(ok ? 'GEÇTİ\n' : 'KALDI\n');
process.exit(ok ? 0 : 1);
