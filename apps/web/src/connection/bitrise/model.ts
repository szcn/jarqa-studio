import {
  APP_ACQUIRE_TEXT,
  SaveBitriseTokenRequest,
  type AppBuildAccessCode,
} from '@studio/contracts';
import { readFailureText } from '../../api/readFailure';
import type { Tone } from '../../ds';
import { t } from '../../i18n';
import { withoutSecret } from '../jira/model';

export interface BitriseFailure {
  title: string;
  text: { summary: string; detail: string };
}

/** A failed request in words. `token`: what the request carried, masked if the answer repeats it. */
export function bitriseFailure(title: string, cause: unknown, token = ''): BitriseFailure {
  const { summary, detail } = readFailureText(cause);
  return {
    title,
    text: { summary: withoutSecret(summary, token), detail: withoutSecret(detail ?? '', token) },
  };
}

/** The token as it is sent (trimmed), or null when the contract refuses it. */
export function parseToken(typed: string): string | null {
  const parsed = SaveBitriseTokenRequest.safeParse({ token: typed });
  return parsed.success ? parsed.data.token : null;
}

export const ACCESS_TONE: Record<AppBuildAccessCode, Tone> = {
  tamam: 'success',
  build_yok: 'neutral',
  yetki_yok: 'failure',
  bitrise_ulasilamadi: 'warning',
  denenmedi: 'neutral',
};

/** What an access code means; the two refusals are worded by the contract. */
export const accessText = (code: AppBuildAccessCode): string =>
  code === 'yetki_yok' || code === 'bitrise_ulasilamadi'
    ? APP_ACQUIRE_TEXT[code]
    : t(`appBuilds.connection.test.body.${code}`);
