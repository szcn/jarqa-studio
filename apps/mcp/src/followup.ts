/**
 * İş sonu soruları (nextActions). Sunucu Jira'ya YAZMAZ: yalnız taslak döndürür. İstemci taslağı
 * kullanıcıya gösterir ve kullanıcı açıkça onaylarsa kendi Jira bağlantısıyla gönderir.
 */
import { CLASSIFICATION_LABEL, SEVERITY_LABEL, type Finding } from './findings.js';
import { clip } from './mask.js';

export interface FollowupInput {
  jiraKey: string | null;
  final: boolean;
  runTitle: string | null;
  verdictLabel: string;
  counts: { total: number; passed: number; failed: number; other: number };
  findings: Finding[];
  /** Jira'ya yazılacak metne girecek rapor adresi (kapsamlı, süreli; ana belirteç içermez). */
  reportUrl: string;
  mask: (s: string) => string;
}

export interface NextAction {
  id: 'jira_comment' | 'jira_bugs' | 'security_handoff';
  question: string;
  requiresExplicitApproval: true;
  writer: 'client';
  note: string;
  draft: Record<string, unknown>;
}

export const NEXT_ACTIONS_NOTE =
  'Bu soruları kullanıcıya sor. Hiçbirini kendiliğinden yapma: önce taslağı göster (hedef iş / proje, başlık, metin, rapor bağlantısı), yalnız kullanıcı açıkça onaylarsa gönder. JARQA MCP sunucusu Jira’ya yazmaz; yazma, kullanıcının kendi Jira bağlantısıyla yapılır.';

const MAX_LISTED = 10;

function findingLine(f: Finding, mask: (s: string) => string): string {
  const measured = f.measured ? ` — ${clip(mask(f.measured), 220)}` : '';
  return `- [${SEVERITY_LABEL[f.severity]}] ${clip(mask(f.title), 160)}${measured}`;
}

function bugDescription(f: Finding, input: FollowupInput): string {
  const m = input.mask;
  return [
    `Kaynak iş: ${input.jiraKey}`,
    f.requirement ? `Gereksinim: ${clip(m(f.requirement), 400)}` : '',
    `Beklenen: ${f.expected ? clip(m(f.expected), 600) : 'kayıtta yok'}`,
    `Ölçülen: ${f.measured ? clip(m(f.measured), 900) : 'kayıtta yok'}`,
    f.classification
      ? `Sınıflandırma: ${CLASSIFICATION_LABEL[f.classification] ?? f.classification}`
      : '',
    f.reproducibility ? `Yinelenebilirlik: ${f.reproducibility}` : '',
    `Önem (kuralla türetildi): ${SEVERITY_LABEL[f.severity]}`,
    `Kanıt ve adımlar: ${input.reportUrl}`,
    'Kaynak: JARQA Studio otomatik test koşusu.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildNextActions(input: FollowupInput): NextAction[] {
  if (!input.jiraKey || !input.final) return [];
  const key = input.jiraKey;
  const m = input.mask;
  const project = key.split('-')[0];
  const actions: NextAction[] = [];
  const { counts } = input;

  const listed = input.findings.slice(0, MAX_LISTED).map((f) => findingLine(f, m));
  const more =
    input.findings.length > MAX_LISTED
      ? [`- … ${input.findings.length - MAX_LISTED} bulgu daha raporda`]
      : [];
  actions.push({
    id: 'jira_comment',
    question: `Raporu ${key} işine yorum olarak ekleyeyim mi?`,
    requiresExplicitApproval: true,
    writer: 'client',
    note: 'Yorum taslağını kullanıcıya göster; onay gelmeden gönderme.',
    draft: {
      target: { issueKey: key },
      body: [
        `JARQA Studio test raporu${input.runTitle ? ` — ${clip(m(input.runTitle), 160)}` : ''}`,
        `Sonuç: ${input.verdictLabel} · ${counts.passed}/${counts.total} kriter geçti · ${counts.failed} başarısız · ${counts.other} sonuçsuz / engelli`,
        ...(listed.length > 0
          ? ['', 'Bulgular:', ...listed, ...more]
          : ['', 'Geçmeyen kriter yok.']),
        '',
        `Rapor: ${input.reportUrl}`,
      ].join('\n'),
      reportUrl: input.reportUrl,
    },
  });

  // Hata kaydı adayı: güvenlik dışı, gerçekten başarısız olan bulgular. Test hatası ve teknik
  // sorun sınıfındakiler ürün kusuru değildir; sonuçsuz / engelli olanlar da hata kaydı olmaz.
  const bugs = input.findings.filter(
    (f) =>
      !f.security &&
      f.severity !== 'unverified' &&
      f.classification !== 'test_error' &&
      f.classification !== 'technical',
  );
  if (bugs.length > 0) {
    actions.push({
      id: 'jira_bugs',
      question: `Kalan ${bugs.length} bulgu için hata kaydı açayım mı?`,
      requiresExplicitApproval: true,
      writer: 'client',
      note: `Hedef projeyi kullanıcıya sor (öneri: ${project}). Her kayıt için taslağı göster; onaylanmayanı açma.`,
      draft: {
        suggestedProjectKey: project,
        linkTo: key,
        issues: bugs.map((f) => ({
          summary: clip(m(`[${key}] ${f.title}`), 240),
          description: bugDescription(f, input),
          severity: SEVERITY_LABEL[f.severity],
          caseId: f.caseId,
        })),
      },
    });
  }

  const sec = input.findings.filter((f) => f.security && f.severity !== 'unverified');
  if (sec.length > 0) {
    actions.push({
      id: 'security_handoff',
      question: `${sec.length} güvenlik bulgusu var. Bunlar için hata kaydı açmak yerine güvenlik ekibine iletilmesini öneririm; iletilecek özeti göstereyim mi?`,
      requiresExplicitApproval: true,
      writer: 'client',
      note: 'Güvenlik / KVKK bulgusu için hata kaydı AÇMA ve ayrıntıyı herkese açık bir işe yazma. Özeti kullanıcıya göster; nereye ileteceğine kullanıcı karar verir.',
      draft: {
        relatedIssue: key,
        summary: `${key} testinde ${sec.length} güvenlik bulgusu`,
        body: [
          `${key} işinin otomatik testinde güvenlik bulgusu görüldü (${sec.length}).`,
          ...sec.map((f) => findingLine(f, m)),
          '',
          `Ayrıntı ve kanıt: ${input.reportUrl}`,
        ].join('\n'),
      },
    });
  }
  return actions;
}
