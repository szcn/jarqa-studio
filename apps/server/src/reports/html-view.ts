/**
 * K-386: the reader's part of the exported report: result bars per platform, the run's facts,
 * filters, the tests grouped by platform and the failure summary. The complete technical record
 * follows it (`html.ts`). Which status, group and box a test gets is shared with the report
 * screen (`report-view.ts` in the contracts).
 *
 * No script: a test opens as `details`, a filter is a radio button before `<main>` that hides rows
 * with a sibling selector, a picture grows with the checkbox beside it. A browser that does not
 * know `::details-content` cannot open a closed group from a filter: there the group is opened by
 * hand and "Hepsini aç" is not offered.
 */
import {
  agentResultBeside,
  countReportStatuses,
  groupByPlatform,
  inFailureSummary,
  reportCaseBoxes,
  reportCaseLine,
  reportCaseStatus,
  reportPartialPass,
  reportPlatformFacts,
  reportScreenshots,
  reportTestTypes,
  screenshotCaption,
  TestType,
  runSourceLines,
  runSourceNoteLines,
  runSourceSummary,
} from '@studio/contracts';
import type {
  ReportCase,
  ReportCaseBox,
  ReportCaseStatus,
  ReportEvidence,
  ReportPlatformGroup,
  RunReport,
  RunSource,
  RunSourceNote,
} from '@studio/contracts';
import { esc } from './html-escape.ts';
import { imageSize } from './image-size.ts';
import {
  EXPORT_LABEL,
  formatDuration,
  formatWhen,
  PLATFORM_LABEL,
  RESULT_LABEL,
  STATUS_LABEL,
  T,
  testTypeLabel,
} from './strings.ts';

/** Screenshot bytes the caller read for the evidence marked `embedded`. */
export type EmbeddedImages = ReadonlyMap<
  string,
  { mediaType: 'image/png' | 'image/jpeg'; base64: string }
>;

