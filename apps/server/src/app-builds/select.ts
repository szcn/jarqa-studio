import type {
  AppAcquireQuestionReason,
  AppBuildCandidate,
  AppBuildDefinition,
  AppBuildInfo,
  AppBuildPlatform,
  AppBuildSource,
  AppBuildWarning,
  AppBuildWarningCode,
  AppResolveCode,
} from '@studio/contracts';
import { APP_BUILD_CANDIDATES_MAX } from '@studio/contracts';
import { branchNames } from './definitions.ts';
import type { BitriseArtifact, BitriseBuild, BitriseRef } from './types.ts';

/*
 * Which build is tested (`docs/APP-BUILDS.md`). A pure function: no network,
 * no clock. It is given what is known so far and answers either with a decision or with the reads
 * it still needs; the caller (`resolve.ts`) performs them, adds the answers to the facts and asks
 * again:
 *
 *   const facts = emptyFacts();
 *   for (;;) {
 *     const step = selectBuild({ definitions, request, refs, refsIncomplete, facts });
 *     if (step.kind === 'decided') return step.decision;
 *     for (const read of step.reads) …   // perform it, then facts.<map>.set(<id>, <answer>)
 *   }
 *
 * Every read is asked for once, so the loop ends. Only the Android app is ever read.
 */

export interface SelectionRequest {
  issueKey: string;
  platform?: AppBuildPlatform | undefined;
  buildNumber?: number | undefined;
}

export type SelectionRead =
  /** → `facts.builds` by `buildSlug`; null when Bitrise has no such build. */
  | { kind: 'build'; appSlug: string; buildSlug: string }
  /**
   * The build an install link belongs to → `facts.artifactBuilds` by `artifactSlug`. The sources
   * are `branches`, in this order, then the app's latest builds. Look through the artifacts of the
   * successful builds of every source first, then of the others; at most 20 builds in all. Null when
   * it is in none of them: never a guess. The artifact lists read on the way can be put into
   * `facts.artifacts` too.
   */
  | { kind: 'artifact_build'; appSlug: string; artifactSlug: string; branches: string[] }
  /** The branch's last 50 builds, of every workflow → `facts.branchBuilds` by `branch`. */
  | { kind: 'branch_builds'; appSlug: string; branch: string }
  /**
   * → `facts.numberedBuilds` by `buildNumber`. Look on `branches` first, then with the API's
   * number filter; null when there is no such build.
   */
  | { kind: 'build_number'; appSlug: string; buildNumber: number; branches: string[] }
  /** → `facts.artifacts` by `buildSlug`; empty when there are none (expired). */
  | { kind: 'artifacts'; appSlug: string; buildSlug: string };

export interface SelectionFacts {
  builds: Map<string, BitriseBuild | null>;
  artifactBuilds: Map<string, BitriseBuild | null>;
  branchBuilds: Map<string, readonly BitriseBuild[]>;
  numberedBuilds: Map<number, BitriseBuild | null>;
  artifacts: Map<string, readonly BitriseArtifact[]>;
}

export const emptyFacts = (): SelectionFacts => ({
  builds: new Map(),
  artifactBuilds: new Map(),
  branchBuilds: new Map(),
  numberedBuilds: new Map(),
  artifacts: new Map(),
});

export interface PickedBuild {
  app: AppBuildDefinition;
  build: BitriseBuild;
  /** The APK to download; its package is on the app's permission list. */
  artifact: BitriseArtifact;
}

export interface SelectionDecision {
  /** Never `jira_okunamadi`, `yetki_yok` or `bitrise_ulasilamadi`: those are the caller's. */
  code: Exclude<AppResolveCode, 'jira_okunamadi' | 'yetki_yok' | 'bitrise_ulasilamadi'>;
  /** Only with `secildi`. */
  picked: PickedBuild | null;
  source: AppBuildSource | null;
  warnings: AppBuildWarning[];
  /** Only with `secim_gerekli`. */
  candidates: AppBuildCandidate[];
  questionReason: AppAcquireQuestionReason | null;
}

export type SelectionStep =
  { kind: 'read'; reads: SelectionRead[] } | { kind: 'decided'; decision: SelectionDecision };

