/**
 * The exported report as ONE self-contained HTML file (`docs/REPORTS.md`, "HTML dışa aktarım").
 * No script, no external request, inline CSS only, a strict CSP. Every value that comes from a
 * run goes through `esc`; addresses are written as text and never become a link (the file has no
 * `href` at all). The report given here is already sanitised (`sanitizeDeep`).
 *
 * K-386: the reader's part comes first (`html-view.ts`); what follows here is the complete
 * technical record, closed until it is asked for.
 */
import {
  appBuildWarningText,
  reportPartialPass,
  runSourceLines,
  runSourceNoteLines,
  runSourceSummary,
} from '@studio/contracts';
import type { ReportCase, ReportEvidence, ReportExchange, RunReport } from '@studio/contracts';
import { BRAND_CSS, brandHeaderHtml } from './html-brand.ts';
import type { ReportBrand } from './html-brand.ts';
import { esc } from './html-escape.ts';
import { omittedText, renderReportView } from './html-view.ts';
import type { EmbeddedImages } from './html-view.ts';
import {
  APP_SOURCE_LABEL,
  CATEGORY_LABEL,
  EVIDENCE_TYPE_LABEL,
  EXPORT_LABEL,
  formatBytes,
  formatDuration,
  formatWhen,
  REQUIREMENT_LABEL,
  RESULT_LABEL,
  STATE_LABEL,
  T,
} from './strings.ts';

export { esc } from './html-escape.ts';
export type { EmbeddedImages } from './html-view.ts';
export type { ReportBrand } from './html-brand.ts';

export const REPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

/**
 * An address as the report shows it: text, never a link. The file then holds no `href` at all,
 * so `javascript:`, `data:` and `file:` addresses cannot become clickable, and opening the report
 * can never lead to a request by accident.
 */
export function urlHtml(raw: string): string {
  return `<span class="url">${esc(raw)}</span>`;
}

const show = (value: unknown): string => {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  const text = JSON.stringify(value);
  return text.length > 800 ? `${text.slice(0, 800)}…` : text;
};

/** The technical record keeps its own plain look, in the colours of the page around it. */
const RECORD_CSS = `
.kayit{margin-top:38px;font-size:14px;line-height:1.5}
.kayit>summary{display:flex;align-items:center;gap:14px;min-height:62px;padding:10px 22px}
.kayit>summary h2{flex:none;margin:0;font-size:16px}
.kayit>summary>span{flex:1}
.kayit>div{padding:0 22px 22px;border-top:1px solid var(--line)}
.kayit h2{font-size:17px;margin:32px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--line)}
.kayit>summary h2{padding:0;border:0}
.kayit h3{font-size:15px;margin:20px 0 6px}
.kayit h4{font-size:13px;margin:12px 0 4px;color:var(--mut)}
.kayit p{margin:6px 0}
.kayit .note{background:var(--soft);border-radius:6px;padding:8px 12px;margin:8px 0}
.kayit table{border-collapse:collapse;width:100%;margin:6px 0;background:var(--card)}
.kayit th,.kayit td{border:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
.kayit th{background:var(--soft);font-weight:600;white-space:nowrap}
.kayit td.num{text-align:right;white-space:nowrap}
.kayit dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 16px;margin:6px 0}
.kayit dt{color:var(--mut)}
.kayit dd{overflow-wrap:anywhere}
.kayit pre{background:var(--soft);border:1px solid var(--line);border-radius:4px;padding:8px;margin:4px 0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.45 ui-monospace,Menlo,Consolas,monospace}
code,.mono,.url{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}
.kayit .card{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:12px 14px;margin:10px 0}
.kayit .card>h3:first-child{margin-top:0}
.verdict{display:flex;gap:24px;flex-wrap:wrap}
.verdict>div{flex:1 1 260px}
.big{font-size:20px;font-weight:700}
.badge{display:inline-block;border-radius:10px;padding:1px 8px;font-size:12px;font-weight:600;border:1px solid var(--line);background:var(--soft)}
.b-passed{background:var(--okbg);color:var(--ok)}
.b-failed{background:var(--redbg);color:var(--red)}
.b-blocked,.b-skipped,.b-inconclusive,.b-cancelled,.b-open{background:var(--ambbg);color:var(--amb)}
.b-error{background:var(--viobg);color:var(--vio)}
.kayit .warn{border-left:4px solid var(--amb);padding-left:10px}
.placeholder{border:1px dashed var(--line);border-radius:4px;padding:8px;margin:4px 0;color:var(--mut)}
.kayit ul,.kayit ol{margin:4px 0;padding-left:22px}
.kayit .scroll{overflow-x:auto}
@media(max-width:720px){.kayit>div,.kayit>summary{padding-left:16px;padding-right:16px}.kayit>summary>span{display:none}.kayit>summary h2{flex:1}.kayit dl{grid-template-columns:minmax(0,1fr);gap:0 0}.kayit dd{margin-bottom:6px}}
@media print{body{background:#fff}.kayit .card{break-inside:avoid}}
`;