/** A person's sentence: names the agent wrote in backticks are shown as code. */
const prose = (text: string): string =>
  esc(text).replace(/&#96;(.+?)&#96;/g, (_, code: string) => `<code>${code}</code>`);

/** The picture itself, once per file; null: it is not in the export (the reason is said instead). */
function imageHtml(item: ReportEvidence, images: EmbeddedImages): string | null {
  const image = images.get(item.id);
  return item.export === 'embedded' && image && /^[A-Za-z0-9+/=]*$/.test(image.base64)
    ? `<img alt="${esc(item.title)}" src="data:${image.mediaType};base64,${image.base64}">`
    : null;
}

export const omittedText = (item: ReportEvidence): string =>
  item.export === 'embedded' ? EXPORT_LABEL.omitted_missing : EXPORT_LABEL[item.export];

export const VIEW_CSS = `
:root{color-scheme:light dark;--bg:#f7f6f3;--card:#fff;--ink:#1a1a1a;--mut:#696969;--line:#e9e7e2;--soft:#f3f1ed;--sh:0 1px 2px rgba(30,25,15,.04),0 8px 28px rgba(30,25,15,.05);--ok:#1f6fb2;--okbg:#e8f3fb;--red:#b0001f;--redbg:#fdecef;--amb:#9a4a07;--ambbg:#fdf0e1;--vio:#5b3fa8;--viobg:#efeafb;--grey:#8b8881;--skip:#c4c4c4}
@media(prefers-color-scheme:dark){:root{--bg:#111214;--card:#1b1c1f;--ink:#f1f1f1;--mut:#a8a8a8;--line:#2d2e33;--soft:#25262a;--sh:none;--ok:#6db3e8;--okbg:#152838;--red:#ff7a8c;--redbg:#3a1820;--amb:#f0a04b;--ambbg:#33240f;--vio:#b8a4f0;--viobg:#261f3b;--grey:#7f8087;--skip:#4a4b50}}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
main{max-width:1360px;margin:0 auto;padding:0 max(18px,3vw) 60px}
h1,h2,h3,h4,p,ul,ol,dl,dd,figure{margin:0}
h1,h2,h3{text-wrap:balance}
summary{cursor:pointer;list-style:none}
summary::-webkit-details-marker{display:none}
summary:focus-visible{outline:3px solid var(--ok);outline-offset:-3px}
label{cursor:pointer}
.f,.zoom{position:fixed;top:0;left:0;width:1px;height:1px;margin:0;opacity:0;pointer-events:none}
.zoom{position:absolute}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.muted{color:var(--mut)}
.kart{background:var(--card);border:1px solid var(--line);border-radius:18px;box-shadow:var(--sh)}
.ust{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:8px 14px;min-height:66px;margin:0 calc(-1*max(18px,3vw));padding:0 max(18px,3vw);background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(14px)}
.ust>strong{font-weight:800}
.chip{padding:1px 9px;border:1px solid var(--line);border-radius:7px;background:var(--card);font-size:13px;font-weight:700;white-space:nowrap}
.btn,.ozet>summary{display:inline-flex;align-items:center;min-height:40px;padding:0 16px;border:1px solid var(--line);border-radius:12px;background:var(--card);font-weight:800;font-size:14px;white-space:nowrap}
.ozet{position:relative;margin-left:auto}
.ozet>div{position:absolute;right:0;top:calc(100% + 8px);width:min(720px,calc(100vw - 36px));padding:16px 18px 18px;background:var(--card);border:1px solid var(--line);border-radius:14px;box-shadow:0 18px 48px rgba(0,0,0,.24)}
.ozet p{font-size:13px;color:var(--mut);margin-bottom:10px}
.ozet pre{max-height:min(62vh,640px);overflow:auto;margin:0;padding:14px 16px;border-radius:10px;background:var(--soft);font:13px/1.6 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;cursor:text}
.ortam{margin-top:26px;padding:14px 18px;border:1px solid var(--line);border-left:4px solid var(--amb);border-radius:14px;background:var(--ambbg);color:var(--ink);font-size:16px;font-weight:700}
.hero{padding:clamp(22px,3.4vw,34px);margin-top:26px}
.ortam+.hero{margin-top:14px}
.hero h1{font-size:clamp(26px,3.6vw,34px);line-height:1.2;font-weight:900;letter-spacing:-.02em}
.hero h1+p{margin-top:6px;color:var(--mut)}
.hero h1+p strong{color:var(--ink)}
.bars{display:grid;gap:10px;margin:22px 0 8px}
.bars>div{display:grid;grid-template-columns:92px minmax(0,1fr);gap:14px;align-items:center;font-size:15px;font-weight:700}
.bars.tek>div{grid-template-columns:minmax(0,1fr)}
.bar{display:flex;height:14px;border-radius:8px;overflow:hidden;background:var(--soft)}
.bar span{min-width:4px;background:var(--c)}
.leg{display:flex;flex-wrap:wrap;gap:2px 22px}
.leg>*{display:inline-flex;align-items:center;gap:8px;min-height:40px;color:var(--mut);font-weight:700;font-size:15px}
.leg>label:hover{color:var(--ink)}
.leg strong{color:var(--ink);font-weight:900}
.leg .renk{width:10px;height:10px;border-radius:3px;background:var(--c)}
.hero dl{display:flex;flex-wrap:wrap;gap:12px 34px;margin-top:16px;padding-top:18px;border-top:1px solid var(--line);font-size:15px}
.hero dt{color:var(--mut);font-size:13px;font-weight:700}
.hero dd{font-weight:800}
.hero dd span{display:block;font-weight:400;font-size:13px;color:var(--mut)}
h2{font-size:20px;font-weight:900;letter-spacing:-.01em;margin:38px 0 14px}
.suz{display:grid;gap:8px;margin-bottom:14px}
.suz div{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.suz .ad{width:68px;font-size:13px;font-weight:700;color:var(--mut)}
.pil{display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:0 16px;border:1px solid var(--line);border-radius:99px;background:var(--card);color:var(--mut);font-weight:800;font-size:14px}
.hepsi{display:none}
.liste,.rows{display:grid;grid-template-columns:minmax(0,1fr);gap:1px;background:var(--line);overflow:clip}
.grp,.bos{background:var(--card)}
.case{background:color-mix(in srgb,var(--soft) 45%,var(--card))}
.grp>summary{display:flex;align-items:center;gap:18px;min-height:62px;padding:10px 22px}
.grp>summary:hover,.case>summary:hover{background:var(--soft)}
.grp h3{flex:1;font-size:16px;font-weight:800;line-height:1.35}
.grp h3 span{margin-left:8px;font-size:14px;color:var(--red);white-space:nowrap}
.grp>summary>.muted{font-size:14px;font-weight:700;white-space:nowrap}
.grp>summary::after,.case>summary::after,.kayit>summary::after{content:"";flex:none;width:8px;height:8px;margin:-4px 4px 0 0;border:solid var(--mut);border-width:0 2px 2px 0;transform:rotate(45deg)}
.grp[open]>summary::after,.case[open]>summary::after,.kayit[open]>summary::after{transform:rotate(-135deg);margin-top:4px}
.rows{border-top:1px solid var(--line)}
.case>summary{display:flex;align-items:center;gap:14px;min-height:54px;padding:10px 22px}
.case .ad{flex:1;line-height:1.4}
.case .ad strong{font-weight:700;font-size:15px}
.case .ad .line{display:block;font-size:14px;line-height:1.45;color:var(--mut)}
.case[open]>summary .line{display:none}
.nk{flex:none;width:18px;height:18px;display:grid;place-items:center}
.nk::before{content:"";width:9px;height:9px;border-radius:50%;background:var(--c)}
.nk.passed::before{width:6px;height:11px;margin-top:-3px;border:solid var(--ok);border-width:0 2.4px 2.4px 0;border-radius:0;background:none;transform:rotate(45deg)}
.st{flex:none;font-weight:800;font-size:14px;color:var(--mut)}
.st.failed{color:var(--red)}.st.question,.st.inconclusive{color:var(--amb)}.st.error{color:var(--vio)}
.sure{flex:none;font-size:13px;color:var(--mut);font-variant-numeric:tabular-nums}
.passed{--c:var(--ok)}.failed{--c:var(--red)}.question{--c:var(--amb)}.inconclusive{--c:color-mix(in srgb,var(--amb) 55%,var(--card))}.blocked{--c:var(--grey)}.error{--c:var(--vio)}.skipped,.cancelled,.open{--c:var(--skip)}
.body{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr);gap:22px 30px;align-items:start;padding:12px 22px 22px}
.body.tek{grid-template-columns:minmax(0,1fr)}
.body h4{margin:0 0 8px;font-size:14px;font-weight:800}
.yol{list-style:none;margin:0;padding:0;counter-reset:n}
.yol li{counter-increment:n;position:relative;padding:3px 0 13px 40px;font-size:15px}
.yol li::before{content:counter(n);position:absolute;left:0;top:1px;width:27px;height:27px;display:grid;place-items:center;border:1px solid var(--line);border-radius:50%;background:var(--card);font-size:13px;font-weight:800}
.yol li:not(:last-child)::after{content:"";position:absolute;left:13px;top:31px;bottom:0;width:1px;background:var(--line)}
.kutu{display:grid;gap:12px}
.kutu>section{padding:14px 18px;border:1px solid var(--line);border-radius:14px;background:var(--card);font-size:15px}
.kutu>.son{border-color:transparent;background:var(--soft)}
.kutu>.son.passed{background:var(--okbg)}.kutu>.son.failed{background:var(--redbg)}.kutu>.son.question,.kutu>.son.inconclusive{background:var(--ambbg)}.kutu>.son.error{background:var(--viobg)}
.kutu p{font-weight:700;white-space:pre-line}
.kutu ul{display:grid;gap:6px;margin:0;padding:0;list-style:none}
.kutu p+ul{margin-top:8px}
.kutu li{position:relative;padding-left:16px;line-height:1.5}
.kutu li::before{content:"";position:absolute;left:2px;top:.62em;width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.45}
.kutu li:only-child{padding-left:0}.kutu li:only-child::before{display:none}
.kutu p+ul li:only-child{padding-left:16px}.kutu p+ul li:only-child::before{display:block}
.film{padding:0 22px 22px}
.film h4{margin:0 0 8px;font-size:14px;font-weight:800}
.film>div{display:flex;gap:12px;overflow-x:auto;padding:2px 2px 10px}
.film figure{position:relative;flex:0 0 min(100%,420px)}
.film.dar figure{flex-basis:clamp(146px,18vw,230px)}
.film:not(.dar) figure.yatay{flex-basis:min(88%,420px)}
.film figure>label{display:block;overflow:hidden;aspect-ratio:16/10;border:1px solid var(--line);border-radius:10px;background:var(--soft);cursor:zoom-in}
.film.dar figure>label{aspect-ratio:461/1000;border-radius:14px}
.film img{display:block;width:100%;height:100%;object-fit:cover;object-position:top}
.film figcaption{margin-top:8px;font-size:13px;line-height:1.4;color:var(--mut)}
.film .yok{display:grid;place-items:center;aspect-ratio:16/10;padding:12px;border:1px dashed var(--line);border-radius:10px;font-size:13px;text-align:center;color:var(--mut)}
.film.dar .yok{aspect-ratio:461/1000}
.film .zoom:focus-visible+label{outline:3px solid var(--ok);outline-offset:2px}
.film .zoom:checked+label{position:fixed;inset:0;z-index:50;display:grid;place-items:center;aspect-ratio:auto;padding:3vh 3vw;border:0;border-radius:0;background:color-mix(in srgb,var(--bg) 94%,transparent);cursor:zoom-out}
.film .zoom:checked+label img{width:auto;height:auto;max-width:94vw;max-height:94vh;object-fit:contain;border:1px solid var(--line);border-radius:14px;box-shadow:var(--sh)}
.film .zoom:checked+label::after{content:"×";position:absolute;top:12px;right:20px;font-size:32px;line-height:1}
.alt{display:flex;flex-wrap:wrap;gap:4px 18px;padding:0 22px 22px;font-size:13px;color:var(--mut)}
.etk{display:inline-block;margin-left:6px;padding:0 8px;border:1px solid var(--line);border-radius:7px;font-size:12px;font-weight:700;color:var(--mut);background:var(--card)}
.bos{display:none;padding:26px 22px;color:var(--mut)}
.kay{padding:18px 22px}.kay p{margin:0 0 10px;font-size:14px}.kay .kaynot{font-weight:700;color:var(--amb)}.kay .kaynot:last-child{margin-bottom:0}
.kay ul{display:grid;gap:0;margin:0;padding:0;list-style:none}
.kay li{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 14px;padding:9px 0;border-top:1px solid var(--line);font-size:15px}
.kay li strong{overflow-wrap:anywhere}.kay li span{font-size:13px}
.kay .oku{margin-left:auto;font-weight:700;color:var(--ok)}.kay .okunmadi{margin-left:auto;font-weight:700;color:var(--amb)}.kay .atlandi{margin-left:auto;color:var(--mut)}
.dip{margin-top:28px;font-size:14px;color:var(--mut)}
@supports selector(::details-content){.hepsi{display:inline-flex}}
.hepsi .kapat{display:none}
#ac:checked~main .hepsi .ac{display:none}
#ac:checked~main .hepsi .kapat{display:inline}
@media(max-width:720px){.ozet{position:static}.ozet>div{left:18px;right:18px;top:100%;width:auto}.leg>*{min-height:32px}.pil{min-height:36px;padding:0 13px}.suz div{gap:6px}.body{grid-template-columns:minmax(0,1fr)}.bars>div{grid-template-columns:74px minmax(0,1fr)}.suz .ad{width:100%}.grp>summary,.case>summary{padding-left:16px;padding-right:16px}.body,.film,.alt{padding-left:16px;padding-right:16px}}
@media print{:root{--sh:none}.ust{position:static;background:none}.ozet,.suz,.f{display:none}.grp::details-content,.case::details-content{content-visibility:visible}.grp>summary::after,.case>summary::after{display:none}.case{break-inside:avoid}.film>div{flex-wrap:wrap;overflow:visible}}
`;

/** Filter values are ids and attribute values: a type's own slug, or a word no slug can be. */
const NONE = '_yok';
const OTHER = '_oteki';
/** Types with a filter of their own; the agent may write any number of them. */
const TYPES_MAX = 6;

interface Filter {
  /** Radio group and id prefix. */
  name: 's' | 'p' | 't';
  label: string;
  attribute: 'data-status' | 'data-platform' | 'data-type';
  options: { key: string; label: string; count: number }[];
  keyOf(item: ReportCase): string;
}

type StatusLabels = Readonly<Record<ReportCaseStatus, string>>;

/** K-430: while the run is still going, a test without a result is unfinished, not left open. */
const LIVE_STATUS_LABEL: StatusLabels = { ...STATUS_LABEL, open: T.openLive };

const countText = (
  counts: readonly { status: ReportCaseStatus; count: number }[],
  labels: StatusLabels,
): string =>
  counts
    .map((item) => `${item.count} ${labels[item.status].toLocaleLowerCase('tr-TR')}`)
    .join(', ');

const platformLabel = (group: Pick<ReportPlatformGroup<ReportCase>, 'platform'>): string =>
  group.platform === null ? T.platformUnknown : PLATFORM_LABEL[group.platform];

const barHtml = (
  label: string,
  group: ReportPlatformGroup<ReportCase>,
  labels: StatusLabels,
): string =>
  `<div class="bar" role="img" aria-label="${esc(`${label}: ${countText(group.counts, labels)}`)}">${group.counts
    .map(
      (item) =>
        `<span class="${item.status}" style="flex:${item.count}" title="${esc(
          `${labels[item.status]} ${item.count} / ${group.cases.length}`,
        )}"></span>`,
    )
    .join('')}</div>`;

const BOX_TITLE: Record<ReportCaseBox['kind'], string> = {
  question: T.questionTitle,
  actual: T.actual,
  reason: T.reason,
  expected: T.expected,
};

function boxHtml(box: ReportCaseBox, status: ReportCaseStatus): string {
  const title =
    box.kind === 'reason' && ['skipped', 'blocked', 'cancelled'].includes(status)
      ? T.whyNotRun
      : BOX_TITLE[box.kind];
  return `<section class="${box.kind === 'expected' ? 'istenen' : `son ${status}`}"><h4>${esc(title)}</h4>${
    box.lead === null ? '' : `<p>${prose(box.lead)}</p>`
  }${
    box.points.length === 0
      ? ''
      : `<ul>${box.points.map((point) => `<li>${prose(point)}</li>`).join('')}</ul>`
  }</section>`;
}

/** Wider than tall, by the embedded file's own header; false when it cannot be read. */
function isLandscape(item: ReportEvidence, images: EmbeddedImages): boolean {
  const image = images.get(item.id);
  if (image === undefined) return false;
  const size = imageSize(Buffer.from(image.base64, 'base64'));
  return size !== null && size.width > size.height;
}

/**
 * `narrow`: phone screens are tall; everything else is shown wide. A wide picture (`yatay`)
 * leaves room for the edge of the next one, so that a second picture is noticed on a phone.
 */
function filmHtml(
  shots: readonly ReportEvidence[],
  images: EmbeddedImages,
  narrow: boolean,
  title: string = T.screenshots,
): string {
  if (shots.length === 0) return '';
  return `<div class="film${narrow ? ' dar' : ''}"><h4>${esc(title)}</h4><div>${shots
    .map((item, index) => {
      const image = imageHtml(item, images);
      const caption = screenshotCaption(item.title) ?? T.screenshotN(index + 1);
      const id = `g-${esc(item.id)}`;
      const wide = !narrow && image !== null && isLandscape(item, images);
      return `<figure${wide ? ' class="yatay"' : ''}>${
        image === null
          ? `<div class="yok">${esc(omittedText(item))}</div>`
          : `<input class="zoom" type="checkbox" id="${id}" aria-label="${esc(T.enlarge(caption))}"><label for="${id}">${image}</label>`
      }<figcaption>${esc(caption)}</figcaption></figure>`;
    })
    .join('')}</div></div>`;
}

function caseHtml(
  item: ReportCase,
  report: RunReport,
  images: EmbeddedImages,
  type: string,
  labels: StatusLabels,
): string {
  const status = reportCaseStatus(item);
  const line = reportCaseLine(item);
  const tags = item.tags ?? [];
  const steps = item.steps ?? [];
  const boxes = reportCaseBoxes(item);
  const phone = item.platform !== undefined && !['web', 'api'].includes(item.platform);
  const facts = [
    ...(item.testType !== undefined ? [testTypeLabel(item.testType)] : []),
    ...(item.durationMs !== null ? [`${T.duration} ${formatDuration(item.durationMs)}`] : []),
    ...(item.requirement ? [`${T.basis}: ${item.requirement}`] : []),
    ...(item.retracted ? [T.retracted] : []),
  ];
  return `<details class="case" data-case="${esc(item.id)}" data-result="${esc(item.result ?? 'open')}" data-status="${status}" data-platform="${esc(item.platform ?? NONE)}" data-type="${esc(type)}"${tags.length > 0 ? ` data-tags="${esc(tags.join(' '))}"` : ''}>
