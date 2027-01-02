/** K-439: what Studio writes into Slack, and Slack's limits on it (Block Kit reference). */
import { describe, expect, it } from 'vitest';
import { AgentQuestion } from '@studio/contracts';
import type { RunCounts } from '@studio/contracts';
import {
  answerableInSlack,
  answerMessage,
  answerOfOption,
  answersOfView,
  answerView,
  closedQuestionMessage,
  progressLine,
  questionMessage,
  resultMessage,
  statusMessage,
  taskText,
  toMrkdwn,
} from '../src/slack/format.ts';

const counts = (overrides: Partial<RunCounts>): RunCounts => ({
  total: 0,
  passed: 0,
  failed: 0,
  blocked: 0,
  skipped: 0,
  inconclusive: 0,
  error: 0,
  cancelled: 0,
  open: 0,
  ...overrides,
});

const ID = '00000000-0000-4000-8000-000000000001';
function question(items: Record<string, unknown>[]): AgentQuestion {
  return AgentQuestion.parse({
    id: ID,
    conversationId: ID,
    messageId: ID,
    agentId: 'qa-orchestrator',
    status: 'open',
    createdAt: '2026-12-31T10:00:00.000Z',
    answeredAt: null,
    answerMessageId: null,
    questions: items.map((item, n) => ({
      id: `q${n + 1}`,
      options: [],
      multiple: false,
      ...item,
    })),
  });
}
const sectionText = (message: { blocks: Record<string, unknown>[] }): string =>
  (message.blocks[0]!.text as { text: string }).text;
const elements = (message: { blocks: Record<string, unknown>[] }): Record<string, unknown>[] =>
  message.blocks.flatMap((block) => (Array.isArray(block.elements) ? block.elements : []));

describe('what somebody wrote in Slack, as a task', () => {
  it('the mention goes; links and entities are plain again; other mentions stay', () => {
    expect(taskText('<@U0BOT>  PROJE-12 işini   test et', 'U0BOT')).toBe('PROJE-12 işini test et');
    expect(
      taskText('<@U0BOT> <https://ornek.test/a?b=1&amp;c=2|şu sayfa> &lt;b&gt;', 'U0BOT'),
    ).toBe('https://ornek.test/a?b=1&c=2 <b>');
    expect(taskText('<#C01|genel> kanalında <@U0BASKA> ne dedi', 'U0BOT')).toBe(
      '#genel kanalında <@U0BASKA> ne dedi',
    );
    expect(taskText('<@U0BOT>', 'U0BOT')).toBe('');
  });
});

