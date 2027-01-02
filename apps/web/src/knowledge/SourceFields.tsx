import type {
  KnowledgeLogicalArea,
  KnowledgeSourceKind,
  SourceContentPolicy,
} from '@studio/contracts';
import { useId } from 'react';
import { Select } from '../ds';
import { t } from '../i18n';
import {
  AREAS,
  CODE_DOCS,
  CODE_DOCS_ORDER,
  CONTENT_POLICY,
  radioLabel,
  radioLabelTall,
  type KnowledgeCodeDocs,
} from './labels';
import type { MaskSwitches } from './types';

/**
 * The source settings the add and the edit dialogs share (area, content policy, masking,
 * code documents). `prefix` keeps each dialog's test ids its own (`knowledge-add-…`,
 * `knowledge-edit-…`).
 */
type Prefix = 'knowledge-add' | 'knowledge-edit';

const legend = 'mb-1.5 text-xs font-medium text-fg-secondary';
const radio = 'size-3.5 shrink-0 accent-brand';

export function FieldError({ text, testId }: { text: string | undefined; testId: string }) {
  return text ? (
    <p className="text-xs whitespace-pre-line text-failure" role="alert" data-testid={testId}>
      {text}
    </p>
  ) : null;
}

export function AreaField({
  value,
  onChange,
  disabled,
  prefix,
}: {
  value: KnowledgeLogicalArea;
  onChange(area: KnowledgeLogicalArea): void;
  disabled: boolean;
  prefix: Prefix;
}) {
  const labelId = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className="text-xs font-medium text-fg-secondary">
        {t('knowledge.sources.area')}
      </span>
      <Select<KnowledgeLogicalArea>
        value={value}
        onValueChange={onChange}
        options={AREAS.map((area) => ({ value: area, label: t(`knowledge.area.${area}`) }))}
        aria-labelledby={labelId}
        disabled={disabled}
        className="min-w-64"
        data-testid={`${prefix}-area`}
      />
      <p className="text-xs text-fg-muted">{t('knowledge.add.areaHint')}</p>
    </div>
  );
}

/**
 * The content policy: no default (K-183), so nothing is checked until the owner picks. A `git`
 * source is always `local_only` (K-200): there is no choice, and it is said as fixed.
 * `codeExternal` (K-317): `local_only` no longer means "verified local profile only".
 */
export function PolicyField({
  kind,
  value,
  onChange,
  disabled,
  error,
  prefix,
  codeExternal = false,
}: {
  kind: KnowledgeSourceKind | null;
  value: SourceContentPolicy | null;
  onChange(policy: SourceContentPolicy): void;
  disabled: boolean;
  error: string | undefined;
  prefix: Prefix;
  codeExternal?: boolean;
}) {
  const name = useId();
  if (kind === 'git')
    return (
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-xs font-medium text-fg-secondary">
          {t('jira.contentPolicy.label')}
        </span>
        <p
          className="text-sm text-fg"
          data-testid={`${prefix}-policy-fixed`}
          data-policy="local_only"
        >
          {t(CONTENT_POLICY.local_only.labelKey)}
        </p>
        <p className="text-xs text-pretty text-fg-muted">
          {t(
            codeExternal
              ? 'knowledge.add.policyFixedGitCodeExternal'
              : 'knowledge.add.policyFixedGit',
          )}
        </p>
        <FieldError text={error} testId={`${prefix}-policy-error`} />
      </div>
    );
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled}>
      <legend className={legend}>{t('jira.contentPolicy.label')}</legend>
      {/* K-467: two equal columns, under the two columns of the source types. */}
      <div className="grid grid-cols-1 gap-1.5 @sm:grid-cols-2">
        {(['external_model_allowed', 'local_only'] as const).map((option) => (
          <label key={option} className={radioLabelTall}>
            <input
              type="radio"
              name={name}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              className={radio}
              data-testid={`${prefix}-policy-${option}`}
            />
            {t(CONTENT_POLICY[option].labelKey)}
          </label>
        ))}
      </div>
      <p className="text-xs text-pretty text-fg-muted">
        {t(
          value === 'local_only'
            ? codeExternal
              ? 'knowledge.add.policyNote.local_only_code_external'
              : 'knowledge.add.policyNote.local_only'
            : value === 'external_model_allowed'
              ? 'knowledge.add.policyNote.external_model_allowed'
              : 'knowledge.add.policyNote.none',
        )}
      </p>
      <FieldError text={error} testId={`${prefix}-policy-error`} />
    </fieldset>
  );
}

/** The two masking switches (K-187), both off unless the owner turns them on. */
export function MaskField({
  value,
  onChange,
  disabled,
  prefix,
}: {
  value: MaskSwitches;
  onChange(mask: MaskSwitches): void;
  disabled: boolean;
  prefix: Prefix;
}) {
  const noteId = useId();
  const row = 'flex items-center gap-2 text-sm text-fg';
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-1.5"
      disabled={disabled}
      aria-describedby={noteId}
      data-testid={`${prefix}-mask`}
    >
      <legend className={legend}>{t('knowledge.sources.mask.title')}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        <label className={row}>
          <input
            type="checkbox"
            checked={value.maskSecrets}
            onChange={(event) => onChange({ ...value, maskSecrets: event.target.checked })}
            className={radio}
            data-testid={`${prefix}-mask-secrets`}
          />
          {t('knowledge.sources.mask.secrets')}
        </label>
        <label className={row}>
          <input
            type="checkbox"
            checked={value.maskPersonalData}
            onChange={(event) => onChange({ ...value, maskPersonalData: event.target.checked })}
            className={radio}
            data-testid={`${prefix}-mask-personal`}
          />
          {t('knowledge.sources.mask.personal')}
        </label>
      </div>
      <p id={noteId} className="text-xs text-fg-muted" data-testid={`${prefix}-mask-note`}>
        {t('knowledge.sources.mask.note')}
      </p>
    </fieldset>
  );
}

/** K-202, `git` only: when the local model writes documents from code. */
export function CodeDocsField({
  value,
  onChange,
  disabled,
  prefix,
}: {
  value: KnowledgeCodeDocs;
  onChange(value: KnowledgeCodeDocs): void;
  disabled: boolean;
  prefix: Prefix;
}) {
  const name = useId();
  const noteId = useId();
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-1.5"
      disabled={disabled}
      aria-describedby={noteId}
      data-testid={`${prefix}-code-docs`}
    >
      <legend className={legend}>{t('knowledge.codeDocs.title')}</legend>
      {/* K-467: three chips fit one line in the full dialog; in a phone's they stack whole. */}
      <div className="grid grid-cols-1 gap-1.5 @sm:flex @sm:flex-wrap">
        {CODE_DOCS_ORDER.map((option) => (
          <label key={option} className={radioLabel}>
            <input
              type="radio"
              name={name}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              className={radio}
              data-testid={`${prefix}-code-docs-${option}`}
            />
            {t(CODE_DOCS[option].labelKey)}
          </label>
        ))}
      </div>
      <p id={noteId} className="text-xs text-pretty text-fg-muted">
        {t(`knowledge.codeDocs.note.${value}`)}
      </p>
    </fieldset>
  );
}