<summary><span class="nk ${status}"></span><span class="ad"><strong>${esc(item.title)}</strong>${tags
    .map((tag) => ` <span class="etk">${esc(tag === 'security' ? T.tagSecurity : tag)}</span>`)
    .join('')}${line === '' ? '' : `<span class="line">${prose(line)}</span>`}</span>${
    status === 'passed'
      ? `<span class="vh">${esc(STATUS_LABEL.passed)}</span><span class="sure">${item.durationMs === null ? '' : esc(formatDuration(item.durationMs))}</span>`
      : `<span class="st ${status}">${esc(labels[status])}</span>`
  }</summary>
<div class="body${steps.length === 0 || boxes.length === 0 ? ' tek' : ''}">${
    steps.length === 0
      ? ''
      : `<div><h4>${esc(T.whatWasDone)}</h4><ol class="yol">${steps.map((step) => `<li>${prose(step)}</li>`).join('')}</ol></div>`
  }${boxes.length === 0 ? '' : `<div class="kutu">${boxes.map((box) => boxHtml(box, status)).join('')}</div>`}</div>
${filmHtml(reportScreenshots(report.evidence, item.id), images, phone)}${
    facts.length === 0
      ? ''
      : `<p class="alt">${facts.map((fact) => `<span>${esc(fact)}</span>`).join('')}</p>`
  }
