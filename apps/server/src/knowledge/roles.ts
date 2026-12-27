/**
 * FAZ 8 §9 (K-255): the ROLE of a knowledge source and its record status, by rule, from the
 * document's own metadata (source kind, document kind, verification, logical area, labels, Jira
 * issue type / acceptance criteria / status, Confluence page status). No model decides a role.
 *
 * Pure and dependency-free (contracts only): the gateway writes `role` and `recordStatus` into
 * every document info it resolves (labels, recall answers, `knowledge.source`), the plan port into
 * `KnowledgePlanSource`, the graph briefing counts by it, and the skill composition (package C)
 * imports `knowledgeRoleOf` for a `CompositionKnowledgeRef` that has no stored role yet.
 *
 * The rules, first match wins:
 *  1. Not verified at the source (`unverified`: generated from code by the local model, or a
 *     document Studio cannot resolve; `derived`: a Hindsight observation) → `ai_suggestion`.
 *  2. Code knowledge (`git` source, `code_*` document kinds; K-226): an OpenAPI / Swagger file →
 *     `technical_contract`; anything else (README, `.feature`, change record) → `technical_doc`.
 *     The code's current behaviour is NEVER a business rule or an acceptance criterion.
 *  3. A defect: a Jira issue of a bug / defect / regression type, or the `historical_defects` area →
 *     `historical_defect` (a PAST record: a regression candidate, not an open defect, not the
 *     expected behaviour), whatever its status.
 *  4. Acceptance criteria: a Jira issue with `has_acceptance_criteria: true`, or a document labelled
 *     as acceptance criteria → `acceptance_criteria`.
 *  5. By area: `business_rules` and `qa_standards` (an approved company standard is a company rule
 *     for how QA is done) → `business_rule`; `verified_findings` → `qa_learning`; labelled as an
 *     API contract (OpenAPI, Swagger, JSON schema, "API sözleşmesi"; in `architecture` also a plain
 *     "sözleşme" / "schema" label) → `technical_contract`; `architecture`, `domain_knowledge`,
 *     `company_general` or no area → `technical_doc` (a verified document without a stronger role).
 */
import { KNOWLEDGE_SOURCE_ROLE_PRIORITY, knowledgeRolePriority } from '@studio/contracts';
import type {
  KnowledgeDocKind,
  KnowledgeLogicalArea,
  KnowledgeRecordStatus,
  KnowledgeSourceKind,
  KnowledgeSourceRole,
  KnowledgeVerification,
} from '@studio/contracts';

/** What a role is decided from: a document info (stored or fresh) and, when known, its metadata. */
export interface KnowledgeRoleMeta {
  sourceType: KnowledgeSourceKind | null;
  docKind: KnowledgeDocKind;
  verification: KnowledgeVerification;
  area: KnowledgeLogicalArea | null;
  codeDerived: boolean;
  documentId?: string | null | undefined;
  /**
   * Hindsight metadata of the document (`knowledge/metadata.ts`): `issue_type`,
   * `has_acceptance_criteria`, `labels`, `status_category`, `status`, `resolution`, `page_status`.
   * Absent (a stored label row): the rules use the fields above only.
   */
  metadata?: Readonly<Record<string, string | undefined>> | null | undefined;
}

/** Same as the Jira dump's defect type (K-197). Not the Turkish locale (`Improvement`). */
const DEFECT_TYPE = /bug|defect|hata|regres/i;
/** An OpenAPI / Swagger file in a repository (the git adapter's `OPENAPI_FILE`). */
const CONTRACT_FILE = /(?:^|\/)(?:openapi|swagger)(?:[._-][^/]*)?\.(?:ya?ml|json)$/i;
const CRITERIA_LABEL =
  /(?:^|[\s,;_-])(?:acceptance[\s_-]?criteri(?:a|on)|kabul[\s_-]?kriter(?:i|leri)?|kabul[\s_-]?ölçüt(?:ü|leri)?)(?:$|[\s,;_-])/iu;
/** A technical contract by its labels anywhere: OpenAPI, Swagger, JSON schema, "API sözleşmesi". */
const API_CONTRACT_LABEL =
  /(?:^|[\s,;_-])(?:openapi|swagger|json[\s_-]?schema|api[\s_-]?(?:contract|sözleşme(?:si)?))(?:$|[\s,;_-])/iu;
/** In the architecture area also a plain "contract" / "schema" label. */
const CONTRACT_LABEL = /(?:^|[\s,;_-])(?:şema|schema|sözleşme(?:si)?|contract)(?:$|[\s,;_-])/iu;

const lower = (value: string | undefined | null): string =>
  (value ?? '').toLowerCase() + '\n' + (value ?? '').toLocaleLowerCase('tr');

/** The role of one source (see the module comment for the rules). */
export function knowledgeRoleOf(meta: KnowledgeRoleMeta): KnowledgeSourceRole {
  if (meta.verification !== 'source') return 'ai_suggestion';
  const m = meta.metadata ?? {};
  const code =
    meta.codeDerived ||
    meta.docKind !== 'document' ||
    meta.sourceType === 'git' ||
    (meta.documentId ?? '').startsWith('git/');
  if (code) {
    if (meta.docKind === 'code_direct' && CONTRACT_FILE.test(meta.documentId ?? ''))
      return 'technical_contract';
    return 'technical_doc';
  }
  const issueType = (m.issue_type ?? '').trim();
  if (
    (meta.sourceType === 'jira' && DEFECT_TYPE.test(issueType)) ||
    meta.area === 'historical_defects'
  )
    return 'historical_defect';
  if (meta.sourceType === 'jira' && m.has_acceptance_criteria === 'true')
    return 'acceptance_criteria';
  const labels = lower(m.labels);
  if (meta.sourceType !== 'jira' && CRITERIA_LABEL.test(labels)) return 'acceptance_criteria';
  switch (meta.area) {
    case 'business_rules':
    case 'qa_standards':
      return 'business_rule';
    case 'verified_findings':
      return 'qa_learning';
    case 'architecture':
      return API_CONTRACT_LABEL.test(labels) || CONTRACT_LABEL.test(labels)
        ? 'technical_contract'
        : 'technical_doc';
    default:
      return API_CONTRACT_LABEL.test(labels) ? 'technical_contract' : 'technical_doc';
  }
}