const badge = (result: string | null, label: string): string =>
  `<span class="badge b-${esc(result ?? 'open')}">${esc(label)}</span>`;

const row = (cells: string[], tag = 'td'): string =>
  `<tr>${cells.map((cell) => `<${tag}>${cell}</${tag}>`).join('')}</tr>`;

const table = (head: string[], rows: string[][]): string =>
  `<div class="scroll"><table><thead>${row(head.map(esc), 'th')}</thead><tbody>${rows.map((r) => row(r)).join('')}</tbody></table></div>`;

const dl = (pairs: [string, string][]): string =>
  `<dl>${pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;

const list = (items: readonly string[], ordered = false): string => {
  const tag = ordered ? 'ol' : 'ul';
  return items.length === 0
    ? `<p class="muted">${esc(T.none)}</p>`
    : `<${tag}>${items.map((item) => `<li>${esc(item)}</li>`).join('')}</${tag}>`;
};

/** The picture itself is above, once, with its test; the record says which one and where it is. */
function evidenceHtml(item: ReportEvidence, images: EmbeddedImages): string {
  const caption = `${esc(item.title)} · ${esc(EVIDENCE_TYPE_LABEL[item.type])} · ${esc(formatBytes(item.sizeBytes))} · <span class="mono">${esc(item.id)}</span>`;
  const why = images.has(item.id) ? T.imageAbove : omittedText(item);
  return `<div class="placeholder">${esc(why)} — ${caption}</div>`;
}

function exchangeHtml(exchange: ReportExchange): string {
  const head = `<h4>${esc(exchange.title)} <span class="mono muted">${esc(exchange.evidenceId)}</span></h4>`;
  if (exchange.unavailable !== null)
    return `${head}<div class="placeholder">${esc(T.exchangeUnavailable[exchange.unavailable])}</div>`;
  const headers = (map: Record<string, string> | null): string =>
    map === null || Object.keys(map).length === 0
      ? ''
      : `<pre>${esc(
          Object.entries(map)
            .map(([name, value]) => `${name}: ${value}`)
            .join('\n'),
        )}</pre>`;
  const body = (text: string | null): string => (text === null ? '' : `<pre>${esc(text)}</pre>`);
  return `${head}
<p><strong>${esc(T.request)}:</strong> <code>${esc(exchange.method ?? '')}</code> ${urlHtml(exchange.url ?? '')}</p>
${headers(exchange.requestHeaders)}${body(exchange.requestBody)}
<p><strong>${esc(T.response)}:</strong> ${
    exchange.status === null
      ? esc(`${T.noResponse}${exchange.failure ? ` (${exchange.failure})` : ''}`)
      : `<code>${esc(exchange.status)}</code>`
  } · ${esc(formatDuration(exchange.durationMs))}</p>