</details>`;
}

function filtersOf(
  cases: readonly ReportCase[],
  groups: readonly ReportPlatformGroup<ReportCase>[],
  labels: StatusLabels,
): { status: Filter; platform: Filter; type: Filter } {
  const own = new Map(
    reportTestTypes(cases)
      .filter((item) => TestType.safeParse(item.type).success)
      .slice(0, TYPES_MAX)
      .map((item) => [item.type, testTypeLabel(item.type)]),
  );
  const typeOf = (item: ReportCase): string =>
    item.testType === undefined ? NONE : own.has(item.testType) ? item.testType : OTHER;
  const typeLabels = new Map([...own, [OTHER, T.typeOther], [NONE, T.typeUnknown]]);
  return {
    status: {
      name: 's',
      label: T.result,
      attribute: 'data-status',
      options: countReportStatuses(cases).map((item) => ({
        key: item.status,
        label: labels[item.status],
        count: item.count,
      })),
      keyOf: reportCaseStatus,
    },
    platform: {
      name: 'p',
      label: T.platform,
      attribute: 'data-platform',
      options: groups.map((group) => ({
        key: group.platform ?? NONE,
        label: platformLabel(group),
        count: group.cases.length,
      })),
      keyOf: (item) => item.platform ?? NONE,
    },
    type: {
      name: 't',
      label: T.testType,
      attribute: 'data-type',
      options: [...typeLabels]
        .map(([key, label]) => ({
          key,
          label,
          count: cases.filter((item) => typeOf(item) === key).length,
        }))
        .filter((option) => option.count > 0),
      keyOf: typeOf,
    },
  };
}

type Choice = { filter: Filter; key: string }[];

/** Every choice the filters allow; a filter left at "Tümü" is not in it. */
const choicesOf = (filters: readonly Filter[]): Choice[] =>
  filters.reduce<Choice[]>(
    (all, filter) =>
      all.flatMap((choice) => [
        choice,
        ...filter.options.map(({ key }) => [...choice, { filter, key }]),
      ]),
    [[]],
  );

/**
 * The rules behind the radio buttons. A row is hidden by the result and by the type on their own,
 * a group by the platform. A group left without a row, and the "no such test" line, depend on the
 * choices together: which ones leave nothing is known here, so only those are written out.
 */
function filterCss(
  filters: readonly Filter[],
  cases: readonly ReportCase[],
  single: boolean,
  /** K-396: the lone group starts closed; "Hepsini aç" has to open it as well as its tests. */
  singleClosed: boolean,
): string {
  const id = (filter: Filter, key: string): string => `#${filter.name}-${key}`;
  const chosen = (choice: Choice): string =>
    choice.map(({ filter, key }) => `${id(filter, key)}:checked~`).join('');
  const matching = (choice: Choice): ReportCase[] =>
    cases.filter((item) => choice.every(({ filter, key }) => filter.keyOf(item) === key));
  const rowFilters = filters.filter((filter) => filter.name !== 'p');
  const rules: string[] = [];

  for (const filter of filters)
    for (const key of ['hepsi', ...filter.options.map((option) => option.key)]) {
      const pill = `~main .pil[for="${filter.name}-${key}"]`;
      rules.push(
        `${id(filter, key)}:checked${pill}{border-color:var(--ink);color:var(--ink)}`,
        `${id(filter, key)}:focus-visible${pill}{outline:3px solid var(--ok);outline-offset:2px}`,
      );
      if (key !== 'hepsi')
        rules.push(
          `${id(filter, key)}:checked~main ${filter.name === 'p' ? '.grp' : '.case'}:not([${filter.attribute}="${key}"]){display:none}`,
        );
    }
  const groups = [...new Set(cases.map((item) => item.platform ?? NONE))];
  for (const choice of choicesOf(rowFilters)) {
    const left = new Set(matching(choice).map((item) => item.platform ?? NONE));
    const empty = groups.filter((group) => !left.has(group));
    if (empty.length > 0)
      rules.push(
        `${empty.map((group) => `${chosen(choice)}main .grp[data-platform="${group}"]`).join(',')}{display:none}`,
      );
  }
  const nothing = choicesOf(filters).filter((choice) => matching(choice).length === 0);
  if (nothing.length > 0)
    rules.push(`${nothing.map((choice) => `${chosen(choice)}main .bos`).join(',')}{display:block}`);

  // The number of tests in the heading is the group's, not the filter's.
  const idsOf = (list: readonly Filter[]): string[] =>
    list.flatMap((filter) => filter.options.map((option) => id(filter, option.key)));
  if (rowFilters.length > 0)
    rules.push(
      `:is(${idsOf(rowFilters).join(',')}):checked~main .grp>summary>.muted{visibility:hidden}`,
    );
  // A filter and "Hepsini aç" hold the groups open; where there is one group, "Hepsini aç" is for
  // its tests. What is held open has nothing to press.
  const held = (ids: readonly string[], what: string): string[] =>
    ids.length === 0
      ? []
      : [
          `:is(${ids.join(',')}):checked~main ${what}::details-content{content-visibility:visible}`,
          `:is(${ids.join(',')}):checked~main ${what}>summary{pointer-events:none}`,
          `:is(${ids.join(',')}):checked~main ${what}>summary::after{visibility:hidden}`,
        ];
  rules.push(
    '@supports selector(::details-content){',
    ...held([...idsOf(filters), ...(single && !singleClosed ? [] : ['#ac'])], '.grp'),
    ...(single ? held(['#ac'], '.case') : []),
    '}',
    '#ac:focus-visible~main .hepsi{outline:3px solid var(--ok);outline-offset:2px}',
  );
  return rules.join('\n');
}

