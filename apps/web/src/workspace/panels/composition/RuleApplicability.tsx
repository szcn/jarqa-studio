import {
  NotApplicableCode,
  type ComposedRule,
  type ComposedSkill,
  type CustomizationOp,
} from '@studio/contracts';
import { useId, useState } from 'react';
import { ApiClientError } from '../../../api/client';
import { compositionsApi, type CompositionsApi } from '../../../api/compositions';
import { conflictKind } from '../../../api/conflict';
import { definitionKeys } from '../../../api/definitionQueries';
import { queryClient } from '../../../api/queries';
import { readFailureText } from '../../../api/readFailure';
import { Button, Select, Textarea, type SelectOption } from '../../../ds';
import { t } from '../../../i18n';

/*
 * FAZ 8 §7 customization (#422, K-289): the user marks a rule as not applicable here (with the
 * reason code and a short detail) or applicable again (`POST /api/compositions/:id/customize`).
 * A mandatory rule may be waived only as an explicit, recorded decision: its `reason` is a
 * required field here, and the server refuses it without one (409 `mandatory_rule_protected`).
 */
export function RuleApplicability({
  composition,
  rule,
  api = compositionsApi,
}: {
  composition: Pick<ComposedSkill, 'id' | 'revision'>;
  rule: ComposedRule;
  api?: Pick<CompositionsApi, 'customize'>;
}) {
  const codeLabel = useId();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<NotApplicableCode>('other');
  const [detail, setDetail] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const applicable = rule.applicability.status !== 'not_applicable';
  const options: SelectOption<NotApplicableCode>[] = NotApplicableCode.options.map((value) => ({
    value,
    label: t(`composition.notApplicable.code.${value}`),
  }));

  async function send(op: CustomizationOp) {
    if (op.op === 'mark_not_applicable' && rule.mandatory && reason.trim() === '')
      return setError(t('composition.notApplicable.needReason'));
    setBusy(true);
    setError(null);
    try {
      const next = await api.customize(composition.id, {
        ops: [op],
        ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
        baseRevision: composition.revision,
      });
      queryClient.setQueryData(definitionKeys.composition(next.id), next);
      setOpen(false);
      setReason('');
      setDetail('');
    } catch (cause) {
      if (conflictKind(cause) === 'stale_revision') {
        setError(t('composition.conflicts.stale'));
        void queryClient.invalidateQueries({
          queryKey: definitionKeys.composition(composition.id),
        });
      } else if (cause instanceof ApiClientError && cause.code === 'mandatory_rule_protected') {
        setError(`${t('composition.notApplicable.protected')} ${cause.message}`);
      } else {
        setError(`${t('composition.notApplicable.failed')} ${readFailureText(cause).summary}`);
      }
    } finally {
      setBusy(false);
    }
  }

  if (!applicable)
    return (
      <div className="flex flex-col gap-1">
        <div>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void send({ op: 'mark_applicable', ruleId: rule.id })}
            data-testid="rule-mark-applicable"
          >
            {t('composition.notApplicable.unmark')}
          </Button>
        </div>
        {error === null ? null : (
          <p role="alert" className="text-xs text-failure" data-testid="rule-customize-error">
            {error}
          </p>
        )}
      </div>
    );

  if (!open)
    return (
      <div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setOpen(true)}
          data-testid="rule-mark-not-applicable"
        >
          {t('composition.notApplicable.mark')}
        </Button>
      </div>
    );

  return (
    <form
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line p-2"
      data-testid="rule-not-applicable-form"
      // I-UX #433: the missing reason is said by this form in Turkish (`needReason`, role=alert),
      // not by the browser's own validation bubble in the browser's language.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void send({ op: 'mark_not_applicable', ruleId: rule.id, code, detail: detail.trim() });
      }}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span id={codeLabel} className="text-xs font-medium text-fg-secondary">
          {t('composition.notApplicable.codeLabel')}
        </span>
        <Select
          value={code}
          onValueChange={(value) => setCode(NotApplicableCode.parse(value))}
          options={options}
          aria-labelledby={codeLabel}
          disabled={busy}
        />
      </div>
      <Textarea
        label={t('composition.notApplicable.detail')}
        value={detail}
        onChange={(event) => setDetail(event.target.value)}
        rows={1}
        maxLength={300}
        disabled={busy}
      />
      <Textarea
        label={t('composition.notApplicable.reason')}
        hint={
          rule.mandatory
            ? t('composition.notApplicable.reasonRequired')
            : t('composition.notApplicable.reasonOptional')
        }
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        rows={2}
        maxLength={300}
        required={rule.mandatory}
        disabled={busy}
        data-testid="rule-not-applicable-reason"
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="primary" loading={busy} disabled={busy}>
          {t('composition.notApplicable.submit')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
          {t('composition.notApplicable.cancel')}
        </Button>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-failure" data-testid="rule-customize-error">
          {error}
        </p>
      )}
    </form>
  );
}