${headers(exchange.responseHeaders)}${body(exchange.responseBody)}
${exchange.bodyTruncated ? `<p class="muted">${esc(T.bodyTruncated)}</p>` : ''}`;
}

export function renderReportHtml(
  report: RunReport,
  images: EmbeddedImages = new Map(),
  brand: ReportBrand | null = null,
): string {
  const { run, snapshot } = report;
  // K-430: a test without a result was left open only when the run has ended.
  const openWord = report.technical.final ? T.open : T.openLive;
  const evidenceById = new Map(report.evidence.map((item) => [item.id, item]));
  const stepsById = new Map(report.steps.map((step) => [step.id, step]));
  const assertionsById = new Map(report.assertions.map((a) => [a.id, a]));
  const caseById = new Map(report.cases.map((c) => [c.id, c]));
  const caseName = (id: string | null): string => {
    const found = id === null ? undefined : caseById.get(id);
    return found ? `#${found.index + 1} ${found.title}` : (id ?? '—');
  };
  const resultBadge = (c: Pick<ReportCase, 'result'>): string =>
    badge(c.result, c.result === null ? openWord : RESULT_LABEL[c.result]);
  const out: string[] = [];
  const push = (html: string): void => {
    out.push(html);
  };

  /* ---- verdict ---- */
  push(`<div class="card verdict">
<div><div class="muted">${esc(T.verdict)}</div><div class="big">${esc(report.verdict.label)}</div>
${
  // K-390 (item 12): a run named "Kısmen geçti" does not also say its stored result.
  reportPartialPass(report)
    ? ''
    : `<div class="muted">${esc(T.storedResult)}: ${esc(report.verdict.result === null ? T.none : RESULT_LABEL[report.verdict.result])}</div>`
}
${verdictSourceHtml(report)}
<h4>${esc(T.reasons)}</h4>${list(report.verdict.reasons.map((reason) => reason.message))}</div>
<div><div class="muted">${esc(T.technicalState)}</div><div class="big" id="technical" data-state="${esc(report.technical.state)}">${esc(STATE_LABEL[report.technical.state])}</div>
<div class="muted">${esc(T.technicalNote)}</div>${report.technical.reason ? `<p>${esc(report.technical.reason)}</p>` : ''}</div>
</div>`);

  /* ---- counts, metrics ---- */
  const c = report.counts;
  const countCells: [string, string, number][] = [
    ['total', T.total, c.total],
    ['passed', RESULT_LABEL.passed, c.passed],
    ['failed', RESULT_LABEL.failed, c.failed],
    ['blocked', RESULT_LABEL.blocked, c.blocked],
    ['skipped', RESULT_LABEL.skipped, c.skipped],
    ['inconclusive', RESULT_LABEL.inconclusive, c.inconclusive],
    ['error', RESULT_LABEL.error, c.error],
    ['cancelled', RESULT_LABEL.cancelled, c.cancelled],
    ['open', openWord, c.open],
  ];
  push(
    `<h2>${esc(T.counts)}</h2><div class="scroll"><table id="counts"><thead>${row(
      countCells.map(([, label]) => esc(label)),
      'th',
    )}</thead><tbody><tr>${countCells
      .map(([key, , value]) => `<td class="num" data-count="${esc(key)}">${esc(value)}</td>`)
      .join('')}</tr></tbody></table></div>`,
  );
  push(
    `<h2>${esc(T.metrics)}</h2>${table(
      [T.metric, T.value, T.whatIsCounted],
      report.metrics.map((metric) => [
        esc(metric.label),
        `<span data-metric="${esc(metric.id)}">${esc(
          metric.denominator === null
            ? `${metric.numerator} (${T.noRatio})`
            : `${metric.numerator} / ${metric.denominator}`,
        )}</span>`,
        esc(metric.explanation),
      ]),
    )}`,
  );

  /* ---- warnings ---- */
  if (report.warnings.length > 0)
    push(
      `<h2>${esc(T.warnings)}</h2><div class="card warn">${list(
        report.warnings.map((warning) => warning.message),
      )}</div>`,
    );

  /* ---- run, environment, snapshot ---- */
  const env = snapshot.environment;
  push(
    `<h2>${esc(T.header)}</h2>${dl([
      [T.task, `<pre>${esc(snapshot.task)}</pre>`],
      [T.mode, esc(run.mode === 'replay' ? T.modeReplay : T.modeAgent)],
      ...(run.rerunOf !== null
        ? [
            [
              T.rerunOf,
              `${esc(run.rerunOfTitle ?? '')} <span class="mono">${esc(run.rerunOf)}</span>`,
            ] as [string, string],
          ]
        : []),
      ...(run.reruns.length > 0
        ? [
            [
              T.reruns,
              list(
                run.reruns.map(
                  (item) =>
                    `${item.title} · ${item.id} · ${STATE_LABEL[item.state]}${item.result ? ` · ${RESULT_LABEL[item.result]}` : ''}`,
                ),
              ),
            ] as [string, string],
          ]
        : []),
      [T.created, esc(run.createdAt)],
      [T.started, esc(run.startedAt ?? '—')],
      [T.finished, esc(run.finishedAt ?? '—')],
      [T.duration, esc(formatDuration(run.durationMs))],
      [
        T.provider,
        esc(
          snapshot.provider.kind === null
            ? T.noModel
            : `${snapshot.provider.kind}${snapshot.provider.model ? ` · ${snapshot.provider.model}` : ''}`,
        ),
      ],
    ])}`,
  );
  if (run.appBuilds && run.appBuilds.length > 0)
    push(
      `<h3>${esc(T.appBuilds)}</h3>${run.appBuilds
        .map(({ build, source, warnings, ...installed }) =>
          dl([
            [T.appIssue, esc(installed.issueKey)],
            [T.appBuild, esc(`#${build.buildNumber} · ${build.appTitle}`)],
            [T.appPackage, `<span class="mono">${esc(build.packageName)}</span>`],
            [T.appVersion, esc(`${build.versionName ?? '—'} (${build.versionCode ?? '—'})`)],
            [T.appBranch, esc(build.branch ?? '—')],
            [T.appCommit, `<span class="mono">${esc(build.commit ?? '—')}</span>`],
            [T.appHash, `<span class="mono">${esc(build.sha256 ?? '—')}</span>`],
            [T.appSource, esc(APP_SOURCE_LABEL[source])],
            [T.appDevice, esc(installed.device ?? '—')],
            [T.appInstalledAt, esc(installed.installedAt)],
            ...(warnings.length > 0
              ? [[T.warnings, list(warnings.map(appBuildWarningText))] as [string, string]]
              : []),
          ]),
        )
        .join('')}`,
    );
  // K-445: which sources the test looked at, and why one was not read. Names only.
  // An issue-level note (the reading failed, was left incomplete or was never asked for) is a
  // line of its own: "nothing attached" and "could not be read" must not look alike.
  const sources = run.sources ?? [];
  const sourceNotes = runSourceNoteLines(run.sourceNotes ?? [], sources);
  if (sources.length > 0 || sourceNotes.length > 0)
    push(
      `<h3>${esc(T.sources)}</h3>${sourceNotes.map((note) => `<p>${esc(note.text)}</p>`).join('')}${
        sources.length > 0
          ? `<p>${esc(runSourceSummary(sources))}</p>${list(
              runSourceLines(sources).map(
                (line) => `${line.name} · ${line.detail} · ${line.status}`,
              ),
            )}`
          : ''
      }`,
    );
  push(
    `<h3>${esc(T.environment)}</h3>${dl([
      [T.envName, esc(env.name)],
      [T.envUrl, urlHtml(env.baseUrl)],
      [T.envKind, esc(env.kind)],
      [T.envWrites, esc(env.allowWrites ? T.yes : T.no)],
    ])}`,
  );

  const drift: Record<string, string> = {
    same: T.driftSame,
    changed: T.driftChanged,
    deleted: T.driftDeleted,
    unknown: T.driftUnknown,
  };
  const defRows = (items: RunReport['snapshot']['agents']): string[][] =>
    items.map((item) => [
      `${esc(item.title ?? item.name)} <span class="mono muted">${esc(item.name)}</span>${
        item.agentId
          ? ` <span class="muted">(${esc(T.runScoped)}: ${esc(item.agentId)})</span>`
          : ''
      }`,
      esc(item.version ?? '—'),
      esc(item.revision ?? '—'),
      `<span class="mono">${esc(item.sha256 ? item.sha256.slice(0, 16) : '—')}</span>`,
      esc(
        item.source === 'recorded'
          ? T.sourceRecorded
          : item.source === 'unavailable'
            ? T.sourceUnavailable
            : (item.note ?? ''),
      ),
      esc(drift[item.drift] ?? item.drift),
    ]);
  const defHead = [T.defName, T.defVersion, T.defRevision, T.defHash, T.defSource, T.defDrift];
  push(`<h2>${esc(T.snapshot)}</h2>
