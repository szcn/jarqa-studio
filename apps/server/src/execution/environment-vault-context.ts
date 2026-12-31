/**
 * K-320 (FAZ 8 S11): tells every agent run which registered environments have a vault and the
 * NAMES of the secrets in it (never a value), so an agent uses `{{secret:NAME}}` instead of
 * asking the user for a test account's password. Registered only once some environment has a
 * vault entry (Studio still ships with no contributor while nobody uses the vault, K-161).
 */
import type { ContextBlock, ContextContributor } from '../agents/context-contributors.ts';
import {
  isPublicEntry,
  PUBLIC_ENTRY_SUFFIX,
  type EnvironmentSecrets,
} from './environment-secrets.ts';
import type { EnvironmentService } from './environments.ts';

export const ENVIRONMENT_VAULT_CONTRIBUTOR_ID = 'environment-vault';

export function environmentVaultContributor(
  environments: EnvironmentService,
  secrets: EnvironmentSecrets,
): ContextContributor {
  return {
    id: ENVIRONMENT_VAULT_CONTRIBUTOR_ID,
    timeoutMs: 5_000,
    async contribute(_request, signal): Promise<ContextBlock[]> {
      const lines: string[] = [];
      for (const environment of environments.list()) {
        if (signal.aborted) return [];
        const names = await secrets.names(environment.id);
        if (names.length === 0) continue;
        // K-327: user names are not secret; each is paired with its password reference, so
        // signing in never needs a knowledge recall.
        const users = await secrets.publicValues(environment.id);
        const hidden = names.filter((name) => !isPublicEntry(name));
        const paired = new Set<string>();
        const accounts: string[] = [];
        for (const [entry, user] of users) {
          const base = entry.slice(0, -PUBLIC_ENTRY_SUFFIX.length);
          const password = hidden.includes(base) ? base : null;
          if (password) paired.add(password);
          accounts.push(
            `  - ${base}: kullanıcı adı \`${user}\`${password ? `, parola \`{{secret:${password}}}\`` : ''}`,
          );
        }
        const rest = hidden.filter((name) => !paired.has(name));
        lines.push(
          `- "${environment.name}" (kimlik \`${environment.id}\`, ${environment.baseUrl})${rest.length > 0 ? `: ${rest.map((name) => `\`{{secret:${name}}}\``).join(', ')}` : ''}`,
        );
        if (accounts.length > 0)
          lines.push(
            '  - test hesapları (rol: kullanıcı adı, parola):',
            ...accounts.map((a) => `  ${a}`),
          );
        // #458: where the API and the sign-in live (an API agent otherwise guesses the host).
        const auth = environment.authOrigins ?? [];
        const extra = environment.extraOrigins.filter((origin) => !auth.includes(origin));
        if (extra.length > 0) lines.push(`  - ek kökenler (API vb.): ${extra.join(', ')}`);
        if (auth.length > 0)
          lines.push(`  - giriş (kimlik sağlayıcı) kökenleri: ${auth.join(', ')}`);
      }
      if (lines.length === 0) return [];
      return [
        {
          title: 'Ortam kasaları (gizli girdi adları)',
          text: [
            'Bu kayıtlı test ortamlarının kasasında aşağıdaki gizli girdiler hazır. Değerlerini göremezsin; o ortamda açılan her koşunun (grafik görevleri dahil) kasasına kendiliğinden girerler. Koşu araçlarının girdilerinde yalnız bu başvurularla kullan (ör. parola alanına `{{secret:AD}}`); bu adlar için kullanıcıdan gizli girdi isteme, değeri düz metin yazma (kasadaki değerle giriş gerçekten reddedildiyse önce kasadaki aynı role uyan sıradaki hesabı dene, en çok iki hesap daha; hiçbiri kalmadıysa aynı adı `rejected: true` ile yeniden sor, yeni değer kasadakinin üzerine yazılır). Test hesaplarının kullanıcı adı gizli değildir, olduğu gibi yaz; parolayı yalnız başvurusuyla. Grafik görevinin `dataScope.environmentId` alanına ortamın adını değil kimliğini yaz.',
            ...lines,
          ].join('\n'),
          sources: [],
          contentPolicy: 'external_model_allowed',
        },
      ];
    },
  };
}
