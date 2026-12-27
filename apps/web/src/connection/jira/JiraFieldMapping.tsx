import type { JiraConnection, JiraCriteriaField, JiraFieldInfo } from '@studio/contracts';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { jiraApi } from '../../api/jira';
import { applyJiraConnection, useJiraFields } from '../../api/jiraQueries';
import { Badge, Button, Input, Select, Skeleton } from '../../ds';
import { t } from '../../i18n';
import {
  extraFieldOptions,
  fieldTypeText,
  isTextField,
  JIRA_CRITERIA_FIELDS_MAX,
  JIRA_EXTRA_FIELDS_MAX,
  JIRA_PROJECT_KEY,
  jiraFailureText,
  mappableFields,
  sameMapping,
  type JiraFailureText,
} from './model';
import { FailureNote, Notice } from './parts';

type FieldsQuery = ReturnType<typeof useJiraFields>;

/**
 * The site's field list as both pickers below need it: asked of Jira only on request, then
 * the failure, the wait, "nothing to pick", or the picker itself (`children`).
 */
function FieldSource({
  testId,
  wanted,
  onWant,
  fields,
  hasOptions,
  emptyText,
  children,
}: {
  testId: string;
  wanted: boolean;
  onWant(): void;
  fields: FieldsQuery;
  hasOptions: boolean;
  emptyText: string;
  children: ReactNode;
}) {
  if (!wanted)
    return (
      <div>
        <Button size="sm" onClick={onWant} data-testid={`${testId}-load`}>
          {t('jira.connection.fields.load')}
        </Button>
      </div>
    );
  if (fields.isError)
    return (
      <FailureNote
        title={t('jira.connection.fields.loadError')}
        failure={jiraFailureText(fields.error)}
        testId={`${testId}-load-error`}
        actions={
          <Button size="sm" onClick={() => void fields.refetch()} data-testid={`${testId}-retry`}>
            {t('common.retry')}
          </Button>
        }
      />
    );
  if (fields.data === undefined)
    return (
      <div className="flex flex-col gap-2" aria-busy="true" data-testid={`${testId}-loading`}>
        <span className="sr-only">{t('common.loading')}</span>
        <Skeleton className="h-8 w-72" />
      </div>
    );
  if (!hasOptions)
    return (
      <p className="text-sm text-fg-muted" data-testid={`${testId}-empty`}>
        {emptyText}
      </p>
    );
  return children;
}

const optionLabel = (field: JiraFieldInfo) => `${field.name} (${field.id})`;

/** Why a field that is not text is a doubtful place for acceptance criteria. */
function typeWarning(field: JiraFieldInfo): string {
  const type = fieldTypeText(field);
  return type === null
    ? t('jira.connection.fields.typeUnknown', { name: field.name })
    : t('jira.connection.fields.typeNotText', { name: field.name, type });
}

/**
 * Which Jira field holds the acceptance criteria, and which extra custom fields are read with
 * an issue. The field list is read from the site only when the user asks for it
 * (`GET …/fields`), once for both pickers; a change is saved with `PATCH`. Field names come
 * from Jira and are shown as plain text.
 */
