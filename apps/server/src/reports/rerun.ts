/**
 * What a rerun of a run will do (`docs/REPORTS.md`, "Yeniden koşu"). A rerun is a model-less
 * replay of the RECORDED steps, so the recorded agent and skill versions are what it repeats;
 * this module says, per definition, whether that recorded version still exists, and how the
 * side-effect permission stands against the environment AS IT IS NOW. It changes nothing.
 */
import type {
  Environment,
  RerunCasePrediction,
  RerunDefinitionStatus,
  RerunMissingVersionMode,
  RerunPlan,
  RunSnapshot,
  TestCase,
  TestRun,
} from '@studio/contracts';

import type { CasePrediction } from '../execution/rerun-predict.ts';

export interface RerunPlanInput {
  run: TestRun;
  snapshot: RunSnapshot;
  cases: readonly TestCase[];
  /** The registered environment of the run's address as it is now; null when it is gone. */
  environment: Environment | null;
  environmentProblem: string | null;
  request: {
    scope: 'all' | 'failed';
    caseIds?: readonly string[] | undefined;
    allowSideEffects: boolean;
    onMissingVersion?: RerunMissingVersionMode | undefined;
  };
  /**
   * The engine's own per-case rules (`predictRerun`), for the cases that will be part of the
   * rerun, in source order, with the effective side-effect permission.
   */
  predict(caseIds: readonly string[], allowSideEffects: boolean): CasePrediction[];
}

/** Cases whose agent, or one of whose agent's skills, has a recorded version that is gone. */
function casesOnMissingDefinitions(
  selected: readonly TestCase[],
  definitions: readonly RerunDefinitionStatus[],
  snapshot: RunSnapshot,
): string[] {
  const missing = definitions.filter((d) => d.status === 'recorded_missing');
  if (missing.length === 0) return [];
  const missingAgents = new Set(missing.filter((d) => d.kind === 'agent').map((d) => d.name));
  const missingSkills = new Set(missing.filter((d) => d.kind === 'skill').map((d) => d.name));
  return selected
    .filter(
      (c) =>
        (c.agentId !== null && missingAgents.has(c.agentId)) ||
        snapshot.skills.some(
          (skill) =>
            missingSkills.has(skill.name) &&
            (skill.agentId === null || skill.agentId === c.agentId),
        ),
    )
    .map((c) => c.id);
}

function definitionStatus(item: RunSnapshot['agents'][number]): RerunDefinitionStatus {
  const label = `${item.kind === 'agent' ? 'Ajan' : 'Skill'} "${item.name}"`;
  const base = {
    kind: item.kind,
    name: item.name,
    recordedVersion: item.version,
    recordedRevision: item.revision,
    drift: item.drift,
    currentRevision: item.currentRevision,
  };
  if (item.source !== 'recorded')
    return {
      ...base,
      status: 'not_recorded',
      message: `${label}: koşu anındaki sürüm saklanmamıştı (FAZ 6 öncesi koşu). Yeniden koşu kayıtlı adımları yineler; tanım kullanılmaz.`,
    };
  if (item.drift === 'deleted')
    return {
      ...base,
      status: 'recorded_missing',
      message: `${label} (revizyon ${item.revision ?? '?'}) artık kitaplıkta yok. Kayıtlı içerik koşunun anlık görüntüsünde duruyor; yeniden koşu kayıtlı adımları modelsiz yineler.`,
    };
  if (item.drift === 'unknown')
    return {
      ...base,
      status: 'recorded_missing',
      message: `${label}: kayıtlı revizyon ${item.revision ?? '?'} kitaplıkta bulunamadı. Kayıtlı içerik anlık görüntüde duruyor; yeniden koşu kayıtlı adımları modelsiz yineler.`,
    };
  return {
    ...base,
    status: 'recorded_available',
    message:
      item.drift === 'changed'
        ? `${label}: kayıtlı revizyon ${item.revision ?? '?'} kullanılır; güncel revizyon ${item.currentRevision ?? '?'} bu koşuyu etkilemez.`
        : `${label}: kayıtlı revizyon ${item.revision ?? '?'} güncel tanımla aynı.`,
  };
}

