/**
 * Which LLM profile the running Hindsight uses (K-183). Hindsight 1.3.3 does not expose it:
 * `/version` has no LLM field and the bank config API hides provider/model/base URL
 * (`SUBSCRIPTION-PROFILE.md` §7). So Studio combines two things:
 *
 * - **declared**: the owner's setting in Studio (`PUT /api/knowledge/profile`), and
 * - **observed**: the running container's `JARQA_LLM_PROFILE`, the same value
 *   the local Hindsight setup prints as "LLM profili (çalışan)". The docker probe
 *   asks `docker inspect` for that ONE variable through a template filter: the container's other
 *   variables (Hindsight's secrets among them) never reach Studio.
 *
 * `verified` = both known and equal. `local_only` content (every code-derived document) is
 * ingested only while verified `local`; it is checked again right before each such retain.
 *
 * K-317 (owner, 2026-12-21): with `STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow` (the default) that
 * local-only rule is lifted: code and code-derived content may go through Claude (the company
 * subscription), so `local_only` is ingested on either profile. `deny` keeps K-183 exactly.
 * Masking (secrets, internal addresses, personal data) and the K-222 code-block guard are not
 * part of this gate and do not change.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import type { KnowledgeLlmProfile, KnowledgeProfileStatus } from '@studio/contracts';

/** Reads the running Hindsight's profile; `unknown` when it cannot tell. */
export interface ProfileProbe {
  observe(): Promise<KnowledgeLlmProfile>;
}

/** The compose project Hindsight runs in (`STUDIO_KNOWLEDGE_COMPOSE_PROJECT`, default `hindsight`). */
const PROJECT_LABEL = `com.docker.compose.project=${process.env.STUDIO_KNOWLEDGE_COMPOSE_PROJECT ?? 'hindsight'}`;
const SERVICE_LABEL = 'com.docker.compose.service=hindsight';
const DOCKER_CANDIDATES = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker'];
/** Prints only `JARQA_LLM_PROFILE=<value>` lines; every other variable stays inside docker. */
const ENV_FILTER =
  '{{range .Config.Env}}{{if eq (index (split . "=") 0) "JARQA_LLM_PROFILE"}}{{.}}{{"\\n"}}{{end}}{{end}}';

function run(file: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        // Only what the docker CLI needs to find its context; nothing else of Studio's env.
        env: {
          PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
          HOME: os.homedir(),
          ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
          ...(process.env.DOCKER_CONTEXT ? { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT } : {}),
        },
      },
      (err, stdout) => resolve(err ? null : String(stdout)),
    );
  });
}

/** The docker CLI probe (default). Any failure (no docker, no container, two containers) = unknown. */
export class DockerProfileProbe implements ProfileProbe {
  readonly #docker: string | null;
  readonly #timeoutMs: number;

  constructor(options: { docker?: string; timeoutMs?: number } = {}) {
    this.#docker = options.docker ?? null;
    this.#timeoutMs = options.timeoutMs ?? 5000;
  }

  #dockerPath(): string | null {
    if (this.#docker) return this.#docker;
    return DOCKER_CANDIDATES.find((file) => existsSync(file)) ?? null;
  }

  async observe(): Promise<KnowledgeLlmProfile> {
    const docker = this.#dockerPath();
    if (!docker) return 'unknown';
    const ids = await run(
      docker,
      ['ps', '-q', '--filter', `label=${PROJECT_LABEL}`, '--filter', `label=${SERVICE_LABEL}`],
      this.#timeoutMs,
    );
    const list = (ids ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    if (list.length !== 1 || !/^[0-9a-f]{6,64}$/.test(list[0]!)) return 'unknown';
    const out = await run(docker, ['inspect', list[0]!, '--format', ENV_FILTER], this.#timeoutMs);
    return parseProfileLines(out ?? '');
  }
}

/** `JARQA_LLM_PROFILE=local` → `local`; anything else (none, two, other) → `unknown`. */
export function parseProfileLines(output: string): KnowledgeLlmProfile {
  const values = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('JARQA_LLM_PROFILE='))
    .map((line) => line.slice('JARQA_LLM_PROFILE='.length));
  if (values.length !== 1) return 'unknown';
  return values[0] === 'local' || values[0] === 'subscription' ? values[0] : 'unknown';
}

/** Never observes anything (`STUDIO_KNOWLEDGE_PROFILE_PROBE=off`): local_only is refused. */
export class NoProfileProbe implements ProfileProbe {
  async observe(): Promise<KnowledgeLlmProfile> {
    return 'unknown';
  }
}

export function profileStatus(
  declared: 'local' | 'subscription' | null,
  observed: KnowledgeLlmProfile,
  checkedAt: string,
): KnowledgeProfileStatus {
  const verified = declared !== null && observed !== 'unknown' && declared === observed;
  return {
    active: verified ? observed : observed !== 'unknown' ? observed : 'unknown',
    declared,
    observed,
    verified,
    mismatch: declared !== null && observed !== 'unknown' && declared !== observed,
    checkedAt,
  };
}

/**
 * Cached view of the profile. `status()` may use a reading up to `maxAgeMs` old;
 * `fresh()` always observes again (used right before a local_only retain).
 */
export class ProfileWatch {
  readonly #probe: ProfileProbe;
  readonly #declared: () => 'local' | 'subscription' | null;
  readonly #maxAgeMs: number;
  readonly #codeExternal: boolean;
  #last: { observed: KnowledgeLlmProfile; at: number } | null = null;

  constructor(options: {
    probe: ProfileProbe;
    declared: () => 'local' | 'subscription' | null;
    maxAgeMs?: number;
    /** K-317: `STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow` (`createKnowledge` passes it; omitted = K-183). */
    codeExternal?: boolean;
  }) {
    this.#probe = options.probe;
    this.#declared = options.declared;
    this.#maxAgeMs = options.maxAgeMs ?? 5000;
    this.#codeExternal = options.codeExternal ?? false;
  }

  /** K-317: may code and code-derived (`local_only`) content go through Claude? */
  get codeExternal(): boolean {
    return this.#codeExternal;
  }

  /** May content of this policy be processed under `status`? (K-183, lifted by K-317.) */
  permits(
    policy: 'external_model_allowed' | 'local_only',
    status: KnowledgeProfileStatus,
  ): boolean {
    if (policy === 'external_model_allowed' || this.#codeExternal) return true;
    return status.verified && status.active === 'local';
  }

  async status(): Promise<KnowledgeProfileStatus> {
    if (this.#last && Date.now() - this.#last.at < this.#maxAgeMs)
      return profileStatus(
        this.#declared(),
        this.#last.observed,
        new Date(this.#last.at).toISOString(),
      );
    return this.fresh();
  }

  async fresh(): Promise<KnowledgeProfileStatus> {
    let observed: KnowledgeLlmProfile;
    try {
      observed = await this.#probe.observe();
    } catch {
      observed = 'unknown';
    }
    const at = Date.now();
    this.#last = { observed, at };
    return profileStatus(this.#declared(), observed, new Date(at).toISOString());
  }

  /** May content of this policy be retained right now? Checked fresh. */
  async allows(policy: 'external_model_allowed' | 'local_only'): Promise<boolean> {
    if (policy === 'external_model_allowed' || this.#codeExternal) return true;
    return this.permits(policy, await this.fresh());
  }
}