<p class="muted">${esc(snapshot.status === 'recorded' ? `${T.snapshotRecorded}: ${snapshot.capturedAt ?? ''}` : (snapshot.note ?? ''))}</p>
<h3>${esc(T.agents)}</h3>${snapshot.agents.length > 0 ? table(defHead, defRows(snapshot.agents)) : `<p class="muted">${esc(T.none)}</p>`}
<h3>${esc(T.skills)}</h3>${snapshot.skills.length > 0 ? table(defHead, defRows(snapshot.skills)) : `<p class="muted">${esc(T.none)}</p>`}`);
  if (snapshot.scope)
    push(
      `<h3>${esc(T.scope)}</h3><h4>${esc(T.inScope)}</h4>${list(snapshot.scope.inScope)}<h4>${esc(
        T.outOfScope,
      )}</h4>${list(snapshot.scope.outOfScope)}`,
    );

  /* ---- traceability ---- */
  const trace = report.traceability;
  push(
    `<h2>${esc(T.traceability)}</h2>${trace.note ? `<p class="note">${esc(trace.note)}</p>` : ''}`,
  );
  push(
    `<p id="coverage">${esc(T.coverage)}: ${
      trace.coverage === null
        ? `${esc(T.coverageNone)}. ${esc(trace.coverageReason ?? '')}`
        : esc(`${trace.coverage.numerator} / ${trace.coverage.denominator}`)
    }</p>`,
  );
  if (trace.requirements.length > 0)
    push(
      table(
        [T.requirement, T.status, T.scenarios, T.linkedTests, T.assertions, T.evidence],
        trace.requirements.map((req) => [
          `<span class="mono">${esc(req.id)}</span> ${esc(req.text)}${req.testable ? '' : ` <span class="muted">(${esc(T.notTestable)})</span>`}`,
          esc(REQUIREMENT_LABEL[req.status]),
          esc(req.scenarioIds.join(', ') || '—'),
          esc(req.caseIds.map(caseName).join('; ') || '—'),
          esc(req.assertionIds.length),
          esc(req.evidenceIds.length),
        ]),
      ),
    );
  if (trace.scenarios.length > 0)
    push(
      `<h3>${esc(T.scenarios)}</h3>${table(
        [T.scenario, T.requirement, T.status, T.linkedTests],
        trace.scenarios.map((scenario) => [
          `<span class="mono">${esc(scenario.id)}</span> ${esc(scenario.title)}`,
          esc(scenario.covers.join(', ') || '—'),
          esc(scenario.status === 'executed' ? T.scenarioExecuted : T.scenarioNotRun),
          esc(scenario.caseIds.map(caseName).join('; ') || '—'),
        ]),
      )}`,
    );
  if (trace.unlinkedCaseIds.length > 0)
    push(`<h4>${esc(T.unlinked)}</h4>${list(trace.unlinkedCaseIds.map(caseName))}`);

  /* ---- failures ---- */
  push(`<h2>${esc(T.failures)}</h2>`);
  if (report.failures.length === 0) push(`<p class="muted">${esc(T.noFailures)}</p>`);
  for (const failure of report.failures) {
    push(`<div class="card" data-failure="${esc(failure.caseId)}" data-category="${esc(failure.category)}">
