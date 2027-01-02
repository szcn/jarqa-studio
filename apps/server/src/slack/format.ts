/**
 * K-439: what Studio says in a Slack thread, and how Slack's text becomes a task. Pure: no store,
 * no clock, no network. Limits are Slack's (Block Kit reference): a section's text 3000 characters,
 * a button's text 75 and its value 2000, a select's 100 options of 75 characters, a modal's title
 * 24. Every free text passes Studio's own mask (`redactKeepLines`) before it is formatted.
 */
import { countReportStatuses, inFailureSummary, reportPartialPass } from '@studio/contracts';
import type { AgentQuestion, RunCounts, RunReport } from '@studio/contracts';
import { redactKeepLines } from '../providers/redact.ts';
import { PARTIAL_PASS_LABEL, STATUS_LABEL } from '../reports/strings.ts';

export type Block = Record<string, unknown>;
export interface SlackMessage {
  /** The notification text, and what a client without blocks shows. */
  text: string;
  blocks: Block[];
}

const SECTION_MAX = 2900;
const BUTTON_MAX = 75;
/** Options shown as buttons; more become a list. */
export const OPTION_BUTTONS_MAX = 5;
/** Failed and to-be-asked tests named in a result. */
export const RESULT_CASES_MAX = 10;

export const ACTION = {
  stop: 'studio_stop',
  /** `studio_answer_<n>`: the n-th option of a one-item question. */
  answer: 'studio_answer_',
  pick: 'studio_pick',
  write: 'studio_write',
  /** A link button: Slack still reports the click; nothing is done with it. */
  link: 'studio_link_',
} as const;
export const ANSWER_VIEW = 'studio_answer_view';
const INPUT_ACTION = 'v';

/* ------------------------------------------------------------------------ text */

export const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** One line, masked, escaped and bounded: a title, a sentence about a test. */
const line = (text: string, max: number): string =>
  escape(clip(redactKeepLines(text).replace(/\s+/g, ' ').trim(), max));

/**
 * K-469: a label Slack shows as plain text (a button, a list option): masked like everything else.
 * Not escaped, since plain text is not parsed. The answer is found by the option's number, so what
 * the label shows changes nothing of it.
 */
const optionLabel = (text: string): string => redactKeepLines(text).replace(/\s+/g, ' ').trim();

const link = (url: string, label: string): string =>
  `<${url.replace(/[<>|]/g, '')}|${escape(label).replace(/\|/g, '/')}>`;

/**
 * What somebody wrote in Slack as the plain text of a task: the mention of the bot is taken out,
 * Slack's link and entity syntax is undone. Other members' mentions stay as Slack wrote them.
 */
