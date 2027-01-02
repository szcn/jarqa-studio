import {
  SaveDesignTokenRequest,
  type DesignAccessCode,
  type DesignProvider,
} from '@studio/contracts';
import { readFailureText } from '../../api/readFailure';
import type { Tone } from '../../ds';
import { withoutSecret } from '../jira/model';

export const DESIGN_PROVIDERS: readonly DesignProvider[] = ['figma', 'zeplin'];

export interface DesignFailure {
  title: string;
  text: { summary: string; detail: string };
}

/** A failed request in words. `token`: what the request carried, masked if the answer repeats it. */
export function designFailure(title: string, cause: unknown, token = ''): DesignFailure {
  const { summary, detail } = readFailureText(cause);
  return {
    title,
    text: { summary: withoutSecret(summary, token), detail: withoutSecret(detail ?? '', token) },
  };
}

/** The token as it is sent (trimmed), or null when the contract refuses it. */
export function parseDesignToken(typed: string): string | null {
  const parsed = SaveDesignTokenRequest.safeParse({ token: typed });
  return parsed.success ? parsed.data.token : null;
}

export const DESIGN_ACCESS_TONE: Record<DesignAccessCode, Tone> = {
  tamam: 'success',
  belirtec_yok: 'neutral',
  belirtec_gecersiz: 'failure',
  hiz_siniri: 'warning',
  ulasilamadi: 'warning',
};
