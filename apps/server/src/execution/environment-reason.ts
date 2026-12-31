/**
 * K-399: the one sentence the engine records when the environment's address does not answer, and
 * its reading. The run's state reason, the text the agent gets and the report's top line come
 * from here, so the report recognises the engine's own words and never an agent's.
 *
 * The cause is a short classified phrase ("adres bulunamadı (DNS)"), never the raw error text.
 */
const UNREACHABLE = 'Ortam yanıt vermiyor: ';
const CAUSE = ' · ';

/** The run's `stateReason` (and its open tests' reason) when the address does not answer. */
export const unreachableReason = (baseUrl: string, cause?: string | null): string =>
  `${UNREACHABLE}${baseUrl}${cause ? `${CAUSE}${cause}` : ''}`;

/** The address (and the cause, when one was known) of such a reason; null: another reason. */
export function readUnreachable(
  reason: string | null | undefined,
): { address: string; cause: string | null } | null {
  if (typeof reason !== 'string' || !reason.startsWith(UNREACHABLE)) return null;
  const rest = reason.slice(UNREACHABLE.length);
  const at = rest.indexOf(CAUSE);
  const address = (at < 0 ? rest : rest.slice(0, at)).trim();
  const cause = at < 0 ? '' : rest.slice(at + CAUSE.length).trim();
  return address === '' ? null : { address, cause: cause === '' ? null : cause };
}

/**
 * Why a request to the address failed, from the error's code (`error.code`, `error.cause.code`)
 * or its being a timeout. Null: not one of the known kinds; then nothing is said about why.
 */
export function unreachableCause(err: unknown, timeoutMs: number): string | null {
  const seen = new Set<unknown>();
  const codes: string[] = [];
  let timedOut = false;
  for (let at: unknown = err; typeof at === 'object' && at !== null && !seen.has(at);) {
    seen.add(at);
    const { code, name, cause } = at as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof code === 'string') codes.push(code);
    if (name === 'TimeoutError') timedOut = true;
    at = cause;
  }
  const has = (pattern: RegExp): boolean => codes.some((code) => pattern.test(code));
  if (has(/^(?:ENOTFOUND|EAI_AGAIN)$/)) return 'adres bulunamadı (DNS)';
  if (has(/^ECONNREFUSED$/)) return 'bağlantı reddedildi';
  if (has(/^(?:UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO_SELF_SIGNED|CERT_|ERR_TLS_)/))
    return 'sertifika doğrulanamadı';
  // No connection at all (packets dropped, no route): Node gives up on its own limit, before
  // ours. With the network permission closed it looks like this.
  if (has(/^(?:UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/))
    return 'bağlantı kurulamadı';
  // Only our own time ran out: there is a connection, the site is late.
  if (timedOut) return `${Math.round(timeoutMs / 1000)} saniyede yanıt gelmedi`;
  return null;
}