export function taskText(raw: string, botUserId: string | null): string {
  let text = raw;
  if (botUserId !== null) text = text.split(`<@${botUserId}>`).join(' ');
  return text
    .replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<mailto:([^|>\s]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** Is `url` an address of Studio itself? Compared as origins: a look-alike host is another site. */
function ownAddress(url: string, studioOrigin: string | null): boolean {
  if (studioOrigin === null) return false;
  try {
    return new URL(url).origin === new URL(studioOrigin).origin;
  } catch {
    return false;
  }
}

/**
 * The agent's Markdown as Slack's mrkdwn, masked and shortened. Headings and `**bold**` become
 * `*bold*`, list dashes a bullet; code stays code. A table has no counterpart in Slack and is
 * shown as it was written, in a code block.
 *
 * K-439: the agent's words may repeat what a page under test said. `[text](address)` becomes a
 * labelled Slack link only for Studio's own address (`studioOrigin`); any other is written as
 * `text (address)`, so nobody clicks a trusted name that leads somewhere else.
 */
export function toMrkdwn(markdown: string, max = 1500, studioOrigin: string | null = null): string {
  const masked = redactKeepLines(markdown).trim();
  const parts = masked.split(/(```[\s\S]*?(?:```|$))/g);
  const out = parts
    .map((part) => {
      if (part.startsWith('```')) {
        const body = part.replace(/^```[^\n]*\n?/, '').replace(/```$/, '');
        return `\`\`\`\n${escape(body.trimEnd())}\n\`\`\``;
      }
      const links: string[] = [];
      const kept = part.replace(
        /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]{1,1500})\)/g,
        (_m, label, url) => {
          const [address, name] = [String(url), String(label).trim()];
          links.push(
            ownAddress(address, studioOrigin)
              ? link(address, name)
              : name === address
                ? escape(address)
                : `${escape(name)} (${escape(address)})`,
          );
          return `\uE000${links.length - 1}\uE000`;
        },
      );
      const lines = escape(kept)
        .split('\n')
        .map((text) =>
          text
            .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/, '*$1*')
            .replace(/^(\s*)[-*+]\s+/, '$1• ')
            .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
            .replace(/__([^_\n]+)__/g, '*$1*'),
        );
      // Consecutive table rows: as written, in one code block.
      const grouped: string[] = [];
      let table: string[] = [];
      const flush = (): void => {
        if (table.length > 0) grouped.push(`\`\`\`\n${table.join('\n')}\n\`\`\``);
        table = [];
      };
      for (const text of lines) {
        if (/^\s*\|.*\|\s*$/.test(text)) table.push(text.trim());
        else {
          flush();
          grouped.push(text);
        }
      }
      flush();
      return grouped.join('\n').replace(/\uE000(\d+)\uE000/g, (_m, n) => links[Number(n)] ?? '');
    })
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (out.length <= max) return out;
  // Not in the middle of a link or an entity, and never with a code block left open.
  let cut = out.slice(0, max - 1);
  const open = Math.max(cut.lastIndexOf('<'), cut.lastIndexOf('&'));
  if (open > cut.lastIndexOf('>') && open > cut.lastIndexOf(';')) cut = cut.slice(0, open);
  cut = `${cut.trimEnd()}…`;
  return (cut.match(/```/g) ?? []).length % 2 === 1 ? `${cut}\n\`\`\`` : cut;
}

const section = (text: string): Block => ({
  type: 'section',
  text: { type: 'mrkdwn', text: clip(text, SECTION_MAX) },
});
const plain = (text: string, max = BUTTON_MAX): Block => ({
  type: 'plain_text',
  text: clip(text, max),
  emoji: true,
});
/** Nothing when Studio's own address is not known (a pod without a public address). */
const linkButtons = (label: string, url: string | null): Block[] =>
  url === null ? [] : [{ type: 'button', action_id: `${ACTION.link}0`, text: plain(label), url }];
const actions = (elements: Block[]): Block[] =>
  elements.length > 0 ? [{ type: 'actions', elements }] : [];

/* ---------------------------------------------------------------------- status */

const lower = (text: string): string => text.toLocaleLowerCase('tr');

/** "3 testten 2 tanesi bitti: 1 geçti, 1 kaldı." Null while the run has no test yet. */
export function progressLine(counts: RunCounts): string | null {
  if (counts.total === 0) return null;
  const done = counts.total - counts.open;
  const parts = (
    [
      [counts.passed, 'geçti'],
      [counts.failed, 'kaldı'],
      [counts.blocked, 'engelli'],
      [counts.inconclusive, 'belirsiz'],
      [counts.error, 'teknik hata'],
      [counts.skipped, 'atlandı'],
      [counts.cancelled, 'iptal'],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`);
  const head =
    counts.total === 1
      ? `1 test ${done === 1 ? 'bitti' : 'sürüyor'}`
      : done === counts.total
        ? `${counts.total} testin hepsi bitti`
        : `${counts.total} testten ${done} tanesi bitti`;
  return parts.length > 0 ? `${head}: ${parts.join(', ')}.` : `${head}.`;
}

export type StatusPhase =
  | 'working'
  | 'queued'
  | 'waiting'
  | 'stopped'
  | 'done'
  | 'failed'
  /** Studio went down while it worked or waited in line (K-466): nothing goes on by itself. */
  | 'interrupted';

const PHASE_TEXT: Record<StatusPhase, string> = {
  working: 'Çalışıyor',
  queued: 'Sırada',
  waiting: 'Senden yanıt bekliyor',
  stopped: 'Durduruldu',
  done: 'Bitti',
  failed: 'Tamamlanamadı',
  interrupted: 'Studio yeniden başladığı için yarıda kaldı. İsteğini yeniden yaz',
};

export interface StatusInput {
  conversationId: string;
  title: string;
  phase: StatusPhase;
  /** The newest run's counts; null: no run yet. */
  counts: RunCounts | null;
  /**
   * What it is doing right now (a step's title), or what it waits for in line (K-466: the
   * sentence); null: nothing to say.
   */
  activity: string | null;
  watchUrl: string | null;
  /**
   * K-440: the run's result, when its own message may never have arrived (the send was cut off and
   * is not repeated). Editing this message twice does no harm, so it carries the verdict and the
   * report's address then, and what the whole request came to when that is something else (K-453).
   * Null or absent: the result has its own message.
   */
  result?:
    ({ label: string; reportUrl: string | null } & Pick<ResultInput, 'request'>) | null | undefined;
}

/** The thread's ONE status message; edited as the work goes on. */
export function statusMessage(input: StatusInput): SlackMessage {
  const progress = input.counts === null ? null : progressLine(input.counts);
  const lines = [
    `*${line(input.title, 200)}*`,
    `${PHASE_TEXT[input.phase]}${progress !== null ? ` · ${progress}` : ''}`,
    ...((input.phase === 'working' || input.phase === 'queued') && input.activity !== null
      ? [`_${line(input.activity, 400)}_`]
      : []),
    ...(input.result ? [`Sonuç: *${escape(input.result.label)}*`] : []),
    ...(input.result?.request ? [wholeLine(input.result.request)] : []),
  ];
  const buttons: Block[] = linkButtons("Studio'da izle", input.watchUrl);
  if (input.result && input.result.reportUrl !== null)
    buttons.push({
      type: 'button',
      action_id: `${ACTION.link}1`,
      text: plain('Raporu aç'),
      url: input.result.reportUrl,
    });
  if (input.phase === 'working' || input.phase === 'queued' || input.phase === 'waiting')
    buttons.push({
      type: 'button',
      action_id: ACTION.stop,
      text: plain('Durdur'),
      style: 'danger',
      value: input.conversationId,
    });
  return {
    // K-469: the notification's text goes the way of the blocks: masked and escaped (`line`).
    text: `${line(input.title, 150)}: ${PHASE_TEXT[input.phase]}`,
    blocks: [section(lines.join('\n')), ...actions(buttons)],
  };
}

/* -------------------------------------------------------------------- question */

type Item = AgentQuestion['questions'][number];

/**
 * May this question be answered from Slack? Only plain ones. A secret value (a password, a code)
 * is never typed into Slack; an environment or save approval is decided on Studio's own card,
 * where what is being approved is shown in full.
 */
export const answerableInSlack = (question: AgentQuestion): boolean =>
  question.questions.length > 0 &&
  question.questions.every(
    (item) => item.kind === 'text' && item.approval === undefined && item.environment === undefined,
  );

const value = (data: Record<string, unknown>): string => JSON.stringify(data);

export function questionMessage(
  question: AgentQuestion,
  links: { studioUrl: string | null },
): SlackMessage {
  const items = question.questions;
  const single = items.length === 1 ? items[0]! : null;
  const head =
    single !== null
      ? `*Soru*\n${line(single.text, 600)}`
      : `*${items.length} soru*\n${items.map((item, n) => `${n + 1}. ${line(item.text, 400)}`).join('\n')}`;
  // K-469: what a phone's notification shows is the agent's text too: masked and escaped.
  const text = single !== null ? line(single.text, 200) : `${items.length} soru`;

  if (!answerableInSlack(question)) {
    const secret = items.some((item) => item.kind === 'secret');
    return {
      text,
      blocks: [
        section(
          `${head}\n_${
            secret
              ? "Gizli bilgi Slack'e yazılmaz. Yanıtı Studio'da ver."
              : "Bu soru Studio'da yanıtlanır."
          }_`,
        ),
        ...actions(linkButtons("Studio'da yanıtla", links.studioUrl)),
      ],
    };
  }

  const elements: Block[] = [];
  if (single !== null && !single.multiple && single.options.length > 0) {
    const option = (n: number): string => value({ q: question.id, o: n });
    if (single.options.length <= OPTION_BUTTONS_MAX)
      single.options.forEach((text, n) =>
        elements.push({
          type: 'button',
          action_id: `${ACTION.answer}${n}`,
          text: plain(optionLabel(text)),
          value: option(n),
        }),
      );
    else
      elements.push({
        type: 'static_select',
        action_id: ACTION.pick,
        placeholder: plain('Bir seçenek seç', 150),
        options: single.options.map((text, n) => ({
          text: plain(optionLabel(text)),
          value: option(n),
        })),
      });
  }
  elements.push({
    type: 'button',
    action_id: ACTION.write,
    text: plain(single !== null && !single.multiple ? 'Yanıt yaz' : 'Yanıtla'),
    value: value({ q: question.id }),
  });
  return { text, blocks: [section(head), { type: 'actions', elements }] };
}

/** The same message once the question is closed: no buttons, and what became of it. */
export function closedQuestionMessage(
  question: AgentQuestion,
  status: 'answered' | 'dismissed',
): SlackMessage {
  const items = question.questions;
  const head =
    items.length === 1
      ? line(items[0]!.text, 600)
      : items.map((item, n) => `${n + 1}. ${line(item.text, 400)}`).join('\n');
  const word = status === 'answered' ? 'Yanıtlandı' : 'Kapatıldı';
  return { text: word, blocks: [section(`*${word}*\n${head}`)] };
}

/**
 * The window "Yanıt yaz" opens. A one-item question gets one free text field; of several items
 * each gets a field of its own (a list where the item has options).
 */
export function answerView(question: AgentQuestion): Record<string, unknown> {
  const single = question.questions.length === 1;
  return {
    type: 'modal',
    callback_id: ANSWER_VIEW,
    private_metadata: value({ q: question.id }),
    title: plain('Yanıt yaz', 24),
    submit: plain('Gönder', 24),
    close: plain('Vazgeç', 24),
    blocks: question.questions.map((item, n) => ({
      type: 'input',
      block_id: `i${n}`,
      label: plain(optionLabel(item.text) || 'Yanıt', 2000),
      element: inputOf(item, single),
    })),
  };
}

function inputOf(item: Item, single: boolean): Block {
  const listed = item.options.length > 0 && (!single || item.multiple);
  if (!listed)
    return { type: 'plain_text_input', action_id: INPUT_ACTION, multiline: true, max_length: 3000 };
  return {
    type: item.multiple ? 'multi_static_select' : 'static_select',
    action_id: INPUT_ACTION,
    placeholder: plain('Seç', 150),
    options: item.options.map((text, n) => ({ text: plain(optionLabel(text)), value: String(n) })),
  };
}

export type SlackAnswer = { id: string; value: string; values?: string[] };

/** What the window's fields say, as Studio's answers. Null: a field is empty or does not fit. */
export function answersOfView(question: AgentQuestion, values: unknown): SlackAnswer[] | null {
  const state = (values ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  const answers: SlackAnswer[] = [];
  for (const [n, item] of question.questions.entries()) {
    const field = state[`i${n}`]?.[INPUT_ACTION];
    if (field === undefined) return null;
    const picked = (option: unknown): string | null => {
      const raw = (option as { value?: unknown } | null | undefined)?.value;
      const label = typeof raw === 'string' ? item.options[Number(raw)] : undefined;
      return label ?? null;
    };
    if (Array.isArray(field.selected_options)) {
      const labels = field.selected_options.map(picked);
      if (labels.length === 0 || labels.some((label) => label === null)) return null;
      answers.push({ id: item.id, value: '', values: labels as string[] });
    } else if (field.selected_option !== undefined && field.selected_option !== null) {
      const label = picked(field.selected_option);
      if (label === null) return null;
      answers.push({ id: item.id, value: label });
    } else {
      const text = typeof field.value === 'string' ? field.value.trim() : '';
      if (text === '') return null;
      answers.push({ id: item.id, value: text.slice(0, 4000) });
    }
  }
  return answers;
}

/** The answer a pressed option stands for; null when the question has no such option. */
export function answerOfOption(question: AgentQuestion, option: unknown): SlackAnswer[] | null {
  const item = question.questions.length === 1 ? question.questions[0]! : null;
  const label = item !== null && typeof option === 'number' ? item.options[option] : undefined;
  return item !== null && label !== undefined ? [{ id: item.id, value: label }] : null;
}

/* ---------------------------------------------------------------------- result */

export interface ResultInput {
  /** The exported (re-masked) report of the run. */
  report: Pick<RunReport, 'run' | 'verdict' | 'counts' | 'cases' | 'technical'>;
  /**
   * K-453: what the whole request came to, when that is not what this run came to: another run of
   * it failed, or a part of it was never tested.
   */
  request?: { label: string; reason: string | null } | null;
  /** The agent's last words (Markdown); null when there are none. */
  agentText: string | null;
  reportUrl: string | null;
  /** Studio's own address: the only one a labelled link of the agent's words may lead to. */
  studioOrigin?: string | null | undefined;
}

/** "5 test: 3 geçti, 1 başarısız, 1 ürüne sorulacak." */
export function countsLine(report: Pick<RunReport, 'cases' | 'counts'>): string {
  if (report.counts.total === 0) return 'Koşuda test yok.';
  const parts = countReportStatuses(report.cases).map(
    ({ status, count }) => `${count} ${lower(STATUS_LABEL[status])}`,
  );
  return `${report.counts.total} test: ${parts.join(', ')}.`;
}

/** The verdict as the report words it. */
export const verdictLabel = (report: ResultInput['report']): string =>
  reportPartialPass(report) ? PARTIAL_PASS_LABEL : report.verdict.label;

/** What the whole request came to, when that is not what this run came to (K-453). */
const wholeOf = (request: NonNullable<ResultInput['request']>): string =>
  `İsteğin bütünü: ${request.label}`;
const wholeLine = (request: NonNullable<ResultInput['request']>): string =>
  `*${escape(wholeOf(request))}.* ${line(request.reason ?? '', 300)}`.trim();

/**
 * K-469: what the whole request came to, said by itself: a task graph went on after the last
 * result was written, and that message could not know it yet.
 */
export function wholeMessage(request: NonNullable<ResultInput['request']>): SlackMessage {
  const reason = line(request.reason ?? '', 300);
  return {
    text: `${escape(wholeOf(request))}${reason !== '' ? `. ${reason}` : ''}`,
    blocks: [section(wholeLine(request))],
  };
}

/** The run's one closing message: the verdict, the numbers, what did not pass, the report. */
export function resultMessage(input: ResultInput): SlackMessage {
  const { report } = input;
  const label = verdictLabel(report);
  const open = report.cases.filter(inFailureSummary);
  const named = open.slice(0, RESULT_CASES_MAX).map((item) => {
    const about = item.summary ?? item.resultReason ?? item.productQuestion ?? '';
    const status = lower(STATUS_LABEL[item.result === 'failed' ? 'failed' : 'question']);
    return `• ${line(item.title, 150)} (${status})${about.trim() !== '' ? `: ${line(firstSentence(about), 220)}` : ''}`;
  });
  if (open.length > named.length) named.push(`ve ${open.length - named.length} test daha.`);
  const [why] = report.verdict.reasons;
  const reason =
    !report.technical.endedNormally && report.technical.reason !== null
      ? `\n${line(report.technical.reason, 300)}`
      : // K-388: nothing was measured, the agent gave the result. Said wherever it is shown.
        why?.code === 'agent_pass_unmeasured'
        ? `\n${line(why.message, 300)}`
        : '';
  const blocks: Block[] = [
    section(`*${escape(label)}* · ${line(report.run.title, 200)}\n${countsLine(report)}${reason}`),
  ];
  const { request = null } = input;
  const whole = request === null ? null : wholeOf(request);
  if (request !== null) blocks.push(section(wholeLine(request)));
  if (named.length > 0) blocks.push(section(named.join('\n')));
  const words =
    input.agentText === null ? '' : toMrkdwn(input.agentText, 1500, input.studioOrigin ?? null);
  if (words !== '') blocks.push(section(words));
  blocks.push(...actions(linkButtons('Raporu aç', input.reportUrl)));
  const title = line(report.run.title, 150);
  // The notification's text: a phone shows only this.
  return { text: whole === null ? `${label}: ${title}` : `${whole} · ${title}: ${label}`, blocks };
}

/**
 * K-439: the closing message of a run whose report could not be made. The thread must not end on
 * "Bitti" with no result: one sentence, the agent's words, and the way to Studio.
 */
export function resultMissingMessage(input: {
  title: string;
  agentText: string | null;
  studioUrl: string | null;
  studioOrigin: string | null;
}): SlackMessage {
  const blocks: Block[] = [
    section(`*Koşu bitti* · ${line(input.title, 200)}
${SENTENCE.reportMissing}`),
  ];
  const words = input.agentText === null ? '' : toMrkdwn(input.agentText, 1500, input.studioOrigin);
  if (words !== '') blocks.push(section(words));
  blocks.push(...actions(linkButtons("Studio'da aç", input.studioUrl)));
  return { text: `Koşu bitti: ${line(input.title, 150)}`, blocks };
}

/**
 * K-438 (O3): the thread's channel is shared with another company now. Said once, instead of
 * everything that would carry content (a status, a question, a result, the agent's words).
 */
export function sharedNoticeMessage(studioUrl: string | null): SlackMessage {
  const text = "Bu kanal artık başka bir şirketle paylaşılıyor. Devamı Studio'da.";
  return { text, blocks: [section(text), ...actions(linkButtons("Studio'da aç", studioUrl))] };
}

/** A conversation's answer without a run: only what the agent said. */
export function answerMessage(
  agentText: string,
  studioOrigin: string | null = null,
): SlackMessage | null {
  const words = toMrkdwn(agentText, 2800, studioOrigin);
  return words === '' ? null : { text: clip(words, 300), blocks: [section(words)] };
}

const firstSentence = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  const end = flat.search(/[.!?](\s|$)/);
  return end === -1 ? flat : flat.slice(0, end + 1);
};

/* ------------------------------------------------------------------- sentences */

export const HELP_TEXT = [
  'Bana bir iş yaz, senin adına test edeyim. İki örnek:',
  '• `@JARQA Studio PROJE-123 işini test et`',
  '• `@JARQA Studio test ortamında üye girişini dene`',
  'İlerlemeyi, sorularımı ve sonucu bu başlıkta yazarım.',
].join('\n');

export const SENTENCE = {
  notOwner: (ownerId: string): string =>
    `Bu başlığı <@${ownerId}> açtı ve buraya yalnız o yazabilir. Kendi işin için kanala yeni bir ileti yazıp beni an.`,
  notYourQuestion: 'Bu soruyu yalnız başlığı açan kişi yanıtlayabilir.',
  notYourRun: 'Bu işi yalnız başlığı açan kişi durdurabilir.',
  unknownPerson: (studioUrl: string | null): string =>
    `Seni Studio'da tanımıyorum. Önce Studio'ya bir kez giriş yap${studioUrl !== null ? `: ${studioUrl}` : '.'} Slack'teki e-posta adresin Studio'daki ile aynı olmalı.`,
  /** K-457: known, but not here themselves for 90 days. */
  signInAgain: (studioUrl: string | null): string =>
    `Senin adına iş başlatabilmem için Studio'ya son 90 gün içinde kendin girmiş olman gerekiyor. Bir kez giriş yap ve yeniden yaz${studioUrl !== null ? `: ${studioUrl}` : '.'}`,
  notAllowed:
    "Bu Studio'yu Slack'ten kullanma iznin yok. Studio'nun sahibi seni Bağlantılar sayfasındaki Slack listesine ekleyebilir.",
  foreign: 'Beni yalnız bu Slack çalışma alanının üyeleri kullanabilir.',
  noEmail:
    'Slack profilindeki e-posta adresini okuyamadım. Profilinde e-posta olduğunu denetle ve yeniden dene.',
  slackAway:
    'Slack şu an yanıt vermedi, bu yüzden kim olduğunu okuyamadım. Biraz sonra yeniden yaz.',
  /** K-438 (O3): why nothing starts in this channel. Seen by the asker only. */
  sharedChannel:
    'Bu kanal başka bir şirketle paylaşılıyor, bu yüzden burada iş başlatmam. Şirket içi bir kanalda ya da bana doğrudan mesajla yaz.',
  audienceAway:
    'Slack şu an yanıt vermedi, bu yüzden bu kanalın kimlerle paylaşıldığını okuyamadım. Biraz sonra yeniden yaz.',
  audienceNoScope:
    'Bu kanalın kimlerle paylaşıldığını okuma iznim yok, bu yüzden burada iş başlatmam. Bana doğrudan mesajla yaz. Studio yöneticisi Slack uygulamasını güncel bildirimle yeniden kurmalı.',
  audienceUnreadable:
    'Bu kanalın kimlerle paylaşıldığını okuyamadım, bu yüzden burada iş başlatmam. Bana doğrudan mesajla yaz.',
  reportMissing: "Rapor şu an hazırlanamadı. Sonuç Studio'da.",
  busy: "Bu sohbette süren bir yanıt var. Bitmesini bekle ya da Durdur'a bas.",
  closedQuestion: 'Bu soru artık açık değil.',
  emptyAnswer: 'Yanıt boş olamaz. Yeniden dene.',
  nothingToStop: 'Durdurulacak süren bir iş yok.',
  failed: (reason: string | null): string =>
    reason !== null
      ? line(reason, 400)
      : "İş başlatılamadı. Biraz sonra yeniden dene ya da Studio'dan başlat.",
  answerFailed: (reason: string): string => `Yanıt tamamlanamadı: ${line(reason, 400)}`,
} as const;
