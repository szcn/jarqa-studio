/**
 * K-333: the applications' acquisition definitions (`STUDIO_ACCOUNT_ACQUISITION_FILE`, JSON:
 * an array or `{ "definitions": [...] }`), validated with the contract and once more here: every
 * query a definition can build is one plain read, the test host is not a live host, ids are
 * unique. An invalid file stops the server (like `STUDIO_MCP_CONNECTIONS_FILE`): a half-loaded
 * acquisition definition is worse than none.
 */
import { readFileSync } from 'node:fs';
import { AccountAcquisitionFile } from '@studio/contracts';
import type { AccountAcquisitionDefinition, Environment } from '@studio/contracts';
import { definitionProblem } from './sql.ts';

export class DefinitionFileError extends Error {
  override readonly name = 'DefinitionFileError';
}

export function parseDefinitions(raw: unknown): AccountAcquisitionDefinition[] {
  const parsed = AccountAcquisitionFile.safeParse(raw);
  if (!parsed.success)
    throw new DefinitionFileError(
      `hesap edinme tanımı geçersiz: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(kök)'}: ${issue.message}`)
        .join('; ')}`,
    );
  const list = Array.isArray(parsed.data) ? parsed.data : parsed.data.definitions;
  const ids = new Set<string>();
  for (const definition of list) {
    if (ids.has(definition.id))
      throw new DefinitionFileError(`hesap edinme tanımı "${definition.id}" iki kez var`);
    ids.add(definition.id);
    if (definition.liveHosts.includes(definition.testHost))
      throw new DefinitionFileError(
        `hesap edinme tanımı "${definition.id}": test sunucusu canlı sunucular arasında`,
      );
    const problem = definitionProblem(definition);
    if (problem !== '')
      throw new DefinitionFileError(`hesap edinme tanımı "${definition.id}": ${problem}`);
  }
  return list;
}

export function loadDefinitionFile(file: string): AccountAcquisitionDefinition[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new DefinitionFileError('hesap edinme tanım dosyası okunamadı ya da JSON değil');
  }
  return parseDefinitions(raw);
}

/** The host of an environment address, lower case, without a trailing dot. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
      .replace(/\.$/, '');
  } catch {
    return '';
  }
}

/**
 * Is `host` one of the application's LIVE servers? A live host, or
 * the domain of one (`www.` is no part of a domain) or a server under that domain - unless it
 * is the definition's own test host (a test site usually lives under the live domain).
 */
export function liveHost(definition: AccountAcquisitionDefinition, host: string): boolean {
  const value = host.toLowerCase().replace(/\.$/, '');
  if (value === '' || definition.liveHosts.length === 0) return false;
  const lives = definition.liveHosts.map((live) => live.toLowerCase());
  if (lives.includes(value)) return true;
  if (value === definition.testHost) return false;
  return lives.some((live) => {
    const domain = live.replace(/^www\./, '');
    return value === domain || value.endsWith(`.${domain}`);
  });
}

export type DefinitionMatch =
  | { kind: 'match'; definition: AccountAcquisitionDefinition; host: string }
  | { kind: 'live'; definition: AccountAcquisitionDefinition }
  | { kind: 'production' }
  | { kind: 'none' };

/**
 * The definition of an environment: its base address's host is a definition's test host, and
 * the environment is no production one. A host that is any definition's LIVE host is refused
 * as `live` first (never "not defined": the agent must learn it is a live site).
 */
export function matchEnvironment(
  definitions: readonly AccountAcquisitionDefinition[],
  environment: Pick<Environment, 'baseUrl' | 'kind'>,
): DefinitionMatch {
  const host = hostOf(environment.baseUrl);
  const live = definitions.find((definition) => liveHost(definition, host));
  if (live) return { kind: 'live', definition: live };
  const definition = definitions.find((candidate) => candidate.testHost === host);
  if (!definition) return { kind: 'none' };
  if (environment.kind === 'production') return { kind: 'production' };
  return { kind: 'match', definition, host };
}

export type TargetMatch =
  | {
      kind: 'match';
      definition: AccountAcquisitionDefinition;
      /** Hesap kilidinin/özetinin tabanı: tanımın `testHost`'u (ortamdan bağımsız, kararlı). */
      host: string;
      /** İsteğin gideceği taban adres: tanımın `testHost`'undan türetilir (ortam host'u eşitse korunur). */
      baseUrl: string;
    }
  | { kind: 'live'; definition: AccountAcquisitionDefinition }
  | { kind: 'production' }
  | { kind: 'none' };

/**
 * K-333 (#538 sonrası): edinmenin hedefini çöz. Sahibi "ortam↔host eşlemesi gereksiz" dedi — tanım
 * zaten `testHost`'u biliyor; isteğin gideceği yer oradan türetilir, ortamın `baseUrl` host'unun
 * `testHost`'a eşit olması şart değildir (gevşek kip, varsayılan). Her iki kipte de korunan çekirdek
 * kapı: ortamın host'u bir tanımın CANLI alan adıysa `live`, ortam `production` ise `production`
 * (ikisi de edinmeyi reddeder) — "canlı yok". `requireEnvMatch` ile eski sıkı davranış geri gelir:
 * tanım yalnız host eşlemesinden gelir, `definitionId` yok sayılır.
 */
export function resolveTarget(
  definitions: readonly AccountAcquisitionDefinition[],
  environment: Pick<Environment, 'baseUrl' | 'kind'>,
  opts: { requireEnvMatch: boolean; definitionId?: string | undefined },
): TargetMatch {
  const host = hostOf(environment.baseUrl);
  const live = definitions.find((definition) => liveHost(definition, host));
  if (live) return { kind: 'live', definition: live };
  if (environment.kind === 'production') return { kind: 'production' };
  const byHost = definitions.find((candidate) => candidate.testHost === host);

  if (opts.requireEnvMatch) {
    if (!byHost) return { kind: 'none' };
    return { kind: 'match', definition: byHost, host, baseUrl: environment.baseUrl };
  }

  const definition =
    opts.definitionId !== undefined
      ? definitions.find((candidate) => candidate.id === opts.definitionId)
      : (byHost ?? (definitions.length === 1 ? definitions[0] : undefined));
  if (!definition) return { kind: 'none' };
  // Hedef daima tanımın test sitesidir; ortam zaten o host ise baseUrl korunur (şema/port).
  const baseUrl =
    host === definition.testHost ? environment.baseUrl : `https://${definition.testHost}`;
  return { kind: 'match', definition, host: definition.testHost, baseUrl };
}