export interface SelectionInput {
  definitions: readonly AppBuildDefinition[];
  request: SelectionRequest;
  refs: readonly BitriseRef[];
  refsIncomplete: boolean;
  facts: SelectionFacts;
}

/** What a build is good for, seen through its files. */
type Verdict =
  | { kind: 'usable'; artifact: BitriseArtifact }
  /** Its package is not on the permission list (production), or is unknown. */
  | { kind: 'foreign'; artifact: BitriseArtifact }
  | { kind: 'no_apk' }
  /** Failed or still running: it has no file to look at. */
  | { kind: 'unfinished' };

/** The links of the issue that lead to one build. */
interface Link {
  build: BitriseBuild;
  ref: BitriseRef;
}

interface Group {
  branch: string | null;
  /** Newest build first. */
  links: Link[];
}

type BranchOutcome =
  | { code: 'secildi'; build: BitriseBuild; artifact: BitriseArtifact }
  | { code: 'artifact_yok'; build: BitriseBuild }
  | { code: 'basarili_build_yok' | 'build_yok' };

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
const newestFirst = (a: BitriseBuild, b: BitriseBuild): number => b.buildNumber - a.buildNumber;
/** The newest answer over several branches; one with no usable build does not decide. */
function newestOutcome(outcomes: ReadonlyArray<BranchOutcome | undefined>): BranchOutcome {
  let best: Extract<BranchOutcome, { build: BitriseBuild }> | null = null;
  for (const outcome of outcomes)
    if (outcome && 'build' in outcome)
      if (!best || outcome.build.buildNumber > best.build.buildNumber) best = outcome;
  const unfinished = outcomes.some((outcome) => outcome?.code === 'basarili_build_yok');
  return best ?? { code: unfinished ? 'basarili_build_yok' : 'build_yok' };
}
/** Bitrise gives short or full hashes; an unknown commit is never "the same". */
const sameCommit = (a: BitriseBuild, b: BitriseBuild): boolean =>
  a.commit !== null &&
  b.commit !== null &&
  (a.commit.startsWith(b.commit) || b.commit.startsWith(a.commit));
/** The files and builds some links point to. A link is in it when its file (else its build) is. */
class Targets {
  readonly #ids = new Set<string>();
  static #idsOf({ artifactSlug, buildSlug }: BitriseRef): string[] {
    return [
      ...(artifactSlug === null ? [] : [`file ${artifactSlug}`]),
      ...(buildSlug === null ? [] : [`build ${buildSlug}`]),
    ];
  }
  add(ref: BitriseRef): void {
    for (const id of Targets.#idsOf(ref)) this.#ids.add(id);
  }
  has(ref: BitriseRef): boolean {
    return this.#ids.has(Targets.#idsOf(ref)[0]!);
  }
}

/** Different files and builds looked at in one resolution; no issue comes near it. */
const TARGETS_MAX = 200;

/**
 * Bounds the work, whatever is written in the comments: the links to the `TARGETS_MAX` targets
 * named most recently (the description last), each said once per issue and kind of comment.
 */
function boundedRefs(refs: readonly BitriseRef[]): { refs: readonly BitriseRef[]; cut: boolean } {
  if (refs.length <= TARGETS_MAX) return { refs, cut: false };
  const age = ({ at }: BitriseRef): string => at ?? '';
  const newest = [...refs].sort((a, b) => (age(a) < age(b) ? 1 : age(a) > age(b) ? -1 : 0));
  const targets = new Targets();
  const said = new Set<string>();
  const kept = new Set<BitriseRef>();
  let count = 0;
  let cut = false;
  for (const ref of newest) {
    if (!targets.has(ref)) {
      if (count >= TARGETS_MAX) {
        cut = true;
        continue;
      }
      count += 1;
    }
    targets.add(ref);
    const { kind, buildSlug, artifactSlug, issueKey, branchKey } = ref;
    const words = [kind, buildSlug, artifactSlug, issueKey, branchKey].join(' ');
    if (said.has(words)) continue;
    said.add(words);
    kept.add(ref);
  }
  return { refs: refs.filter((ref) => kept.has(ref)), cut };
}

