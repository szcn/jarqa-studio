/**
 * Finds the build to test for a Jira issue: reads the issue's links, then does the reads the
 * selection rule (`select.ts`) asks for until it decides. Nothing is downloaded, installed or
 * recorded, and no rule lives here. A Jira or Bitrise failure becomes a result code.
 */
import type { AppBuildDefinition, AppResolveCode, AppResolveResponse } from '@studio/contracts';
import { isJiraError } from '../jira/errors.ts';
import { buildInfoOf, emptyFacts, selectBuild } from './select.ts';
import type {
  PickedBuild,
  SelectionDecision,
  SelectionFacts,
  SelectionRead,
  SelectionRequest,
} from './select.ts';
import { BitriseError } from './types.ts';
import type {
  BitriseBuild,
  BitriseReader,
  BitriseRefsOptions,
  BitriseRefsSource,
} from './types.ts';

/** Builds of one branch, or of the app, that are listed (one request). */
const LISTED_BUILDS = 50;
/** Builds whose files are looked through for one install link. */
const SEARCHED_BUILDS = 20;
/** Far above what the request ceiling allows; only a fault in the rule could reach it. */
const ROUNDS_MAX = 100;

export interface ResolveDeps {
  definitions: readonly AppBuildDefinition[];
  refs: BitriseRefsSource;
  /** One reader per resolution: its request ceiling covers this one. */
  reader: BitriseReader;
}

export interface ResolvedBuild {
  result: AppResolveResponse;
  /** With `secildi`: the Bitrise ids the download needs. For the server only. */
  picked: PickedBuild | null;
  /** With an access code: why (`JiraErrorCode` or `BitriseErrorReason`), for the log. */
  failure: string | null;
}

/** What one resolution remembers beside the facts of the rule. */
interface Memory {
  /** The app's last builds, of every branch; null until they are read. */
  latestBuilds: readonly BitriseBuild[] | null;
}

export async function resolveBuild(
  deps: ResolveDeps,
  request: SelectionRequest,
  options: BitriseRefsOptions = {},
): Promise<ResolvedBuild> {
  try {
    const { refs, incomplete } = await deps.refs.bitriseRefs(request.issueKey, options);
    const facts = emptyFacts();
    const memory: Memory = { latestBuilds: null };
    for (let round = 0; round < ROUNDS_MAX; round += 1) {
      const step = selectBuild({
        definitions: deps.definitions,
        request,
        refs,
        refsIncomplete: incomplete,
        facts,
      });
      if (step.kind === 'decided') return resolved(step.decision);
      // One after another: later reads reuse what earlier ones put into the facts.
      for (const read of step.reads)
        await perform(read, facts, memory, deps.reader, options.signal);
    }
  } catch (err) {
    if (isJiraError(err)) return failed('jira_okunamadi', err.jiraCode);
    if (err instanceof BitriseError) return failed(err.code, err.reason);
    throw err;
  }
  throw new Error('build seçimi sonlanmadı');
}

function resolved({ picked, ...decision }: SelectionDecision): ResolvedBuild {
  return {
    result: { ...decision, build: picked && buildInfoOf(picked) },
    picked,
    failure: null,
  };
}

const failed = (code: AppResolveCode, failure: string): ResolvedBuild => ({
  result: {
    code,
    build: null,
    source: null,
    warnings: [],
    candidates: [],
    questionReason: null,
  },
  picked: null,
  failure,
});

/** Does one read and puts its answer where `SelectionRead` says; "none" is an answer too. */
async function perform(
  read: SelectionRead,
  facts: SelectionFacts,
  memory: Memory,
  reader: BitriseReader,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { appSlug } = read;
  const branchBuilds = async (branch: string): Promise<readonly BitriseBuild[]> => {
    const known = facts.branchBuilds.get(branch);
    if (known) return known;
    const builds = await reader.builds({ appSlug, branch, limit: LISTED_BUILDS }, signal);
    facts.branchBuilds.set(branch, builds);
    return builds;
  };
  const latestBuilds = async (): Promise<readonly BitriseBuild[]> =>
    (memory.latestBuilds ??= await reader.builds({ appSlug, limit: LISTED_BUILDS }, signal));
  const artifacts = async (buildSlug: string) => {
    const known = facts.artifacts.get(buildSlug);
    if (known) return known;
    const files = await reader.artifacts({ appSlug, buildSlug }, signal);
    facts.artifacts.set(buildSlug, files);
    return files;
  };
  /** The build a file belongs to; null when it is in none of the builds looked through. */
  const buildOfArtifact = async (
    artifactSlug: string,
    branches: readonly string[],
  ): Promise<BitriseBuild | null> => {
    const searched = new Set<string>();
    const sources = [...branches.map((branch) => () => branchBuilds(branch)), latestBuilds];
    // A build can fail after it has uploaded its file, but that is the rarer case: failed builds
    // are opened only after the successful ones of every source. A list is read when it is needed,
    // and only once.
    for (const successful of [true, false])
      for (const source of sources)
        for (const build of await source()) {
          if ((build.status === 'success') !== successful || searched.has(build.buildSlug))
            continue;
          if (searched.size >= SEARCHED_BUILDS) return null;
          searched.add(build.buildSlug);
          const files = await artifacts(build.buildSlug);
          if (files.some((file) => file.artifactSlug === artifactSlug)) return build;
        }
    return null;
  };
  const numberedBuild = async (
    buildNumber: number,
    branches: readonly string[],
  ): Promise<BitriseBuild | null> => {
    for (const branch of branches) {
      const found = (await branchBuilds(branch)).find((b) => b.buildNumber === buildNumber);
      if (found) return found;
    }
    const [found] = await reader.builds({ appSlug, buildNumber, limit: LISTED_BUILDS }, signal);
    return found ?? null;
  };

  switch (read.kind) {
    case 'build': {
      const build = await reader.build({ appSlug, buildSlug: read.buildSlug }, signal);
      // Bitrise is taken to answer 404 also for an app the token does not see. A list of the app
      // tells the two apart (it fails with `yetki_yok`), so one is read before "no such build" is
      // believed, unless one was read already.
      if (build === null && facts.branchBuilds.size === 0) await latestBuilds();
      facts.builds.set(read.buildSlug, build);
      return;
    }
    case 'branch_builds':
      await branchBuilds(read.branch);
      return;
    case 'artifacts':
      await artifacts(read.buildSlug);
      return;
    case 'artifact_build':
      facts.artifactBuilds.set(
        read.artifactSlug,
        await buildOfArtifact(read.artifactSlug, read.branches),
      );
      return;
    case 'build_number':
      facts.numberedBuilds.set(
        read.buildNumber,
        await numberedBuild(read.buildNumber, read.branches),
      );
      return;
  }
}