export function buildRerunPlan(input: RerunPlanInput): RerunPlan {
  const { run, snapshot, cases, environment, request } = input;
  const selected =
    request.caseIds !== undefined
      ? cases.filter((c) => request.caseIds?.includes(c.id))
      : request.scope === 'failed'
        ? cases.filter((c) => c.result === 'failed' || c.result === 'error')
        : [...cases];
  const withSideEffects = selected.filter((c) => c.hasSideEffects).length;
  const definitions = [...snapshot.agents, ...snapshot.skills].map(definitionStatus);
  const excludable = casesOnMissingDefinitions(selected, definitions, snapshot);
  const applied = request.onMissingVersion ?? 'replay_recorded';
  const excluded = new Set(applied === 'exclude_cases' ? excludable : []);
  const included = selected.filter((c) => !excluded.has(c.id));
  const allows = environment?.allowWrites === true;
  const production = environment?.kind === 'production';
  const effective = request.allowSideEffects && allows && !production;
  let note: string;
  if (!request.allowSideEffects)
    note =
      withSideEffects > 0
        ? 'Yan etkiye izin istenmedi: veri değiştiren testler "engelli" kapanır.'
        : 'Yan etkiye izin istenmedi; seçilen testlerde veri değiştiren adım yok.';
  else if (environment === null)
    note = 'Koşunun ortamı artık kayıtlı değil; yan etki izni değerlendirilemedi.';
  else if (production)
    note =
      'Ortam ŞU AN üretim olarak işaretli: yan etki izni uygulanmaz, veri değiştiren testler "engelli" kapanır.';
  else if (!allows)
    note = `Ortam ŞU AN yazmaya izin vermiyor${run.environment.allowWrites ? ' (koşu anında veriyordu)' : ''}: yan etki izni uygulanmaz, veri değiştiren testler "engelli" kapanır.`;
  else
    note = `Ortam şu an yazmaya izin veriyor${run.environment.allowWrites ? '' : ' (koşu anında vermiyordu)'}: veri değiştiren testler de yinelenir.`;
  const predicted = new Map(
    input
      .predict(
        included.map((c) => c.id),
        effective,
      )
      .map((p) => [p.caseId, p]),
  );
  const predictions: RerunCasePrediction[] = selected.map((c) => {
    const p = predicted.get(c.id);
    const common = { caseId: c.id, index: c.index, title: c.title };
    if (excluded.has(c.id) || !p)
      return {
        ...common,
        outcome: 'excluded',
        code: 'definition_missing',
        reason:
          'Testi yürüten ajanın ya da skill\'inin kayıtlı sürümü artık yok; "eksik sürümlü testleri dışarıda bırak" seçildi.',
        setupCaseIds: [],
        setupCaseId: null,
        setupCode: null,
        secretNames: [],
      };
    return { ...common, ...p };
  });
  const needsSecrets = [...new Set(predictions.flatMap((p) => p.secretNames))];
  const blocker =
    input.environmentProblem ??
    (selected.length === 0
      ? 'Yeniden yürütülecek test yok.'
      : included.length === 0
        ? 'Seçilen testlerin hepsi eksik tanım sürümü nedeniyle dışarıda bırakıldı; yeniden yürütülecek test yok.'
        : null);
  return {
    mode: 'replay',
    usesModel: false,
    note: 'Yeniden koşu, kaynak koşunun KAYITLI adımlarını modelsiz yineler: kayıt anındaki ajan ve skill sürümlerinin ürettiği adımlar aynen kullanılır, güncel tanımlar okunmaz. Kaynak koşunun kayıtları değişmez; sonuç yeni bir koşuya yazılır.',
    definitions,
    hasMissingDefinitions: definitions.some((d) => d.status === 'recorded_missing'),
    sideEffects: {
      requested: request.allowSideEffects,
      environmentAllowsWrites: allows,
      environmentKind: environment?.kind ?? null,
      recordedAllowsWrites: run.environment.allowWrites,
      effective,
      note,
    },
    cases: {
      selected: selected.length,
      withSideEffects,
      willBeBlocked: predictions.filter((p) => p.outcome === 'will_be_blocked').length,
      excluded: excluded.size,
    },
    predictions,
    needsSecrets,
    missingVersion: {
      applied,
      options: [
        {
          value: 'replay_recorded',
          label: 'Kayıtlı adımları yinele',
          excludesCaseIds: [],
          note: 'Yeniden koşu kayıtlı adımları modelsiz yineler; tanım okunmadığı için eksik sürüm sonucu etkilemez.',
        },
        {
          value: 'exclude_cases',
          label: 'Eksik sürümlü testleri dışarıda bırak',
          excludesCaseIds: excludable,
          note:
            excludable.length === 0
              ? 'Kayıtlı sürümü eksik tanıma bağlı test yok; bu seçenek bir şey değiştirmez.'
              : `${excludable.length} test, kayıtlı sürümü artık bulunmayan bir ajan ya da skill ile yürütülmüştü; yeniden koşuya alınmaz.`,
        },
      ],
    },
    blocker,
  };
}