describe('the agent’s Markdown as Slack’s mrkdwn', () => {
  it('headings, bold, links, lists and tables', () => {
    const out = toMrkdwn(
      [
        '## Sonuç',
        '**İki** test kaldı; ayrıntı [raporda](https://ornek.test/r?a=1&b=2).',
        '- Giriş',
        '* Sepet',
        '',
        '| Test | Sonuç |',
        '| --- | --- |',
        '| Giriş | Geçti |',
        'a < b && c > d',
      ].join('\n'),
    );
    expect(out).toBe(
      [
        '*Sonuç*',
        // D3: another site's address is written out, never hidden behind a label.
        '*İki* test kaldı; ayrıntı raporda (https://ornek.test/r?a=1&amp;b=2).',
        '• Giriş',
        '• Sepet',
        '',
        '```',
        '| Test | Sonuç |',
        '| --- | --- |',
        '| Giriş | Geçti |',
        '```',
        'a &lt; b &amp;&amp; c &gt; d',
      ].join('\n'),
    );
  });

  it('D3: only Studio’s own address becomes a labelled link; any other shows where it goes', () => {
    const studio = 'https://studio.example.test';
    expect(
      toMrkdwn('[Raporu aç](https://studio.example.test/runs/1/report?a=1)', 1500, studio),
    ).toBe('<https://studio.example.test/runs/1/report?a=1|Raporu aç>');
    // What a page under test may have planted: a trusted name over another address.
    for (const url of [
      'https://kotu.example/giris',
      'https://studio.example.test.kotu.example/c/1',
      'http://studio.example.test/c/1',
    ])
      expect(toMrkdwn(`[Studio'da onayla](${url})`, 1500, studio)).toBe(
        `Studio'da onayla (${url})`,
      );
    // (The mask takes "name@host" for an e-mail address; either way it is no link.)
    expect(
      toMrkdwn("[Studio'da onayla](https://studio.example.test@kotu.example/c/1)", 1500, studio),
    ).not.toContain('|');
    expect(toMrkdwn('[https://iyi.example](https://kotu.example)', 1500, studio)).toBe(
      'https://iyi.example (https://kotu.example)',
    );
    expect(toMrkdwn('[https://ornek.test/a](https://ornek.test/a)', 1500, studio)).toBe(
      'https://ornek.test/a',
    );
    // Without Studio's own address known, no address is trusted.
    expect(toMrkdwn('[x](https://studio.example.test/c/1)')).toBe(
      'x (https://studio.example.test/c/1)',
    );
    // Slack's own link syntax never survives from the agent's text.
    expect(toMrkdwn('<https://kotu.example|Studio>')).toBe('&lt;https://kotu.example|Studio&gt;');
    expect(answerMessage('[a](https://kotu.example)', studio)!.blocks[0]).toMatchObject({
      text: { text: 'a (https://kotu.example)' },
    });
  });

  it('a code block stays one; a long text is cut without leaving one open', () => {
    expect(toMrkdwn('önce\n```json\n{"a": "<b>"}\n```\nsonra')).toBe(
      'önce\n```\n{"a": "&lt;b&gt;"}\n```\nsonra',
    );
    const long = toMrkdwn(`giriş\n\`\`\`\n${'satır\n'.repeat(400)}\`\`\``, 300);
    expect(long.length).toBeLessThanOrEqual(305);
    expect(long.match(/```/g)).toHaveLength(2);
    expect(long).toContain('…');
  });

  it('what looks like a secret is masked before it is formatted', () => {
    const out = toMrkdwn('Giriş: uye@example.test, parola: Pazar123!gizli ile yapıldı.');
    expect(out).not.toContain('uye@example.test');
    expect(out).not.toContain('Pazar123!gizli');
    expect(answerMessage('   ')).toBeNull();
  });
});

describe('the status message', () => {
  it('says how many tests are done and how they ended', () => {
    expect(progressLine(counts({}))).toBeNull();
    expect(progressLine(counts({ total: 3, open: 1, passed: 1, failed: 1 }))).toBe(
      '3 testten 2 tanesi bitti: 1 geçti, 1 kaldı.',
    );
    expect(progressLine(counts({ total: 3, open: 3 }))).toBe('3 testten 0 tanesi bitti.');
    expect(progressLine(counts({ total: 2, passed: 1, blocked: 1 }))).toBe(
      '2 testin hepsi bitti: 1 geçti, 1 engelli.',
    );
    expect(progressLine(counts({ total: 1, open: 1 }))).toBe('1 test sürüyor.');
    expect(progressLine(counts({ total: 1, failed: 1 }))).toBe('1 test bitti: 1 kaldı.');
  });

  it('"Durdur" only while there is something to stop; no link without Studio’s address', () => {
    const base = {
      conversationId: ID,
      title: 'Üye <girişi> & sepet',
      counts: null,
      activity: 'Sepete *ürün* ekliyor',
      watchUrl: 'https://studio.example.test/c/1',
    };
    const working = statusMessage({ ...base, phase: 'working' });
    expect(sectionText(working)).toBe(
      '*Üye &lt;girişi&gt; &amp; sepet*\nÇalışıyor\n_Sepete *ürün* ekliyor_',
    );
    expect(elements(working).map((item) => item.action_id)).toEqual([
      'studio_link_0',
      'studio_stop',
    ]);
    expect(elements(statusMessage({ ...base, phase: 'done' }))).toHaveLength(1);
    const noAddress = statusMessage({ ...base, phase: 'done', watchUrl: null });
    expect(noAddress.blocks).toHaveLength(1);
  });
});

describe('a question', () => {
  it('five options are buttons, six a list; every text fits Slack’s limits', () => {
    const long = 'ç'.repeat(200);
    const five = questionMessage(
      question([{ text: 'Hangisi?', options: ['a', 'b', 'c', 'd', long] }]),
      { studioUrl: null },
    );
    expect(elements(five).map((item) => item.type)).toEqual(Array(6).fill('button'));
    const labels = elements(five).map((item) => (item.text as { text: string }).text);
    expect(labels[4]!.length).toBe(75);
    expect(labels[4]!.endsWith('…')).toBe(true);

    const six = questionMessage(
      question([{ text: 'Hangisi?', options: ['a', 'b', 'c', 'd', 'e', long] }]),
      { studioUrl: null },
    );
    expect(elements(six).map((item) => item.type)).toEqual(['static_select', 'button']);
    const options = elements(six)[0]!.options as { text: { text: string }; value: string }[];
    expect(options).toHaveLength(6);
    expect(Math.max(...options.map((item) => item.text.text.length))).toBe(75);
    // A value is the option's place, not its text: a long option still answers in full.
    expect(answerOfOption(question([{ text: 'x', options: ['a', long] }]), 1)).toEqual([
      { id: 'q1', value: long },
    ]);
    expect(answerOfOption(question([{ text: 'x', options: ['a'] }]), 4)).toBeNull();
  });

  it('only plain questions are answered in Slack', () => {
    expect(answerableInSlack(question([{ text: 'Hangi hesap?' }]))).toBe(true);
    const secret = question([
      { text: 'Hangi hesap?' },
      { text: 'Kod?', kind: 'secret', secretName: 'KOD', oneTime: true },
    ]);
    expect(answerableInSlack(secret)).toBe(false);
    const environment = question([
      {
        text: 'Bu adrese izin veriyor musun?',
        kind: 'environment',
        environment: { baseUrl: 'https://test.ornek.test', wantsWrites: false },
      },
    ]);
    expect(answerableInSlack(environment)).toBe(false);
    const message = questionMessage(secret, { studioUrl: 'https://studio.example.test/c/1' });
    expect(elements(message)).toEqual([
      expect.objectContaining({ url: 'https://studio.example.test/c/1' }),
    ]);
    expect(sectionText(message)).toContain("Gizli bilgi Slack'e yazılmaz");
    expect(sectionText(questionMessage(environment, { studioUrl: null }))).toContain(
      "Bu soru Studio'da yanıtlanır.",
    );
  });

  it('the window’s fields become answers; an unknown option or an empty field is refused', () => {
    const asked = question([
      { text: 'Şehir?' },
      { text: 'Tür?', options: ['Otomobil', 'Motosiklet'] },
    ]);
    const view = answerView(asked) as {
      title: { text: string };
      private_metadata: string;
      blocks: { block_id: string; element: { type: string; max_length?: number } }[];
    };
    expect(view.title.text.length).toBeLessThanOrEqual(24);
    expect(JSON.parse(view.private_metadata)).toEqual({ q: ID });
    expect(view.blocks.map((block) => block.element.type)).toEqual([
      'plain_text_input',
      'static_select',
    ]);
    expect(view.blocks[0]!.element.max_length).toBe(3000);
    const field = (value: unknown) => ({ v: value });
    expect(
      answersOfView(asked, {
        i0: field({ value: ' Ankara ' }),
        i1: field({ selected_option: { value: '1' } }),
      }),
    ).toEqual([
      { id: 'q1', value: 'Ankara' },
      { id: 'q2', value: 'Motosiklet' },
    ]);
    expect(answersOfView(asked, { i0: field({ value: 'Ankara' }) })).toBeNull();
    expect(
      answersOfView(asked, {
        i0: field({ value: 'Ankara' }),
        i1: field({ selected_option: { value: '7' } }),
      }),
    ).toBeNull();
    // A one-item question with options: the window is for writing something else.
    const one = answerView(question([{ text: 'Tür?', options: ['a', 'b'] }])) as typeof view;
    expect(one.blocks[0]!.element.type).toBe('plain_text_input');
  });

  it('a closed question keeps its text and loses its buttons', () => {
    const closed = closedQuestionMessage(question([{ text: 'Devam?' }]), 'dismissed');
    expect(sectionText(closed)).toBe('*Kapatıldı*\nDevam?');
    expect(closed.blocks).toHaveLength(1);
  });
});

describe('the result', () => {
  type Input = Parameters<typeof resultMessage>[0];
  const testCase = (n: number, result: string, extra: Record<string, unknown> = {}) => ({
    title: `Test ${n}`,
    result,
    summary: undefined,
    resultReason: null,
    productQuestion: undefined,
    ...extra,
  });
  const report = (cases: unknown[], overrides: Record<string, unknown> = {}): Input['report'] =>
    ({
      run: { title: 'Üye girişi' },
      verdict: {
        overall: 'failed',
        label: 'Başarısız',
        source: 'engine',
        agent: null,
        reasons: [],
      },
      counts: counts({ total: cases.length, failed: cases.length }),
      technical: { endedNormally: true, reason: null },
      cases,
      ...overrides,
    }) as unknown as Input['report'];

  it('K-388: a pass nobody measured says who gave it; the request’s own result comes first', () => {
    const passed = {
      verdict: {
        overall: 'passed',
        label: 'Geçti',
        source: 'agent',
        agent: null,
        reasons: [{ code: 'agent_pass_unmeasured', message: '1 testte ölçüm yok; ajan verdi.' }],
      },
      counts: counts({ total: 1, passed: 1 }),
    };
    const input = { report: report([testCase(1, 'passed')], passed), agentText: null };
    const text = (message: ReturnType<typeof resultMessage>, block: number) =>
      (message.blocks[block]!.text as { text: string }).text;
    const alone = resultMessage({ ...input, reportUrl: null });
    expect(text(alone, 0)).toBe(
      '*Geçti* · Üye girişi\n1 test: 1 geçti.\n1 testte ölçüm yok; ajan verdi.',
    );
    expect(alone.text).toBe('Geçti: Üye girişi');
    const whole = resultMessage({
      ...input,
      reportUrl: null,
      request: { label: 'Belirsiz', reason: 'Ajanın yanıtı <yarıda> kesildi.' },
    });
    expect(text(whole, 1)).toBe(
      '*İsteğin bütünü: Belirsiz.* Ajanın yanıtı &lt;yarıda&gt; kesildi.',
    );
    // What a phone shows of it must not read as a pass.
    expect(whole.text).toBe('İsteğin bütünü: Belirsiz · Üye girişi: Geçti');
  });

  it('names at most ten of the tests that did not pass, one sentence each', () => {
    const cases = Array.from({ length: 13 }, (_, n) =>
      testCase(n + 1, 'failed', {
        summary: `Düğme <yok>. İkinci cümle buraya girmez. Üçüncü de.`,
      }),
    );
    const message = resultMessage({ report: report(cases), agentText: null, reportUrl: null });
    const list = (message.blocks[1]!.text as { text: string }).text.split('\n');
    expect(list).toHaveLength(11);
    expect(list[0]).toBe('• Test 1 (başarısız): Düğme &lt;yok&gt;.');
    expect(list[10]).toBe('ve 3 test daha.');
    // No address: no button, and still a message.
    expect(message.blocks).toHaveLength(2);
  });

  it('a test to ask the product about is named with its question; passed ones are not', () => {
    const message = resultMessage({
      report: report(
        [
          testCase(1, 'passed'),
          testCase(2, 'inconclusive', { productQuestion: 'Boş sepet iletisi ne olmalı?' }),
          testCase(3, 'inconclusive'),
        ],
        {
          verdict: {
            overall: 'inconclusive',
            label: 'Belirsiz',
            source: 'engine',
            agent: null,
            reasons: [],
          },
          counts: counts({ total: 3, passed: 1, inconclusive: 2 }),
        },
      ),
      agentText: '**Özet:** bir soru var.',
      reportUrl: 'https://studio.example.test/runs/1/report',
    });
    const texts = message.blocks.map(
      (block) => (block.text as { text?: string } | undefined)?.text,
    );
    expect(texts[0]).toBe(
      '*Belirsiz* · Üye girişi\n3 test: 1 geçti, 1 ürüne sorulacak, 1 belirsiz.',
    );
    expect(texts[1]).toBe('• Test 2 (ürüne sorulacak): Boş sepet iletisi ne olmalı?');
    expect(texts[2]).toBe('*Özet:* bir soru var.');
    expect(message.blocks[3]).toMatchObject({
      type: 'actions',
      elements: [{ url: 'https://studio.example.test/runs/1/report' }],
    });
  });

  it('a run the agent closed as partial is named "Kısmen geçti"; a broken run says why', () => {
    const partial = resultMessage({
      report: report([testCase(1, 'passed'), testCase(2, 'blocked')], {
        verdict: {
          overall: 'inconclusive',
          label: 'Belirsiz',
          source: 'agent',
          agent: { verdict: 'partial' },
          reasons: [],
        },
        counts: counts({ total: 2, passed: 1, blocked: 1 }),
      }),
      agentText: null,
      reportUrl: null,
    });
    expect(partial.text).toBe('Kısmen geçti: Üye girişi');
    const broken = resultMessage({
      report: report([], {
        verdict: {
          overall: 'technical_error',
          label: 'Teknik hata',
          source: null,
          agent: null,
          reasons: [],
        },
        counts: counts({}),
        technical: { endedNormally: false, reason: 'Sunucu yeniden başladı' },
      }),
      agentText: null,
      reportUrl: null,
    });
    expect((broken.blocks[0]!.text as { text: string }).text).toBe(
      '*Teknik hata* · Üye girişi\nKoşuda test yok.\nSunucu yeniden başladı',
    );
  });
});
