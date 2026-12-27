/**
 * FAZ 8 §7 (K-247): `skill.compose` as a `ToolModule` (K-162). The model's ONE structured answer
 * of a composition; the server resolves every source, merges duplicates, checks conflicts and
 * mandatory steps, and writes the SKILL.md as a skill draft (never to the library).
 */
import { ComposeSkillSubmission } from '@studio/contracts';
import type { StudioTool } from '@studio/contracts';
import type { ToolModule } from '../agents/tool-catalog.ts';
import type { ToolSpec } from '../providers/types.ts';
import type { CompositionService } from './service.ts';
import { COMPOSE_MAX_INVALID } from './service.ts';

export function compositionToolModule(service: () => CompositionService | null): ToolModule {
  return {
    id: 'composition',
    tools: {
      'skill.compose': {
        title: 'Skill bileştir',
        description:
          'Göreve özel bileşik skill’i gönderir: kaynaklı kurallar, birleştirilen tekrarlar, çelişkiler, uygulanamayan adımlar ve SKILL.md. Sunucu kaynakları ve zorunlu adımları doğrular; sonucu skill taslağı olarak yazar, kütüphaneye yazmaz.',
        mutating: false,
      },
    },
    available: () => service() !== null,
    build: (context) => {
      const current = service();
      if (!current) return {};
      return {
        'skill.compose': (): ToolSpec => ({
          id: 'skill.compose',
          description: `Bir skill bileşiminin sonucunu gönderir (\`compositionId\` görevde verilir). Her kuralın en az bir kaynağı olur; kaynağı çözülemeyen kural, bilinmeyen kural kimliği ya da geçersiz SKILL.md gönderimi reddeder ve hataları döndürür (en çok ${COMPOSE_MAX_INVALID} geçersiz deneme). Kabul edilen bileşim skill TASLAĞI olarak yazılır; kütüphaneye yazılmaz.`,
          input: ComposeSkillSubmission.shape,
          summarize: (args) =>
            `skill bileşimi: ${typeof args.targetName === 'string' ? args.targetName.slice(0, 64) : ''}`,
          run: async (args) => {
            if (context.conversationId === null)
              return { text: 'Bileşim yalnız bir konuşmada gönderilebilir.', isError: true };
            const parsed = ComposeSkillSubmission.safeParse(args);
            if (!parsed.success)
              return {
                text: `Gönderim şemaya uymuyor (composition_invalid):\n${parsed.error.issues
                  .slice(0, 20)
                  .map((issue) => `- ${issue.path.join('.') || '(kök)'}: ${issue.message}`)
                  .join('\n')}`,
                isError: true,
                code: 'composition_invalid',
              };
            const result = current.submit(parsed.data, {
              conversationId: context.conversationId,
              rootRunId: context.rootRunId,
              agentId: context.agentId,
              messageId: context.messageId,
            });
            return result.ok
              ? { text: result.text }
              : { text: result.text, isError: true, code: 'composition_invalid' };
          },
        }),
      } satisfies Partial<Record<StudioTool, () => ToolSpec | null>>;
    },
  };
}