export function selectBuild(input: SelectionInput): SelectionStep {
  const { definitions, request, refs, facts } = input;
  const reads: SelectionRead[] = [];
  const asked = new Set<string>();
  /** Asks for a read once per step; `id` tells reads of one kind apart. */
  const ask = (id: string, read: SelectionRead): void => {
    if (asked.has(`${read.kind} ${id}`)) return;
    asked.add(`${read.kind} ${id}`);
    reads.push(read);
  };
  const warnings: AppBuildWarning[] = [];
  let incomplete = input.refsIncomplete;

  const warn = (code: AppBuildWarningCode, buildNumbers: number[] = []): void => {
    warnings.push({ code, buildNumbers: buildNumbers.slice(0, 10) });
  };
  const decided = (
    code: SelectionDecision['code'],
    more: Partial<SelectionDecision> = {},
  ): SelectionStep => {
    if (incomplete) warn('jira_eksik_okundu');
    return {
      kind: 'decided',
      decision: {
        code,
        picked: null,
        source: null,
        candidates: [],
        questionReason: null,
        ...more,
        // That code is the reason itself: the warning would only repeat it.
        warnings: warnings.filter(
          (warning) => code !== 'platform_desteklenmiyor' || warning.code !== 'ios_desteklenmiyor',
        ),
      },
    };
  };
  const pending = (): SelectionStep => ({ kind: 'read', reads });

  /* Rules 1 and 2: only the apps in the definition file; of those, only Android. */
  const app = definitions.find((definition) => definition.platform === 'android');
  if (request.platform === 'ios' || !app) return decided('platform_desteklenmiyor');
  const known = refs.filter((ref) => definitions.some(({ slug }) => slug === ref.appSlug));
  if (known.length === 0 && refs.length > 0) return decided('izinsiz_uygulama');
  if (known.length < refs.length) warn('baska_uygulama_atlandi');
  const allAndroidRefs = known.filter((ref) => ref.appSlug === app.slug);
  const { refs: androidRefs, cut } = boundedRefs(allAndroidRefs);
  if (cut) incomplete = true;
  const hasIosLink = allAndroidRefs.length < known.length;
  if (hasIosLink) {
    if (androidRefs.length === 0 && request.platform !== 'android')
      return decided('platform_desteklenmiyor');
    warn('ios_desteklenmiyor');
  }

  const appSlug = app.slug;
  /** Other issues are looked for on their main branch only: every branch is a request. */
  const keyBranch = (key: string): string => branchNames(app, key)[0]!;
  const ownBranches = branchNames(app, request.issueKey);
  const mainBranch = ownBranches[0]!;
  const onOwnBranch = ({ branch }: BitriseBuild): boolean =>
    branch !== null && ownBranches.includes(branch);
  /** Where this issue's builds are expected; the comment's own branch first. */
  const hintBranches = unique([
    ...androidRefs.flatMap((ref) => (ref.branchKey === null ? [] : [keyBranch(ref.branchKey)])),
    ...androidRefs.map((ref) => keyBranch(ref.issueKey)),
    mainBranch,
  ]);

  /* Known facts; each asks for what is missing and answers undefined until it is there. */
  const branchBuilds = (branch: string): readonly BitriseBuild[] | undefined => {
    const list = facts.branchBuilds.get(branch);
    if (!list) ask(branch, { kind: 'branch_builds', appSlug, branch });
    return list;
  };
  /** The branch's test builds (rule 6); production and unknown workflows are left out. */
  const testBuilds = (branch: string | null): readonly BitriseBuild[] | undefined =>
    branch === null
      ? []
      : branchBuilds(branch)?.filter(
          ({ workflow }) => workflow !== null && app.workflows.includes(workflow),
        );
  const verdictOf = (build: BitriseBuild, linkedFile: string | null): Verdict | undefined => {
    if (build.status !== 'success') return { kind: 'unfinished' };
    const artifacts = facts.artifacts.get(build.buildSlug);
    if (!artifacts) {
      const { buildSlug } = build;
      ask(buildSlug, { kind: 'artifacts', appSlug, buildSlug });
      return undefined;
    }
    const files = artifacts.filter((artifact) => artifact.kind === 'apk');
    const allowed = ({ packageName }: BitriseArtifact): boolean =>
      packageName !== null && app.packages.includes(packageName);
    const file =
      files.find((artifact) => artifact.artifactSlug === linkedFile) ??
      files.find(allowed) ??
      files[0];
    if (!file) return { kind: 'no_apk' };
    return { kind: allowed(file) ? 'usable' : 'foreign', artifact: file };
  };
  /** Of these builds, the ones newer than the picked one that could not be used (rule 7). */
  const newerUnusable = (picked: BitriseBuild, builds: readonly BitriseBuild[]): number[] =>
    builds
      .filter(
        (build) =>
          build.buildNumber > picked.buildNumber &&
          !sameCommit(build, picked) &&
          (build.status !== 'success' || facts.artifacts.has(build.buildSlug)),
      )
      .sort(newestFirst)
      .map((build) => build.buildNumber);

  /* A number the user chose: rules 3, 5 and 6 do not apply, the permission list does. */
  if (request.buildNumber !== undefined) {
    const { buildNumber } = request;
    const build = facts.numberedBuilds.get(buildNumber);
    if (build === undefined) {
      ask('', { kind: 'build_number', appSlug, buildNumber, branches: hintBranches });
      return pending();
    }
    if (build === null) return decided('build_yok');
    const verdict = verdictOf(build, null);
    if (!verdict) return pending();
    if (verdict.kind === 'unfinished') return decided('basarili_build_yok');
    if (verdict.kind === 'no_apk') return decided('artifact_yok');
    if (verdict.kind === 'foreign') return decided('uretim_paketi');
    const siblings = testBuilds(build.branch);
    if (!siblings) return pending();
    if (!onOwnBranch(build)) warn('farkli_dal');
    // A newer successful build is the user's own choice not to take.
    const newer = newerUnusable(
      build,
      siblings.filter(({ status }) => status !== 'success'),
    );
    if (newer.length > 0) warn('guncel_olmayabilir', newer);
    return decided('secildi', {
      picked: { app, build, artifact: verdict.artifact },
      source: 'user',
    });
  }

  /**
   * Rule 6 for one branch: the newest successful test build, never older than `anchor` (the newest
   * linked build that succeeded). When the anchor's file is gone and nothing newer is usable, the
   * answer is "no file", not an older build.
   */
  const bestOn = (
    branch: string | null,
    links: readonly Link[],
    anchor: Link | null,
  ): BranchOutcome | undefined => {
    const siblings = testBuilds(branch);
    if (!siblings) return undefined;
    const linked = new Map(links.map((link) => [link.build.buildSlug, link]));
    const pool = [
      ...links.map((link) => link.build),
      ...siblings.filter(({ buildSlug }) => !linked.has(buildSlug)),
    ].sort(newestFirst);
    for (const build of pool) {
      const link = linked.get(build.buildSlug);
      const verdict = verdictOf(build, link?.ref.artifactSlug ?? null);
      if (!verdict) return undefined;
      if (verdict.kind === 'usable') return { code: 'secildi', build, artifact: verdict.artifact };
      if (verdict.kind === 'no_apk' && (link !== undefined || anchor === null))
        return { code: 'artifact_yok', build };
    }
    const onlyUnfinished = pool.length > 0 && pool.every(({ status }) => status !== 'success');
    return { code: onlyUnfinished ? 'basarili_build_yok' : 'build_yok' };
  };

  /*
   * Rule 8: no link, so the issue's own branches. All of them are always read: an older build on the
   * main branch must not hide a newer one on another.
   */
  if (androidRefs.length === 0) {
    const outcomes = ownBranches.map((branch) => bestOn(branch, [], null));
    if (reads.length > 0) return pending();
    const outcome = newestOutcome(outcomes);
    // Rule 2 for `platform: android`: only now is it known that the issue has nothing but iOS.
    if (outcome.code === 'build_yok' && hasIosLink) return decided('platform_desteklenmiyor');
    if (outcome.code !== 'secildi') return decided(outcome.code);
    warn('link_yok_daldan');
    if (outcomes.filter((entry) => entry?.code === 'secildi').length > 1) warn('farkli_dal');
    const newer = newerUnusable(
      outcome.build,
      ownBranches.flatMap((branch) => testBuilds(branch) ?? []),
    );
    if (newer.length > 0) warn('guncel_olmayabilir', newer);
    return decided('secildi', {
      picked: { app, build: outcome.build, artifact: outcome.artifact },
      source: 'branch',
    });
  }

  /* Rule 3: the links by which a person points to a file or build the automatic comments do not. */
  const templates = androidRefs.filter((ref) => ref.kind === 'template');
  const manuals = androidRefs.filter((ref) => ref.kind === 'manual');
  const automatic = new Targets();
  for (const ref of templates) automatic.add(ref);
  const personal = templates.length === 0 ? [] : manuals.filter((ref) => !automatic.has(ref));

  /* The builds behind the links. A branch list answers many links with one read. */
  for (const ref of androidRefs)
    if (ref.buildSlug !== null && ref.branchKey !== null) branchBuilds(keyBranch(ref.branchKey));
  if (reads.length > 0) return pending();
  const listed = new Map(
    [...facts.branchBuilds.values()].flat().map((build) => [build.buildSlug, build]),
  );
  /** File → its build, where an automatic comment names both. */
  const buildOfFile = new Map(
    templates.toReversed().map((ref) => [ref.artifactSlug, ref.buildSlug]),
  );
  const buildOf = (ref: BitriseRef): BitriseBuild | null | undefined => {
    const buildSlug = ref.buildSlug ?? buildOfFile.get(ref.artifactSlug) ?? null;
    if (buildSlug === null) return facts.artifactBuilds.get(ref.artifactSlug!);
    return listed.get(buildSlug) ?? facts.builds.get(buildSlug);
  };
  for (const { buildSlug } of androidRefs)
    if (buildSlug !== null && !listed.has(buildSlug) && !facts.builds.has(buildSlug))
      ask(buildSlug, { kind: 'build', appSlug, buildSlug });
  if (reads.length > 0) return pending();
  const branches = unique([
    ...androidRefs.flatMap((ref) => buildOf(ref)?.branch ?? []),
    ...hintBranches,
    ...ownBranches,
  ]);
  for (const ref of androidRefs) {
    const { artifactSlug } = ref;
    if (artifactSlug !== null && buildOf(ref) === undefined)
      ask(artifactSlug, { kind: 'artifact_build', appSlug, artifactSlug, branches });
  }
  if (reads.length > 0) return pending();

  const links = new Map<string, Link>();
  const missing: BitriseRef[] = [];
  const lost = new Targets();
  // The automatic comment first: it names both the build and its file.
  for (const ref of [...templates, ...manuals]) {
    const build = buildOf(ref);
    if (!build) {
      if (!lost.has(ref)) missing.push(ref);
      lost.add(ref);
    } else if (!links.has(build.buildSlug)) links.set(build.buildSlug, { build, ref });
  }
  const groups: Group[] = [];
  const groupOf = new Map<string, Group>();
  for (const link of [...links.values()].sort((a, b) => newestFirst(a.build, b.build))) {
    const { branch } = link.build;
    const known = branch === null ? undefined : groupOf.get(branch);
    if (known) {
      known.links.push(link);
      continue;
    }
    const group = { branch, links: [link] };
    groups.push(group);
    if (branch !== null) groupOf.set(branch, group);
  }

  /*
   * Rule 4. A person's links are all looked at; of the automatic ones only down to the newest that
   * is not production, because older comments of the same branch do not change the answer.
   */
  const linkVerdict = (link: Link): Verdict | undefined =>
    verdictOf(link.build, link.ref.artifactSlug);
  const scanned = groups.map((group) => {
    let anchor: Link | null = null;
    let unfinished = false;
    for (const link of group.links) {
      const verdict = linkVerdict(link);
      if (!verdict) break;
      if (verdict.kind === 'unfinished') unfinished = true;
      else if (verdict.kind !== 'foreign') {
        anchor = link;
        break;
      }
    }
    return { group, anchor, alive: anchor !== null || unfinished };
  });
  for (const link of links.values()) if (link.ref.kind === 'manual') linkVerdict(link);

  /** What the automatic comments with a known time name, the newest build first. */
  const automaticBuilds = templates
    .flatMap((ref) => {
      const build = buildOf(ref);
      return build && ref.at !== null
        ? [{ build, at: ref.at, artifactSlug: ref.artifactSlug }]
        : [];
    })
    .sort((a, b) => newestFirst(a.build, b.build));
  /**
   * Rule 3 lets a person's link go only when it is certain that an automatic comment has overtaken
   * it: one written later names a newer build of the same branch, and both files, the link's own and
   * the comment's own, can be installed. Anything unknown asks, so a comment pointing to production
   * is never dropped.
   */
  const overtaken = (ref: BitriseRef): boolean => {
    const build = buildOf(ref);
    if (ref.at === null || !build || build.branch === null) return false;
    // Not through `links`: the build's entry there can be the automatic comment's, with its file.
    if (verdictOf(build, ref.artifactSlug)?.kind !== 'usable') return false;
    for (const later of automaticBuilds) {
      if (later.build.buildNumber <= build.buildNumber) return false;
      if (later.at <= ref.at || later.build.branch !== build.branch) continue;
      const verdict = verdictOf(later.build, later.artifactSlug);
      // Asked for: one at a time, because the newest is nearly always enough.
      if (!verdict) return false;
      if (verdict.kind === 'usable') return true;
    }
    return false;
  };
  const personChose = personal.some((ref) => !overtaken(ref));
  /** Each link's own file here too, and also when an automatic comment names the same one. */
  const productionByHand = manuals.some((ref) => {
    const build = buildOf(ref);
    return !!build && verdictOf(build, ref.artifactSlug)?.kind === 'foreign';
  });
  if (reads.length > 0) return pending();

  const alive = scanned.filter((entry) => entry.alive);
  const bestOf = ({ group, anchor }: (typeof scanned)[number]) => ({
    group,
    anchor,
    outcome: bestOn(group.branch, group.links, anchor),
  });
  /*
   * Rule 3 needs no automatic comment when a person's link leads to production: a test build picked
   * instead would silently drop what that person wrote. Asked only with a test build to offer.
   */
  const productionAsked =
    !personChose &&
    productionByHand &&
    alive.length > 0 &&
    scanned.map(bestOf).some(({ outcome }) => outcome?.code === 'secildi');
  if (reads.length > 0) return pending();
  const foreign = [...links.values()].filter(
    (link) => facts.artifacts.has(link.build.buildSlug) && linkVerdict(link)?.kind === 'foreign',
  );
  const foreignBuilds = new Set(foreign.map((link) => link.build.buildSlug));
  /** The linked builds that count: on a branch with a test build, and not production themselves. */
  const aliveBuilds = new Map(
    alive
      .flatMap(({ group }) => group.links)
      .filter(({ build }) => !foreignBuilds.has(build.buildSlug))
      .map(({ build }) => [build.buildSlug, build]),
  );
  /**
   * Rule 5 for a build that cannot be found: another related issue may be about another branch. Its
   * branch is known only from the comment. An old, deleted build of an issue whose other link is
   * alive says nothing new.
   */
  const lostElsewhere = (): boolean => {
    const answered = new Set<string>();
    for (const ref of androidRefs) {
      const build = buildOf(ref);
      if (build && aliveBuilds.has(build.buildSlug)) answered.add(ref.issueKey);
    }
    const aliveBranches = new Set(alive.map(({ group }) => group.branch));
    return androidRefs.some(
      (ref) =>
        !buildOf(ref) &&
        !answered.has(ref.issueKey) &&
        (ref.branchKey === null || !aliveBranches.has(keyBranch(ref.branchKey))),
    );
  };
  const reason: AppAcquireQuestionReason | null =
    personChose || productionAsked
      ? 'insan_yorumu'
      : alive.length === 0 && foreign.length > 0
        ? 'yalniz_uretim'
        : alive.length > 0 &&
            androidRefs.every((ref) => ref.relation === 'related') &&
            (alive.length > 1 || lostElsewhere())
          ? 'bagli_isler_farkli'
          : null;

  if (reason === null && alive.length === 0) return decided('build_yok');

  const outcomes = (reason === null ? alive : scanned).map(bestOf);
  if (reads.length > 0) return pending();

  if (reason !== null) {
    const candidates: AppBuildCandidate[] = [];
    const add = (
      build: BitriseBuild,
      file: string | null,
      origin: AppBuildCandidate['origin'],
      issueKey: string | null,
    ): void => {
      const verdict = verdictOf(build, file);
      const artifact = verdict && 'artifact' in verdict ? verdict.artifact : null;
      candidates.push({
        buildNumber: build.buildNumber,
        branch: build.branch,
        commit: build.commit,
        packageName: artifact?.packageName ?? null,
        versionName: artifact?.versionName ?? null,
        status: build.status,
        origin,
        issueKey,
        installable: verdict?.kind === 'usable',
      });
    };
    for (const { group, anchor, outcome } of outcomes) {
      for (const { build, ref } of group.links)
        if (ref.kind === 'manual' || !anchor || build.buildNumber >= anchor.build.buildNumber)
          add(build, ref.artifactSlug, ref.kind, ref.issueKey);
      if (outcome?.code === 'secildi' && !links.has(outcome.build.buildSlug))
        add(outcome.build, null, 'branch', null);
    }
    for (const ref of missing)
      candidates.push({
        buildNumber: null,
        branch: null,
        commit: null,
        packageName: null,
        versionName: null,
        status: 'missing',
        origin: ref.kind,
        issueKey: ref.issueKey,
        installable: false,
      });
    // The question is about the person's link, so that one is never cut off the list.
    const weight = (candidate: AppBuildCandidate): number =>
      (candidate.origin === 'manual' ? 2 : 0) + (candidate.installable ? 1 : 0);
    const byNumber = (a: AppBuildCandidate, b: AppBuildCandidate): number =>
      (b.buildNumber ?? 0) - (a.buildNumber ?? 0);
    return decided('secim_gerekli', {
      questionReason: reason,
      candidates: candidates
        .sort((a, b) => weight(b) - weight(a) || byNumber(a, b))
        .slice(0, APP_BUILD_CANDIDATES_MAX)
        .sort(byNumber),
    });
  }

  if (foreign.length > 0)
    warn(
      'uretim_linki_atlandi',
      foreign.map((link) => link.build.buildNumber),
    );
  if (missing.length > 0) warn('link_build_bulunamadi');

  const best = newestOutcome(outcomes.map(({ outcome }) => outcome));
  if (best.code !== 'secildi') return decided(best.code);
  const { build, artifact } = best;
  const { group } = outcomes.find(({ outcome }) => outcome === best)!;
  if (alive.length > 1 || !onOwnBranch(build)) warn('farkli_dal');
  /*
   * What the picked build overrides: the branch's newest link when the build is not linked at all,
   * and every older build a person pointed to, also when an automatic comment names it too.
   */
  const newestLink = group.links.find((link) => !foreignBuilds.has(link.build.buildSlug));
  const overridden = [
    ...(newestLink && !links.has(build.buildSlug) ? [newestLink.build] : []),
    ...manuals.flatMap((ref) => aliveBuilds.get(buildOf(ref)?.buildSlug ?? '') ?? []),
  ]
    .map(({ buildNumber }) => buildNumber)
    .filter((buildNumber) => buildNumber < build.buildNumber);
  if (overridden.length > 0)
    warn(
      'yorumdakinden_yeni',
      unique(overridden).sort((a, b) => b - a),
    );
  const newer = newerUnusable(build, [
    ...aliveBuilds.values(),
    ...alive
      .flatMap(({ group: { branch } }) => testBuilds(branch) ?? [])
      .filter(({ buildSlug }) => !links.has(buildSlug)),
  ]);
  if (newer.length > 0) warn('guncel_olmayabilir', newer);
  return decided('secildi', {
    picked: { app, build, artifact },
    source: group.links.some(({ ref }) => ref.relation === 'issue') ? 'issue' : 'related',
  });
}

/** The picked build in the contract's shape; the checksum is known only after the download. */
export const buildInfoOf = ({ app, build, artifact }: PickedBuild): AppBuildInfo => ({
  appSlug: app.slug,
  appTitle: app.title,
  platform: app.platform,
  packageName: artifact.packageName!,
  versionName: artifact.versionName,
  versionCode: artifact.versionCode,
  buildNumber: build.buildNumber,
  branch: build.branch,
  commit: build.commit,
  sha256: null,
  sizeBytes: artifact.sizeBytes,
});