export interface ReportView {
  css: string;
  /** Before `<main>`: the state of the filters. */
  controls: string;
  /** Inside `<main>`: everything above the technical record. */
  main: string;
}

/**
 * K-445: the sources the test looked at: name, kind and origin, read or why not. Above them, what
 * is to be said about an issue's sources as a whole (`notes`): the reading failed, was left
 * incomplete or was never asked for. With neither there is no section.
 */
function sourcesHtml(sources: readonly RunSource[], notes: readonly RunSourceNote[]): string {
  if (sources.length === 0 && notes.length === 0) return '';
  const noteLines = runSourceNoteLines(notes, sources)
    .map((note) => `<p class="kaynot" data-source-note="${note.state}">${esc(note.text)}</p>`)
    .join('');
  if (sources.length === 0)
    return `<h2 id="kaynaklar">${esc(T.sources)}</h2>
<div class="kart kay">${noteLines}</div>
`;
  return `<h2 id="kaynaklar">${esc(T.sources)}</h2>
<div class="kart kay">${noteLines}<p class="muted">${esc(T.sourcesNote)} · ${esc(runSourceSummary(sources))}</p><ul>${runSourceLines(
    sources,
  )
    .map(
      (line) =>
        `<li data-source="${line.read ? 'read' : line.leftOut ? 'left_out' : 'unreadable'}"><strong>${esc(line.name)}</strong><span class="muted">${esc(line.detail)}</span><span class="${line.read ? 'oku' : line.leftOut ? 'atlandi' : 'okunmadi'}">${esc(line.status)}</span></li>`,
    )
    .join('')}</ul></div>
`;
}