<h3>#${esc(failure.index + 1)} ${esc(failure.title)}</h3>
<p><strong>${esc(T.classification)}:</strong> ${esc(failure.label)}${failure.productDefect ? '' : ` — <strong>${esc(T.notProductDefect)}</strong>`}</p>
${dl([
  [T.expected, esc(failure.expected)],
  [T.actual, esc(failure.actual)],
  ...(failure.reason ? [[T.reason, esc(failure.reason)] as [string, string]] : []),
  [
    T.attempts,
    failure.attempts === null
      ? esc(T.noAttempts)
      : esc(
          `${failure.attempts.failures} / ${failure.attempts.count} · ${failure.attempts.note} ${T.attemptsNote}`,
        ),
  ],
])}
<h4>${esc(T.reproduction)} (${esc(failure.reproductionSource === 'defect_report' ? T.reproductionFromDefect : T.reproductionFromSteps)})</h4>
${list(failure.reproduction, true)}
<h4>${esc(T.evidenceLinks)}</h4>
${
  failure.evidenceIds.length === 0
    ? `<p class="muted">${esc(T.none)}</p>`
    : failure.evidenceIds
        .map((id) => {
          const item = evidenceById.get(id);
          return item
            ? evidenceHtml(item, images)
            : `<div class="placeholder">${esc(EXPORT_LABEL.omitted_missing)} — <span class="mono">${esc(id)}</span></div>`;
        })
        .join('')
}
</div>`);
  }

  /* ---- tests ---- */
  push(`<h2>${esc(T.tests)}</h2>`);
  for (const item of report.cases) {
    const flags = (
      [
        item.checks.hasRequiredCheck ? null : T.requiredCheckMissing,
        item.result === 'passed' && item.checks.hasRequiredCheck && !item.checks.evidenceLinked
          ? T.evidenceNotLinked
          : null,
        item.checks.evidenceLinked && !item.checks.evidenceAvailable
          ? T.evidenceNotAvailable
          : null,
        item.hasSideEffects ? T.sideEffects : null,
      ] as (string | null)[]
    ).filter((flag): flag is string => flag !== null);
    push(`<div class="card" data-record="${esc(item.id)}">
