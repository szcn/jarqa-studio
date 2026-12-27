import { z } from 'zod';
import { GraphTaskId, Id, Timestamp } from './common.ts';
import { JiraIssueKey } from './jira.ts';
import { KnowledgeBankId, KnowledgeDocumentId } from './knowledge-refs.ts';

/**
 * Çalışma alanı kapalı bir bileşen kataloğundan oluşur. Model HTML ya da kod üretmez;
 * yalnız bu katalogdan `kind` seçer. Bilinmeyen `kind` şema doğrulamasında reddedilir.
 */
export const WorkspacePanelKind = z.enum([
  'live_browser',
  'skill_editor',
  /** Ajan tanımı düzenleyicisi: `target.agentId` (kayıtlı ajan) ya da `target.draftId` (taslak). */
  'agent_editor',
  'workflow_graph',
  'test_plan',
  /** Otomatik ajan/skill seçimi: `target.draftId` (`selection` taslağı = `TaskSelection.id`). */
  'task_selection',
  'agent_activity',
  'execution_timeline',
  'api_inspector',
  'test_matrix',
  'evidence_viewer',
  'report_viewer',
  /**
   * Jira kaydı paneli (FAZ 7): `target.readId` (bir okuma), `target.connectionId` + `target.issueKey`
   * (kaydın son okuması), `target.runId` (koşunun bağlı kaydı) ya da `target.conversationId`
   * (konuşmanın odak kaydı).
   */
  'jira_viewer',
  'user_input_request',
  'approval_request',
  'failure_analysis',
  'run_summary',
  /**
   * FAZ 7.4: bilgi kaynakları paneli. `target.conversationId` (konuşmanın kullandığı kaynaklar ve
   * son görev akışının gerçek aşamaları, `GET /api/knowledge/conversations/:id`), isteğe bağlı
   * `target.runId` (yalnız o ajan çalıştırmasının kullandıkları) ve odak belge
   * (`target.knowledgeBank` + `target.knowledgeDocumentId`: belge ve etkilediği testler).
   */
  'knowledge_sources',
  /**
   * FAZ 8 §11: çok ajanlı canlı görünüm. `target.graphId` (grafiğin bütün görevleri ve ajanları),
   * isteğe bağlı `target.graphTaskId` (odak görev) ya da `target.conversationId` (konuşmanın son
   * grafiği). İçerik `GET /api/graphs/:id/live`.
   */
  'multi_agent',
  /**
   * FAZ 8 §12: bağımsız inceleme bulguları ve kapsam. `target.reviewId` ya da `target.runId`
   * (koşunun son incelemesi); isteğe bağlı `target.caseId` odak.
   */
  'review_findings',
]);
export type WorkspacePanelKind = z.infer<typeof WorkspacePanelKind>;

export const WorkspacePanel = z.object({
  id: z.string().min(1).max(64),
  kind: WorkspacePanelKind,
  title: z.string().max(120).optional(),
  /** Kullanıcı sabitlediyse ajan kapatamaz. */
  pinned: z.boolean().default(false),
  /**
   * Panelin gösterdiği varlık. Panel içerik taşımaz, yalnız kimlikle başvurur;
   * içerik sunucudan okunur. Bilinmeyen alan reddedilir.
   */
  target: z
    .strictObject({
      conversationId: Id.optional(),
      runId: Id.optional(),
      stepId: Id.optional(),
      /** Skill adı (`DefinitionName`). */
      skillId: Id.optional(),
      agentId: Id.optional(),
      draftId: Id.optional(),
      questionId: Id.optional(),
      caseId: Id.optional(),
      evidenceId: Id.optional(),
      /** Doğrulama (`Assertion.id`): başarısızlık çözümlemesi gibi panellerde (FAZ 5). */
      assertionId: Id.optional(),
      artifactId: Id.optional(),
      requestId: Id.optional(),
      /** Jira okuması (`JiraIssueRead.id`), FAZ 7. Panel içerik taşımaz; okuma sunucudan gelir. */
      readId: Id.optional(),
      /** Jira kayıt anahtarı (`PROJE-123`); `connectionId` ile birlikte anlamlıdır. */
      issueKey: JiraIssueKey.optional(),
      /** Jira bağlantısı (`JiraConnection.id`). */
      connectionId: Id.optional(),
      /** FAZ 7.4: bilgi belgesi (`knowledge_sources` panelinde odak). */
      knowledgeDocumentId: KnowledgeDocumentId.optional(),
      /** FAZ 7.4: belgenin bankası. */
      knowledgeBank: KnowledgeBankId.optional(),
      /** FAZ 8: görev grafiği (`TaskGraph.id`): `multi_agent`, `workflow_graph`. */
      graphId: Id.optional(),
      /** FAZ 8: grafikteki görev (`GraphTaskId`); `graphId` ile birlikte anlamlıdır. */
      graphTaskId: GraphTaskId.optional(),
      /** FAZ 8: bağımsız inceleme (`ReviewReport.id`): `review_findings`. */
      reviewId: Id.optional(),
      /** FAZ 8: skill bileşimi (`ComposedSkill.id`): `skill_editor`, `workflow_graph`. */
      compositionId: Id.optional(),
    })
    .default({}),
});
export type WorkspacePanel = z.infer<typeof WorkspacePanel>;