/** A resolution that withdraws the record: not done, a duplicate, invalid, cannot reproduce. */
const OBSOLETE_RESOLUTION =
  /won'?t|wont|not (?:a bug|do|fix)|duplicate|yinelen|kopya|cannot reproduce|can'?t reproduce|tekrarlanamad|yeniden üretilemed|reject|reddedil|obsolete|geçersiz|invalid|iptal|cancel|vazgeç|yapılmayacak|düzeltilmeyecek/i;
const DONE_CATEGORY = /^(?:done|tamam(?:landı)?|bitti|complete(?:d)?)$/i;
const OPEN_CATEGORY =
  /^(?:new|to ?do|yapılacak|indeterminate|in ?progress|sürüyor|devam ediyor|undefined)$/i;
const DONE_STATUS = /done|closed|resolved|kapal|çözül|tamam|bitti|complete|released|yayın/i;
const OBSOLETE_PAGE = /^(?:archived|historical|trashed|deleted|arşiv(?:lendi)?)$/i;

/**
 * The record's status at its source, from its metadata only; null when the metadata says nothing.
 * A defect's `open` is what its Jira record says, never a finding about today's behaviour.
 */
export function knowledgeRecordStatusOf(
  meta: Pick<KnowledgeRoleMeta, 'sourceType' | 'metadata'>,
): KnowledgeRecordStatus | null {
  const m = meta.metadata ?? {};
  if (meta.sourceType === 'jira') {
    const resolution = (m.resolution ?? '').trim();
    if (resolution !== '' && OBSOLETE_RESOLUTION.test(lower(resolution))) return 'obsolete';
    const category = (m.status_category ?? '').trim();
    if (DONE_CATEGORY.test(category)) return 'resolved';
    if (OPEN_CATEGORY.test(category)) return resolution !== '' ? 'resolved' : 'open';
    if (resolution !== '') return 'resolved';
    const status = (m.status ?? '').trim();
    if (status === '') return null;
    return DONE_STATUS.test(lower(status)) ? 'resolved' : 'open';
  }
  if (meta.sourceType === 'confluence') {
    const page = (m.page_status ?? '').trim();
    return OBSOLETE_PAGE.test(page) ? 'obsolete' : null;
  }
  return null;
}

/** The role a stored document info carries, or the rules' answer for one stored before FAZ 8. */
export function roleOfInfo(
  info: KnowledgeRoleMeta & { role?: KnowledgeSourceRole | undefined },
): KnowledgeSourceRole {
  return info.role ?? knowledgeRoleOf(info);
}

/** Stronger role first (`KNOWLEDGE_SOURCE_ROLE_PRIORITY`), then the given tie-break. */
export function byRolePriority<T>(
  role: (item: T) => KnowledgeSourceRole,
  tie: (a: T, b: T) => number = () => 0,
): (a: T, b: T) => number {
  return (a, b) => knowledgeRolePriority(role(a)) - knowledgeRolePriority(role(b)) || tie(a, b);
}

/**
 * The role of a fact: a fact not verified at the source (a Hindsight observation, generated
 * knowledge) is an AI suggestion whatever it cites; else the strongest role among its sources.
 */
export function factRoleOf(
  fact: { verification: KnowledgeVerification; refs: readonly string[] },
  roleOfLabel: (label: string) => KnowledgeSourceRole | undefined,
): KnowledgeSourceRole {
  if (fact.verification !== 'source') return 'ai_suggestion';
  let best: KnowledgeSourceRole | undefined;
  for (const ref of fact.refs) {
    const role = roleOfLabel(ref);
    if (role && (best === undefined || knowledgeRolePriority(role) < knowledgeRolePriority(best)))
      best = role;
  }
  return best ?? 'ai_suggestion';
}

/** The roles that may state what the product SHOULD do (the others describe, record or suggest). */
export const RULE_ROLES: ReadonlySet<KnowledgeSourceRole> = new Set([
  'acceptance_criteria',
  'business_rule',
]);

/** How the model reads a role (prompt text, server side; the UI has its own in `tr.ts`). */
export const ROLE_TEXT: Record<KnowledgeSourceRole, string> = {
  acceptance_criteria: 'güncel kabul kriteri',
  business_rule: 'onaylı iş kuralı',
  technical_contract: 'teknik sözleşme',
  technical_doc: 'teknik doküman',
  historical_defect: 'geçmiş hata kaydı',
  qa_learning: 'QA öğrenimi',
  ai_suggestion: 'AI önerisi / doğrulanmamış',
};

/** The priority line of the rules (strongest first), from the contract's order. */
export const ROLE_PRIORITY_TEXT = KNOWLEDGE_SOURCE_ROLE_PRIORITY.map((r) => ROLE_TEXT[r]).join(
  ' > ',
);