export function renderReportView(report: RunReport, images: EmbeddedImages): ReportView {
  const { run, snapshot, cases } = report;
  const live = !report.technical.final;
  const labels = live ? LIVE_STATUS_LABEL : STATUS_LABEL;
  const groups = groupByPlatform(cases);
  const { status, platform, type } = filtersOf(cases, groups, labels);
  // A choice between one value is none.
  const filters = [status, platform, type].filter((filter) => filter.options.length > 1);
  const single = groups.length === 1;
  const env = snapshot.environment;
  const duration = run.durationMs;

  const controls = [
    ...filters.map((filter) =>
      [{ key: 'hepsi', label: `${filter.label}: ${T.all}` }, ...filter.options]
        .map(
          (option, index) =>
            `<input class="f" type="radio" name="${filter.name}" id="${filter.name}-${esc(option.key)}"${index === 0 ? ' checked' : ''} aria-label="${esc(option.label)}">`,
        )
        .join(''),
    ),
    `<input class="f" type="checkbox" id="ac" aria-label="${esc(T.openAll)}">`,
  ].join('\n');

  const pills = filters.map(
    (filter) =>
      `<div role="group" aria-label="${esc(filter.label)}"><span class="ad">${esc(filter.label)}</span><label class="pil" for="${filter.name}-hepsi">${esc(T.all)} ${cases.length}</label>${filter.options
        .map(
          (option) =>
            `<label class="pil" for="${filter.name}-${esc(option.key)}">${esc(option.label)} ${option.count}</label>`,
        )
        .join('')}</div>`,
  );
  const openAll = `<label class="btn hepsi" for="ac"><span class="ac">${esc(T.openAll)}</span><span class="kapat">${esc(T.closeAll)}</span></label>`;
  const looseShots = reportScreenshots(report.evidence, null);
  const { verdict } = report;
  // K-390 (item 12): "Kısmen geçti" is the run's one name; the stored result is not put beside it.
  const byAgent = reportPartialPass(report) ? null : agentResultBeside(verdict);
  // K-396: one environment cause is said once, above everything else. A group made only of the
  // tests it kept from running starts closed (a test is closed anyway); it opens by hand.
  const issue = report.environmentIssue ?? null;
  const affected = new Set(issue?.caseIds ?? []);
  const onlyAffected = (group: ReportPlatformGroup<ReportCase>): boolean =>
    issue !== null && group.cases.every((item) => affected.has(item.id));

  const main = `<div class="ust"><strong>${esc(T.reportShort)}</strong>${
    run.jiraKey ? `<span class="chip">${esc(run.jiraKey)}</span>` : ''
  }${run.rerunOf !== null ? `<span class="chip">${esc(T.rerunChip)}</span>` : ''}${
    report.failureSummaryText === undefined || !cases.some(inFailureSummary)
      ? ''
      : `<details class="ozet"><summary>${esc(T.failureSummary)}</summary><div><p>${esc(T.failureSummaryHint)}</p><pre id="hata-ozeti">${esc(report.failureSummaryText)}</pre></div></details>`
  }</div>
${issue === null ? '' : `<p class="ortam" data-environment-issue="${esc(issue.code)}">${esc(issue.text)}</p>\n`}<div class="kart hero"><h1>${esc(run.title)}</h1>
<p><strong id="verdict" data-verdict="${esc(verdict.overall)}">${esc(verdict.label)}</strong> · ${esc(verdict.reasons.map((reason) => reason.message).join(' '))}${
    byAgent === null ? '' : ` · ${esc(T.agentResult)}: ${esc(RESULT_LABEL[byAgent])}`
  }</p>
${
  cases.length === 0
    ? ''
    : `<div class="bars${single && groups[0]!.platform === null ? ' tek' : ''}">${groups
        .map(
          (group) =>
            `<div>${single && group.platform === null ? '' : `<span>${esc(platformLabel(group))}</span>`}${barHtml(platformLabel(group), group, labels)}</div>`,
        )
        .join('')}</div>
<div class="leg">${status.options
        .map((item) => {
          const text = `<span class="renk ${item.key}"></span><span><strong>${item.count}</strong> ${esc(item.label.toLocaleLowerCase('tr-TR'))}</span>`;
          return filters.includes(status)
            ? `<label for="s-${item.key}">${text}</label>`
            : `<span>${text}</span>`;
        })
        .join('')}</div>`
}
<dl><div><dt>${esc(T.environmentShort)}</dt><dd>${esc(env.name)}<span>${esc(env.baseUrl)}</span></dd></div>${reportPlatformFacts(
    run,
    (platform) => PLATFORM_LABEL[platform],
  )
    .map((item) => `<div><dt>${esc(item.label)}</dt><dd>${esc(item.text)}</dd></div>`)
    .join(
      '',
    )}<div><dt>${esc(T.date)}</dt><dd>${esc(formatWhen(run.startedAt ?? run.createdAt))}</dd></div>${
    duration === null
      ? ''
      : `<div><dt>${esc(T.duration)}</dt><dd>${esc(formatDuration(duration))}</dd></div>`
  }</dl></div>
<h2>${esc(T.tests)}</h2>
${
  cases.length === 0
    ? `<p class="muted">${esc(live ? T.noTestsLive : T.noTests)}</p>`
    : `<div class="suz">${pills.slice(0, -1).join('')}<div>${pills.at(-1) ?? ''}${openAll}</div></div>
<div class="kart liste">${groups
        .map((group) => {
          const failed = group.counts.find((item) => item.status === 'failed')?.count ?? 0;
          return `<details class="grp" data-platform="${esc(group.platform ?? NONE)}"${single && !onlyAffected(group) ? ' open' : ''}><summary><h3>${esc(single && group.platform === null ? T.allTests : platformLabel(group))}${
            failed > 0
              ? ` <span>${esc(`${failed} ${STATUS_LABEL.failed.toLocaleLowerCase('tr-TR')}`)}</span>`
              : ''
          }</h3><span class="muted">${esc(T.testCount(group.cases.length))}</span></summary>
<div class="rows">${group.cases.map((item) => caseHtml(item, report, images, type.keyOf(item), labels)).join('\n')}</div></details>`;
        })
        .join('\n')}<p class="bos">${esc(T.noMatch)}</p></div>`
}
${sourcesHtml(run.sources ?? [], run.sourceNotes ?? [])}${
    looseShots.length === 0
      ? ''
      : `<h2>${esc(T.looseShots)}</h2><div class="kart" style="padding-top:22px">${filmHtml(looseShots, images, false, T.looseShotsNote)}</div>`
  }`;

  return {
    css: `${VIEW_CSS}${filterCss(filters, cases, single, single && onlyAffected(groups[0]!))}\n`,
    controls,
    main,
  };
}