<h3>#${esc(item.index + 1)} ${esc(item.title)} ${resultBadge(item)}</h3>
${dl([
  [T.classification, esc(item.category === 'open' ? openWord : CATEGORY_LABEL[item.category])],
  [T.kind, esc(`${item.kind} · ${item.technique}`)],
  [T.expected, esc(item.expected)],
  ...(item.requirement ? [[T.basis, esc(item.requirement)] as [string, string]] : []),
  ...(item.scenarioId ? [[T.scenario, esc(item.scenarioId)] as [string, string]] : []),
  ...(item.resultReason ? [[T.reason, esc(item.resultReason)] as [string, string]] : []),
  [
    T.checks,
    esc(
      `${item.checks.passed} ${RESULT_LABEL.passed.toLocaleLowerCase('tr-TR')} / ${item.checks.failed} ${RESULT_LABEL.failed.toLocaleLowerCase('tr-TR')} / ${item.checks.error} ölçülemedi${flags.length > 0 ? ` · ${flags.join(' · ')}` : ''}`,
    ),
  ],
  [T.duration, esc(formatDuration(item.durationMs))],
])}`);
    if (item.firstFailure)
      push(
        `<p><strong>${esc(T.firstFailure)}:</strong> ${esc(item.firstFailure.at ?? '—')} ${esc(item.firstFailure.reason ?? '')}</p>`,
      );
    if (item.attempts.length > 1)
      push(
        `<h4>${esc(T.attempts)}</h4>${table(
          ['#', T.kind, T.result, T.actual],
          item.attempts.map((attempt) => [
            esc(attempt.ordinal),
            esc(
              attempt.kind === 'first'
                ? 'ilk yürütme'
                : attempt.kind === 'verification'
                  ? 'yeniden doğrulama'
                  : `yeniden koşu ${attempt.runId ?? ''}`,
            ),
            esc(
              attempt.result
                ? RESULT_LABEL[attempt.result]
                : attempt.outcome === 'reproduced'
                  ? 'başarısızlık yinelendi'
                  : attempt.outcome === 'not_reproduced'
                    ? 'başarısızlık görülmedi'
                    : attempt.outcome === 'technical'
                      ? 'teknik hata'
                      : '—',
            ),
            esc(attempt.actual ?? '—'),
          ]),
        )}<p class="muted">${esc(T.attemptsNote)}</p>`,
      );
    if (item.history.length > 0)
      push(
        `<h4>${esc(T.history)}</h4>${list(
          item.history.map(
            (change) =>
              `${change.at} · ${T.historyCause[change.cause]}: ${change.fromResult ? RESULT_LABEL[change.fromResult] : '—'} → ${change.toResult ? RESULT_LABEL[change.toResult] : '—'}${change.toReason ? ` (${change.toReason})` : ''}`,
          ),
        )}`,
      );
    const steps = item.stepIds.flatMap((id) => stepsById.get(id) ?? []);
    if (steps.length > 0)
      push(
        `<h4>${esc(T.steps)}</h4>${table(
          ['#', T.step, T.tool, T.status, T.duration],
          steps.map((step) => [
            esc(step.index + 1),
            `${esc(step.title)}${step.brittle ? ` <span class="muted">(${esc(T.brittle)})</span>` : ''}${step.error ? `<br><span class="muted">${esc(T.stepError)}: ${esc(step.error)}</span>` : ''}`,
            `<span class="mono">${esc(step.tool)}</span>`,
            esc(step.status),
            esc(formatDuration(step.durationMs)),
          ]),
        )}`,
      );
    const assertions = item.assertionIds.flatMap((id) => assertionsById.get(id) ?? []);
    if (assertions.length > 0)
      push(
        `<h4>${esc(T.assertions)}</h4>${table(
          [T.assertion, T.expected, T.actual, T.result, T.evidence],
          assertions.map((a) => [
            `${esc(a.description)} <span class="mono muted">${esc(a.type)}</span>${a.source === 'ai_judgement' ? ` <span class="muted">(${esc(T.aiJudgement)})</span>` : ''}${a.failureReason ? `<br><span class="muted">${esc(a.failureReason)}</span>` : ''}`,
            esc(show(a.expected)),
            esc(show(a.actual)),
            badge(
              a.status === 'passed' ? 'passed' : a.status === 'failed' ? 'failed' : 'error',
              a.status === 'passed'
                ? RESULT_LABEL.passed
                : a.status === 'failed'
                  ? RESULT_LABEL.failed
                  : RESULT_LABEL.error,
            ),
            `<span class="mono">${esc(a.evidenceIds.join(' ') || '—')}</span>${a.missingEvidenceIds.length > 0 ? `<br><span class="muted">${esc(T.evidenceNotAvailable)}</span>` : ''}`,
          ]),
        )}`,
      );
    push('</div>');
  }

  /* ---- per-type sections ---- */
  const { ui, api, mixed } = report.sections;
  if (ui) {
    push(`<h2>${esc(T.uiSection)}</h2><h3>${esc(T.screenshots)}</h3>`);
    if (ui.screenshotIds.length === 0) push(`<p class="muted">${esc(T.none)}</p>`);
    for (const id of ui.screenshotIds) {
      const item = evidenceById.get(id);
      if (item)
        push(`<p class="muted">${esc(caseName(item.caseId))}</p>${evidenceHtml(item, images)}`);
    }
  }
  if (api) {
    push(`<h2>${esc(T.apiSection)}</h2><h3>${esc(T.contract)}</h3>`);
    if (!api.contractChecked) push(`<p class="muted">${esc(T.contractNotChecked)}</p>`);
    else if (api.contractDifferences.length === 0)
      push(`<p class="muted">${esc(T.contractNoDiff)}</p>`);
    else
      push(
        table(
          [T.test, T.assertion, T.status, T.actual],
          api.contractDifferences.map((diff) => [
            esc(caseName(diff.caseId)),
            `${esc(diff.description)} <span class="mono muted">${esc(diff.type)}</span>`,
            esc(diff.status),
            esc(diff.difference ?? '—'),
          ]),
        ),
      );
    push(`<h3>${esc(T.exchanges)}</h3>`);
    if (api.exchanges.length === 0) push(`<p class="muted">${esc(T.none)}</p>`);
    for (const exchange of api.exchanges)
      push(
        `<div class="card"><p class="muted">${esc(caseName(exchange.caseId))}</p>${exchangeHtml(exchange)}</div>`,
      );
  }
  if (mixed) {
    push(`<h2>${esc(T.mixedSection)}</h2><h3>${esc(T.comparisons)}</h3>`);
    push(
      mixed.comparisons.length === 0
        ? `<p class="muted">${esc(T.none)}</p>`
        : table(
            [T.test, T.assertion, T.uiValue, T.apiValue, T.result],
            mixed.comparisons.map((cmp) => [
              esc(caseName(cmp.caseId)),
              `${esc(cmp.description)} <span class="mono muted">${esc(cmp.match)}</span>${cmp.reason ? `<br><span class="muted">${esc(cmp.reason)}</span>` : ''}`,
              esc(show(cmp.uiValue)),
              esc(show(cmp.apiValue)),
              esc(cmp.status),
            ]),
          ),
    );
  }

  /* ---- evidence index ---- */
  push(
    `<h2>${esc(T.evidence)}</h2>${
      report.evidence.length === 0
        ? `<p class="muted">${esc(T.none)}</p>`
        : table(
            [T.title, T.kind, T.size, T.defHash, T.test, T.status],
            report.evidence.map((item) => [
              `${esc(item.title)} <span class="mono muted">${esc(item.id)}</span>`,
              esc(EVIDENCE_TYPE_LABEL[item.type]),
              esc(formatBytes(item.sizeBytes)),
              `<span class="mono">${esc(item.sha256.slice(0, 16))}</span>`,
              esc(caseName(item.caseId)),
              `<span data-export="${esc(item.export)}">${esc(EXPORT_LABEL[item.export])}</span>`,
            ]),
          )
    }`,
  );
  if (report.truncated.steps || report.truncated.assertions || report.truncated.evidence)
    push(`<p class="note">${esc(T.truncated)}</p>`);
  if (run.agentSummary) push(`<h2>${esc(T.agentSummary)}</h2><pre>${esc(run.agentSummary)}</pre>`);
  push(`<p class="muted">${esc(T.narrativeAbsent)}</p>`);

  const view = renderReportView(report, images);
  return `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(T.reportTitle)}: ${esc(run.title)}</title>
