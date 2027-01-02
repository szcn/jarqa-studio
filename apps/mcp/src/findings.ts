/**
 * Bulgular: Studio'nun senaryo (case) kayıtlarından türetilir. Studio verisinde "önem" alanı
 * yoktur; önem etiketi aşağıdaki kuralla hesaplanır ve raporda kural olarak yazılır.
 */

// Studio's REST replies are read field by field with fallbacks; they are not typed here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export type Severity = 'crit' | 'high' | 'med' | 'unverified';

export const SEVERITY_LABEL: Record<Severity, string> = {
  crit: 'KRİTİK',
  high: 'YÜKSEK',
  med: 'ORTA',
  unverified: 'DOĞRULANAMADI',
};

export const SEVERITY_RULE =
  'Önem etiketi kuralla türetilir (Studio kaydında önem alanı yok): başarısız güvenlik senaryosu → KRİTİK; ürün kusuru sınıflandırması ya da sunucunun saydığı bir doğrulamanın başarısız olması → YÜKSEK; yalnız ajan beyanına dayanan başarısızlık → ORTA; sonuçsuz ya da engellenen → DOĞRULANAMADI. Güvenlik senaryosu; türü / ajanı güvenlik olan, koşu başlığı güvenlik testi diyen ya da metninde yetki açığı, oturumsuz erişim, BOLA / IDOR, kişisel veri gibi ifadeler geçen senaryodur. Etiket etkiyi ölçmez; elle gözden geçirin.';

export const CLASSIFICATION_LABEL: Record<string, string> = {
  product_defect: 'ürün kusuru',
  flaky: 'aralıklı (flaky)',
  technical: 'teknik sorun',
  inconclusive: 'sonuçsuz',
  test_error: 'test hatası',
};

