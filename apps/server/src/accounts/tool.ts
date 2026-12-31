/**
 * K-333: `account.acquire` as a `ToolModule` (K-162). The agent calls it when a scenario needs a
 * test account the vault does not have ("ajan gerektiğinde çağırabilir"). Available only while
 * some acquisition definition is loaded (`STUDIO_ACCOUNT_ACQUISITION_FILE`). The result text and
 * the call record carry the code, the user name and the vault entry names - never a password.
 */
import { AccountAcquireToolRequest, ACCOUNT_ACQUIRE_MAX_PER_USE } from '@studio/contracts';
import type { StudioTool, ToolCallOutcome } from '@studio/contracts';
import type { ToolModule } from '../agents/tool-catalog.ts';
import type { ToolRunContext } from '../agents/ports.ts';
import type { ToolSpec } from '../providers/types.ts';
import { resultText } from './service.ts';
import type { AccountAcquisitionService } from './service.ts';

/** The use (kullanım) of a call: its conversation, else its root agent run. */
export function useKeyOf(context: Pick<ToolRunContext, 'conversationId' | 'rootRunId'>): string {
  return context.conversationId !== null
    ? `conversation:${context.conversationId}`
    : `run:${context.rootRunId}`;
}

export const ACCOUNT_TOOL_DESCRIPTION = `Senaryonun istediği rolde bir TEST hesabı yoksa test sitesinin kendi "şifremi unuttum" akışıyla bir test hesabı edinir ve ortamın kasasına koyar. Yalnız kayıtlı test ortamında (canlı site ve production ortam reddedilir); aday salt okunur sorguyla, yalnız izinli e-posta alan adlarından ve kasada olmayanlardan seçilir; aynı hesapta aynı anda iki işlem olmaz. Bir çağrı en çok bir hesap edinir; bir kullanımda (konuşmada) en çok ${ACCOUNT_ACQUIRE_MAX_PER_USE} sıfırlama başlatılır (başlatılan her sıfırlama sayılır). Önce kasadaki hesapları kullan; yalnız uygun hesap yoksa çağır. Sonuç: kullanıcı adı ve parolanın kasa başvurusu (\`{{secret:<ad>}}\`); parola hiçbir zaman gösterilmez. Ortamı \`environment\` alanında ADIYLA ya da adresiyle söyle (iç kimliği bilmen gerekmez; tek kayıtlı test ortamı varsa boş bırakılabilir). Uygunsuz bulduğun kullanıcıları \`exclude\` ile ver. Ret kodları: tanimsiz, test_sitesi_degil, mcp_yok, sinir_doldu, sorgu_basarisiz, aday_yok, sifre_yenileme_basarisiz, belirtec_yok, kasa_yazilamadi, baska_islem_ediniyor.`;

export function accountToolModule(service: () => AccountAcquisitionService | null): ToolModule {
  return {
    id: 'account',
    tools: {
      'account.acquire': {
        title: 'Test hesabı edin',
        description:
          'Test sitesinin şifre yenileme akışıyla bir test hesabı edinir ve ortamın kasasına koyar (yalnız test sitesi; kullanım başına en çok 3; parola hiçbir çıktıda yok).',
        mutating: true,
      },
    },
    available: () => service()?.available() === true,
    build: (context) => {
      const current = service();
      if (!current?.available()) return {};
      return {
        'account.acquire': (): ToolSpec => ({
          id: 'account.acquire',
          description: ACCOUNT_TOOL_DESCRIPTION,
          input: AccountAcquireToolRequest.shape,
          summarize: (args) =>
            `test hesabı edin: ${typeof args.role === 'string' ? args.role.slice(0, 40) : '?'}`,
          run: async (args) => {
            const parsed = AccountAcquireToolRequest.safeParse(args);
            if (!parsed.success)
              return {
                text: `Girdi geçersiz: ${parsed.error.issues
                  .slice(0, 5)
                  .map((issue) => `${issue.path.join('.') || '(kök)'}: ${issue.message}`)
                  .join('; ')}`,
                isError: true,
                code: 'invalid_input',
              };
            // The agent rarely knows Studio's internal id: a name or an address also names it.
            const { environmentId: givenId, environment: named, ...rest } = parsed.data;
            const resolved = current.resolveEnvironment({
              environmentId: givenId,
              environment: named,
            });
            if ('problem' in resolved) {
              const list = resolved.candidates
                .slice(0, 10)
                .map((item) => `"${item.name}" (${item.baseUrl}; kimlik ${item.id})`)
                .join(', ');
              const why =
                resolved.problem === 'none_registered'
                  ? 'Kayıtlı test ortamı yok; hesap edinilemez. Ortamı kullanıcı Ortamlar ekranından kaydeder.'
                  : resolved.problem === 'ambiguous'
                    ? `Hangi ortam olduğu belli değil; \`environment\` alanına adını ya da adresini yaz. Ortamlar: ${list}`
                    : `Bu adla, adresle ya da kimlikle kayıtlı ortam yok. Kayıtlı test ortamları: ${list || 'yok'}`;
              return {
                text: `Ortam çözülemedi; hesap edinme başlamadı (sıfırlama yok, sayaç değişmedi). ${why}`,
                isError: true,
                code: 'environment_unresolved',
              };
            }
            const caller = {
              useKey: useKeyOf(context),
              agentRunId: context.runId,
              rootRunId: context.rootRunId,
              conversationId: context.conversationId,
              signal: context.signal,
            };
            const result = await current.acquire(
              { ...rest, environmentId: resolved.environment.id },
              caller,
            );
            const outcome: ToolCallOutcome = {
              kind: 'account_acquisition',
              code: result.code,
              acquisitionId: result.acquisitionId,
              username: result.username,
              vaultEntry: result.vaultEntry,
              userEntry: result.userEntry,
              resetsUsed: result.resetsUsed,
              resetsMax: result.resetsMax,
            };
            // K-429: a Test mühendisi's account is in the run, not in the vault; the text says so.
            const text = resultText(result, current.runOnly(caller));
            return result.code === 'edinildi'
              ? { text, outcome }
              : { text, isError: true, code: result.code, outcome };
          },
        }),
      } satisfies Partial<Record<StudioTool, () => ToolSpec | null>>;
    },
  };
}