<style>${view.css}${BRAND_CSS}${RECORD_CSS}</style>
</head>
<body>
${view.controls}
<main>
${brandHeaderHtml(brand)}
${view.main}
<details class="kart kayit"><summary><h2>${esc(T.record)}</h2><span class="muted">${esc(T.recordNote)}</span></summary><div>
${out.join('\n')}
</div></details>
<p class="dip">${esc(T.offlineNote)} ${esc(report.verdict.source === 'agent' ? T.resultsByAgent : T.resultsByServer)} ${esc(T.sanitizedNote)}</p>
<p class="dip">${esc(T.generatedAt)}: ${esc(formatWhen(report.generatedAt))} · ${esc(T.runId)}: <span class="mono">${esc(run.id)}</span></p>
</main>
</body>
</html>
`;
}

/** #504: whether the recorded result is the agent's own claim or the server's derivation. */
function verdictSourceHtml(report: RunReport): string {
  const source =
    report.verdict.source === 'agent' ? 'agent' : report.verdict.result !== null ? 'engine' : null;
  if (source === null) return '';
  const notes = source === 'agent' ? (report.verdict.agent?.notes ?? null) : null;
  return `<div class="muted" id="verdict-source" data-source="${source}">${esc(
    source === 'agent' ? T.verdictSourceAgent : T.verdictSourceEngine,
  )}</div>${notes ? `<p><span class="muted">${esc(T.agentNotes)}:</span> ${esc(notes)}</p>` : ''}`;
}