export interface Finding {
  severity: Severity;
  security: boolean;
  runId: string;
  caseId: string;
  index: number;
  title: string;
  kind: string;
  result: string;
  requirement: string | null;
  expected: string | null;
  measured: string | null;
  classification: string | null;
  reproducibility: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Koşu başlığı / görevi güvenlik testi diyorsa o koşunun senaryoları güvenlik sayılır. */
export const SECURITY_RUN_RE = /g[üu]venlik|security|penetrasyon|s[ıi]zma test/i;

const SECURITY_TEXT_RE =
  /\b(?:BOLA|IDOR|XSS|CSRF|SSRF|KVKK|SQL ?injection)\b|yetki açığı|nesne düzeyi yetki|yetkisiz eri[şs]im|oturumsuz|kimlik doğrulama(?:sı)? (?:yok|olmadan|yapmıyor|yapılmıyor)|güvenlik açığı|kişisel veri|veri sızıntısı|authorization bypass|unauthenticated|privilege escalation/i;

export function isSecurityCase(c: Json, securityRun = false): boolean {
  const kind = String(c.kind ?? '').toLowerCase();
  if (securityRun || kind === 'security' || kind === 'sec') return true;
  if (/security/i.test(String(c.agentId ?? ''))) return true;
  return SECURITY_TEXT_RE.test(
    [c.title, c.requirement, c.expected, c.resultReason, c.reason]
      .filter((x) => typeof x === 'string')
      .join('\n'),
  );
}

const short = (v: unknown): string => {
  const x = typeof v === 'string' ? v : JSON.stringify(v);
  return x.length > 160 ? `${x.slice(0, 159)}…` : x;
};

/** Bir doğrulamanın tek satırlık özeti: açıklama, beklenen ↔ gerçekleşen, başarısızlık nedeni. */
export function assertionNote(a: Json): string {
  const has = (v: unknown) => v !== undefined && v !== null;
  return [
    String(a.description ?? a.type ?? 'doğrulama'),
    has(a.expected) ? `beklenen ${short(a.expected)}` : '',
    has(a.actual) ? `gerçekleşen ${short(a.actual)}` : '',
    typeof a.failureReason === 'string' && a.failureReason ? a.failureReason : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const badAssertion = (a: Json) => a.status === 'failed' || a.status === 'error';
/** Ajanın değil sunucunun saydığı doğrulama. */
const counted = (a: Json) => !/^(agent|judge|ai)$/i.test(String(a.source ?? ''));

/** Geçmeyen bir senaryonun "neden"i kayıtta yoksa başarısız doğrulamalarından derlenir. */
export function measuredFromAssertions(caseId: string, assertions: Json[]): string | null {
  const bad = assertions.filter((a) => a.caseId === caseId && badAssertion(a));
  if (bad.length === 0) return null;
  return bad
    .slice(0, 4)
    .map(assertionNote)
    .concat(bad.length > 4 ? [`… ${bad.length - 4} başarısız doğrulama daha`] : [])
    .join('\n');
}

export function caseClassification(c: Json): string | null {
  return str(c.classification) ?? str(c.verification?.classification);
}

export function caseHasDefect(c: Json): boolean {
  return c.hasDefect === true || (c.defect !== null && c.defect !== undefined);
}

export interface FindingContext {
  assertions?: Json[];
  /** Koşunun kendisi güvenlik testi mi (başlık / görev metninden). */
  securityRun?: boolean;
}

/** Geçmeyen her senaryo bir bulgudur; geçenler ve henüz sonucu olmayanlar bulgu değildir. */
export function deriveFindings(runId: string, cases: Json[], ctx: FindingContext = {}): Finding[] {
  const assertions = ctx.assertions ?? [];
  const out: Finding[] = [];
  for (const c of cases) {
    const result = String(c.result ?? '');
    if (!result || result === 'passed' || result === 'skipped' || result === 'cancelled') continue;
    const id = String(c.id ?? '');
    const security = isSecurityCase(c, ctx.securityRun === true);
    const classification = caseClassification(c);
    const defect = caseHasDefect(c) || classification === 'product_defect';
    const failed = result === 'failed' || result === 'error';
    const countedFail = assertions.some((a) => a.caseId === id && badAssertion(a) && counted(a));
    let severity: Severity;
    if (!failed) severity = 'unverified';
    else if (security) severity = 'crit';
    else if (defect || countedFail) severity = 'high';
    else severity = 'med';
    out.push({
      severity,
      security,
      runId,
      caseId: id,
      index: Number(c.index ?? 0),
      title: String(c.title ?? `Senaryo ${Number(c.index ?? 0) + 1}`),
      kind: String(c.kind ?? ''),
      result,
      requirement: str(c.requirement),
      expected: str(c.expected),
      measured: str(c.resultReason) ?? str(c.reason) ?? measuredFromAssertions(id, assertions),
      classification,
      reproducibility: str(c.reproducibility) ?? str(c.verification?.reproducibility),
    });
  }
  const order: Record<Severity, number> = { crit: 0, high: 1, med: 2, unverified: 3 };
  return out.sort((a, b) => order[a.severity] - order[b.severity] || a.index - b.index);
}

/** Koşu kaydından güvenlik testi olup olmadığı. */
export const isSecurityRun = (run: Json): boolean =>
  SECURITY_RUN_RE.test(`${String(run.title ?? '')}\n${String(run.task ?? '').slice(0, 400)}`);

export type Overall = 'failed' | 'unverified' | 'passed' | 'running' | 'unread' | 'empty';

/**
 * Birden çok koşunun genel kararı: en kötü sonuç belirler; bitmemiş koşu varsa "sürüyor", biten
 * bir koşunun kararı okunamadıysa "okunamadı".
 */
export function overallVerdict(runs: Array<{ result?: unknown; final?: boolean }>): Overall {
  if (runs.length === 0) return 'empty';
  const results = runs.map((r) => String(r.result ?? ''));
  // K-469: the values are the report's verdicts (K-453), where a run that broke is
  // `technical_error`; it counts as failed here as it does on a single run's page. `error` is the
  // old run result, kept for records read by an older Studio.
  if (results.some((r) => r === 'failed' || r === 'technical_error' || r === 'error'))
    return 'failed';
  if (runs.some((r) => r.final === false)) return 'running';
  if (results.includes('')) return 'unread';
  if (results.every((r) => r === 'passed')) return 'passed';
  return 'unverified';
}