export function JiraFieldMapping({ connection }: { connection: JiraConnection }) {
  const testId = `jira-connection-${connection.id}-fields`;
  const titleId = useId();
  const selectLabelId = useId();
  const [wanted, setWanted] = useState(false);
  const fields = useJiraFields(connection.id, wanted);
  const [fieldId, setFieldId] = useState('');
  const [project, setProject] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<JiraFailureText | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const known = fields.data?.items ?? [];
  const options = mappableFields(known);
  const selected = options.find((option) => option.id === fieldId) ?? options[0];
  /** A mapped field the loaded list says is not text; unknown until the list is loaded. */
  const doubtful = (mapping: JiraCriteriaField) => {
    const field = known.find((item) => item.id === mapping.fieldId);
    return field !== undefined && !isTextField(field) ? field : null;
  };

  async function save(next: JiraCriteriaField[]) {
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      applyJiraConnection(
        await jiraApi.connections.update(connection.id, { criteriaFields: next }),
      );
      setNotice(t('jira.connection.fields.saved'));
      setProject('');
    } catch (cause) {
      setFailure(jiraFailureText(cause));
    } finally {
      setBusy(false);
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    if (selected === undefined) return;
    const projectKey = project.trim() === '' ? null : project.trim().toUpperCase();
    if (projectKey !== null && (projectKey.length > 30 || !JIRA_PROJECT_KEY.test(projectKey))) {
      setProblem(t('jira.connection.fields.projectInvalid'));
      return;
    }
    const mapping: JiraCriteriaField = {
      fieldId: selected.id,
      name: selected.name.trim().slice(0, 120),
      projectKey,
    };
    if (connection.criteriaFields.some((existing) => sameMapping(existing, mapping))) {
      setProblem(t('jira.connection.fields.duplicate'));
      return;
    }
    if (connection.criteriaFields.length >= JIRA_CRITERIA_FIELDS_MAX) {
      setProblem(t('jira.connection.fields.limit'));
      return;
    }
    setProblem(null);
    void save([...connection.criteriaFields, mapping]);
  }

  return (
    <>
      <section className="flex flex-col gap-3" aria-labelledby={titleId} data-testid={testId}>
        <div>
          <h4 id={titleId} className="text-xs font-medium text-fg-secondary">
            {t('jira.connection.fields.title')}
          </h4>
          <p className="mt-1 text-sm text-pretty text-fg-secondary">
            {t('jira.connection.fields.body')}
          </p>
        </div>

        {connection.criteriaFields.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid={`${testId}-none`}>
            {t('jira.connection.fields.none')}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-line-subtle rounded-sm border border-line-subtle">
            {connection.criteriaFields.map((mapping) => {
              const notText = doubtful(mapping);
              return (
                <li
                  key={`${mapping.fieldId}:${mapping.projectKey ?? ''}`}
                  className="flex flex-col gap-1 px-3 py-2"
                  data-testid={`${testId}-item`}
                  data-field={mapping.fieldId}
                  data-text={notText === null ? undefined : 'false'}
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="min-w-0 flex-1 text-sm break-words text-fg">
                      {mapping.name}
                    </span>
                    {notText === null ? null : (
                      <Badge tone="warning">{t('jira.connection.fields.notText')}</Badge>
                    )}
                    <span className="font-mono text-xs text-fg-muted">{mapping.fieldId}</span>
                    <span className="text-xs text-fg-secondary">
                      {mapping.projectKey === null
                        ? t('jira.connection.fields.allProjects')
                        : t('jira.connection.fields.projectOnly', {
                            project: mapping.projectKey,
                          })}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t('jira.connection.fields.removeLabel', { name: mapping.name })}
                      onClick={() =>
                        void save(
                          connection.criteriaFields.filter(
                            (existing) => !sameMapping(existing, mapping),
                          ),
                        )
                      }
                      data-testid={`${testId}-remove`}
                    >
                      {t('jira.connection.fields.remove')}
                    </Button>
                  </div>
                  {notText === null ? null : (
                    <p
                      className="text-sm text-pretty text-fg-secondary"
                      data-testid={`${testId}-item-warning`}
                    >
                      {typeWarning(notText)}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <FieldSource
          testId={testId}
          wanted={wanted}
          onWant={() => setWanted(true)}
          fields={fields}
          hasOptions={selected !== undefined}
          emptyText={t('jira.connection.fields.noMappable')}
        >
          {selected === undefined ? null : (
            <>
              <form
                className="flex flex-wrap items-start gap-3"
                onSubmit={add}
                noValidate
                data-testid={`${testId}-form`}
              >
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span id={selectLabelId} className="text-xs font-medium text-fg-secondary">
                    {t('jira.connection.fields.field')}
                  </span>
                  <Select
                    value={selected.id}
                    onValueChange={(next) => {
                      setFieldId(next);
                      setProblem(null);
                    }}
                    options={options.map((option) => ({
                      value: option.id,
                      label: optionLabel(option),
                    }))}
                    aria-labelledby={selectLabelId}
                    disabled={busy}
                    className="max-w-full min-w-64"
                    data-testid={`${testId}-select`}
                  />
                </div>
                <div className="min-w-0 basis-56">
                  <Input
                    label={t('jira.connection.fields.project')}
                    hint={t('jira.connection.fields.projectHint')}
                    error={problem ?? undefined}
                    value={project}
                    maxLength={30}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    disabled={busy}
                    onChange={(event) => {
                      setProject(event.target.value);
                      setProblem(null);
                    }}
                    data-testid={`${testId}-project`}
                  />
                </div>
                {/* The label is one text line (16px) plus a 6px gap above the field. */}
                <div className="pt-5.5">
                  <Button
                    type="submit"
                    loading={busy}
                    disabled={busy}
                    data-testid={`${testId}-add`}
                  >
                    {t('jira.connection.fields.add')}
                  </Button>
                </div>
              </form>
              {isTextField(selected) ? null : (
                <div
                  role="status"
                  className="flex flex-col gap-1 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
                  data-testid={`${testId}-type-warning`}
                >
                  <p className="text-sm font-medium text-fg">
                    {t('jira.connection.fields.typeWarningTitle')}
                  </p>
                  <p className="text-sm text-pretty text-fg-body">{typeWarning(selected)}</p>
                </div>
              )}
            </>
          )}
        </FieldSource>

        <Notice text={notice} testId={`${testId}-notice`} />
        {failure ? (
          <FailureNote
            title={t('jira.connection.fields.error')}
            failure={failure}
            testId={`${testId}-error`}
          />
        ) : null}
      </section>

      <JiraExtraFields
        connection={connection}
        wanted={wanted}
        onWant={() => setWanted(true)}
        fields={fields}
      />
    </>
  );
}

/**
 * The extra custom fields read with an issue (`extraFields`, an allow list of at most 20
 * `customfield_N`). Only these reach `JiraIssue.customFields`. `PATCH` takes the WHOLE list.
 */
function JiraExtraFields({
  connection,
  wanted,
  onWant,
  fields,
}: {
  connection: JiraConnection;
  wanted: boolean;
  onWant(): void;
  fields: FieldsQuery;
}) {
  const testId = `jira-connection-${connection.id}-extra`;
  const titleId = useId();
  const selectLabelId = useId();
  const [fieldId, setFieldId] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<JiraFailureText | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const chosen = connection.extraFields;
  const known = fields.data?.items ?? [];
  const options = extraFieldOptions(known, chosen);
  const selected = options.find((option) => option.id === fieldId) ?? options[0];
  const full = chosen.length >= JIRA_EXTRA_FIELDS_MAX;
  const nameOf = (id: string) => known.find((field) => field.id === id)?.name ?? null;

  async function save(next: string[]) {
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      applyJiraConnection(await jiraApi.connections.update(connection.id, { extraFields: next }));
      setNotice(t('jira.connection.extra.saved'));
      setFieldId('');
    } catch (cause) {
      setFailure(jiraFailureText(cause));
    } finally {
      setBusy(false);
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    if (selected === undefined || full || chosen.includes(selected.id)) return;
    void save([...chosen, selected.id]);
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby={titleId} data-testid={testId}>
      <div>
        <h4 id={titleId} className="text-xs font-medium text-fg-secondary">
          {t('jira.connection.extra.title')}
        </h4>
        <p className="mt-1 text-sm text-pretty text-fg-secondary">
          {t('jira.connection.extra.body')}
        </p>
        <p className="mt-1 text-sm text-pretty text-fg-secondary" data-testid={`${testId}-policy`}>
          {t(
            connection.contentPolicy === 'local_only'
              ? 'jira.connection.extra.policyLocal'
              : 'jira.connection.extra.policyExternal',
          )}
        </p>
      </div>

      {chosen.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid={`${testId}-none`}>
          {t('jira.connection.extra.none')}
        </p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-line-subtle rounded-sm border border-line-subtle">
            {chosen.map((id) => {
              const name = nameOf(id);
              return (
                <li
                  key={id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
                  data-testid={`${testId}-item`}
                  data-field={id}
                >
                  {name === null ? (
                    <span className="min-w-0 flex-1 font-mono text-sm break-all text-fg">{id}</span>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 text-sm break-words text-fg">{name}</span>
                      <span className="font-mono text-xs text-fg-muted">{id}</span>
                    </>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={t('jira.connection.extra.removeLabel', { name: name ?? id })}
                    onClick={() => void save(chosen.filter((other) => other !== id))}
                    data-testid={`${testId}-remove`}
                  >
                    {t('jira.connection.fields.remove')}
                  </Button>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-fg-muted" data-testid={`${testId}-count`}>
            {t('jira.connection.extra.count', {
              n: chosen.length,
              max: JIRA_EXTRA_FIELDS_MAX,
            })}
          </p>
        </>
      )}

      {full ? (
        <p className="text-sm text-fg-secondary" data-testid={`${testId}-limit`}>
          {t('jira.connection.extra.limit', { max: JIRA_EXTRA_FIELDS_MAX })}
        </p>
      ) : (
        <FieldSource
          testId={testId}
          wanted={wanted}
          onWant={onWant}
          fields={fields}
          hasOptions={selected !== undefined}
          emptyText={t(
            chosen.length === 0 ? 'jira.connection.extra.noCustom' : 'jira.connection.extra.noMore',
          )}
        >
          {selected === undefined ? null : (
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={add}
              noValidate
              data-testid={`${testId}-form`}
            >
              <div className="flex min-w-0 flex-col gap-1.5">
                <span id={selectLabelId} className="text-xs font-medium text-fg-secondary">
                  {t('jira.connection.extra.field')}
                </span>
                <Select
                  value={selected.id}
                  onValueChange={setFieldId}
                  options={options.map((option) => ({
                    value: option.id,
                    label: optionLabel(option),
                  }))}
                  aria-labelledby={selectLabelId}
                  disabled={busy}
                  className="max-w-full min-w-64"
                  data-testid={`${testId}-select`}
                />
              </div>
              <Button type="submit" loading={busy} disabled={busy} data-testid={`${testId}-add`}>
                {t('jira.connection.extra.add')}
              </Button>
            </form>
          )}
        </FieldSource>
      )}

      <Notice text={notice} testId={`${testId}-notice`} />
      {failure ? (
        <FailureNote
          title={t('jira.connection.extra.error')}
          failure={failure}
          testId={`${testId}-error`}
        />
      ) : null}
    </section>
  );
}