/**
 * FAZ 8 §10 (K-249): Workspace Agent'ın seçtiği GÖRÜNÜM. Workspace Agent model ajanı değildir;
 * deterministik bir kuraldır (sunucuda paket E, arayüzde W5). Görünüm kapalı bir kümedir ve her
 * görünümün panelleri kayıtlı panel türlerinden gelir: hiçbir yol ön yüz kodu ya da serbest
 * düzen üretemez.
 */
export const WorkspaceViewKind = z.enum([
  'idle',
  'requirement_analysis',
  'skill_generation',
  'ui_execution',
  'api_execution',
  'parallel_execution',
  'failure',
  'review',
  'completed',
]);
export type WorkspaceViewKind = z.infer<typeof WorkspaceViewKind>;

/** §10 tablosu: görünüm → panelleri (ilki etkin panel). */
export const WORKSPACE_VIEW_PANELS = {
  idle: [],
  requirement_analysis: ['jira_viewer', 'knowledge_sources'],
  skill_generation: ['skill_editor', 'workflow_graph'],
  ui_execution: ['live_browser', 'execution_timeline'],
  api_execution: ['api_inspector', 'execution_timeline'],
  parallel_execution: ['multi_agent', 'workflow_graph'],
  failure: ['failure_analysis', 'evidence_viewer'],
  review: ['review_findings', 'test_matrix'],
  completed: ['report_viewer', 'run_summary'],
} as const satisfies Record<WorkspaceViewKind, readonly WorkspacePanelKind[]>;

/**
 * Önerinin dayandığı olay türü (kod). Kural tabanlı seçimin gerekçesi; arayüz kısa metne çevirir.
 */
export const WorkspaceViewReason = z.enum([
  'jira_focus',
  'knowledge_activity',
  'composition_started',
  'draft_updated',
  'run_started',
  'graph_parallel',
  'assertion_failed',
  'run_failed',
  'review_started',
  'review_submitted',
  'run_completed',
  'graph_completed',
  /**
   * FAZ 8 E (eklemeli, K-256): grafikte tek etkin görev başladı ve görünümü görevin `viewHint`'inden
   * geldi (`source: graph_hint`).
   */
  'graph_task_started',
  /** FAZ 8 E (eklemeli, K-256): konuşmada görünüm seçtirecek etkinlik yok (`view: idle`). */
  'no_activity',
]);
export type WorkspaceViewReason = z.infer<typeof WorkspaceViewReason>;

/** Öneri bu süre içinde uygulanmazsa bayattır; arayüz olay güdümlü deterministik görünüme döner. */
export const WORKSPACE_VIEW_SUGGESTION_TTL_MS = 2000;

/**
 * Bir görünüm önerisi (`GET /api/conversations/:id/workspace-view`, `workspace.view.suggested`).
 * Öneridir, emir değildir: arayüz kullanıcının sabitlenmiş panellerini, elle seçimini (`manual`
 * izleme kipi), yazmakta olduğu iletiyi, kaydırma konumunu ve etkin inceleme odağını HER ZAMAN
 * korur. Öneri geçersizse (şemaya uymuyor, `basedOnSequence` arayüzün gördüğü son olaydan geride,
 * `expiresAt` geçti) yok sayılır ve deterministik görünüm uygulanır.
 * `source`: `rules` sunucunun olay kuralları; `graph_hint` grafik görevinin `viewHint`'i. Ek model
 * çağrısı yapılmaz.
 */
export const WorkspaceViewSuggestion = z.object({
  id: Id,
  conversationId: Id,
  view: WorkspaceViewKind,
  /** En çok 4 panel; her biri `WorkspacePanel` şemasıyla (kimlikle başvuru, içerik yok). */
  panels: z.array(WorkspacePanel).max(4),
  activePanelId: z.string().min(1).max(64).nullable(),
  source: z.enum(['rules', 'graph_hint']),
  reason: WorkspaceViewReason,
  /** Önerinin türetildiği son olayın sıra numarası. */
  basedOnSequence: z.number().int().nonnegative(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type WorkspaceViewSuggestion = z.infer<typeof WorkspaceViewSuggestion>;

export const WorkspaceMode = z.enum(['chat', 'split']);
export type WorkspaceMode = z.infer<typeof WorkspaceMode>;

export const WORKSPACE_LAYOUT_VERSION = 1;

export const WorkspaceLayout = z
  .object({
    version: z.literal(WORKSPACE_LAYOUT_VERSION),
    mode: WorkspaceMode,
    /** Sohbet sütununun genişlik yüzdesi (split kipinde). */
    chatSize: z.number().min(20).max(80),
    workspaceCollapsed: z.boolean(),
    fullscreenPanelId: z.string().nullable(),
    activePanelId: z.string().nullable(),
    panels: z.array(WorkspacePanel).max(12),
  })
  .superRefine((layout, ctx) => {
    const ids = new Set<string>();
    for (const [index, panel] of layout.panels.entries()) {
      if (ids.has(panel.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['panels', index, 'id'],
          message: 'panel kimliği tekil olmalı',
        });
      }
      ids.add(panel.id);
    }
    for (const key of ['activePanelId', 'fullscreenPanelId'] as const) {
      const id = layout[key];
      if (id !== null && !ids.has(id)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'var olan bir panele başvurmalı' });
      }
    }
  });
export type WorkspaceLayout = z.infer<typeof WorkspaceLayout>;

export const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayout = {
  version: WORKSPACE_LAYOUT_VERSION,
  mode: 'chat',
  chatSize: 42,
  workspaceCollapsed: false,
  fullscreenPanelId: null,
  activePanelId: null,
  panels: [],
};
