import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { Environment } from '@studio/contracts';
import type { OriginPolicy } from './ports.ts';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Ports reserved for Studio itself (development, E2E, second worktree): never a test target. */
export const STUDIO_PORT_RANGE = { from: 8900, to: 8929 } as const;
export const DNS_TIMEOUT_MS = 1500;

/** A request that changes data (anything but GET/HEAD/OPTIONS). */
export function isWriteMethod(method: string): boolean {
  return !READ_METHODS.has(method.toUpperCase());
}

/** `http(s)://host[:port]` of an address, or null when it is not an http(s) address at all. */
export function httpOriginOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8);
LOOPBACK.addAddress('0.0.0.0');
LOOPBACK.addAddress('::1', 'ipv6');
LOOPBACK.addAddress('::', 'ipv6');

/**
 * Link-local and cloud metadata addresses (G-04): 169.254.0.0/16 (AWS/GCP/Azure metadata at
 * 169.254.169.254), fe80::/10, Alibaba's 100.100.100.200, AWS's IPv6 fd00:ec2::254.
 */
const LINK_LOCAL = new BlockList();
LINK_LOCAL.addSubnet('169.254.0.0', 16);
LINK_LOCAL.addAddress('100.100.100.200');
LINK_LOCAL.addSubnet('fe80::', 10, 'ipv6');
LINK_LOCAL.addAddress('fd00:ec2::254', 'ipv6');
const METADATA_NAMES = new Set(['metadata', 'metadata.google.internal', 'instance-data']);

/** Link-local or a cloud metadata address / name. */
export function isLinkLocalOrMetadata(hostname: string): boolean {
  const h = normaliseHostname(hostname);
  if (METADATA_NAMES.has(h)) return true;
  const family = isIP(h);
  if (family === 0) return false;
  return LINK_LOCAL.check(h, family === 6 ? 'ipv6' : 'ipv4');
}

/** Loopback or unspecified address (IPv4, IPv6, IPv4-mapped IPv6). */
export function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return LOOPBACK.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** Lower case, no brackets, no trailing dot. */
export function normaliseHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** A name or address that means "this machine" without asking DNS. */
export function isLocalHostname(hostname: string): boolean {
  const h = normaliseHostname(hostname);
  return h === 'localhost' || h.endsWith('.localhost') || isLoopbackAddress(h);
}

/**
 * An address a page's sub-resource must never reach unless it is one of the environment's own
 * origins (G-04): this machine under any spelling (Studio's ports and every other local port),
 * link-local and metadata addresses. By name and literal address only (no DNS).
 */
export function isInternalAddress(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return isLocalHostname(hostname) || isLinkLocalOrMetadata(hostname);
  } catch {
    return true;
  }
}

/** Addresses a host name resolves to; empty when it does not resolve (in time). */
export type HostLookup = (hostname: string) => Promise<string[]>;

export const systemLookup: HostLookup = async (hostname) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      dnsLookup(hostname, { all: true }).then((found) => found.map((entry) => entry.address)),
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), DNS_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Studio's own addresses: every port of its reserved range (8900–8929) plus the ports this
 * instance really uses, on this machine, and every configured browser origin. They can never
 * be a test environment (a run must not drive Studio itself). Other local ports are ordinary
 * applications under test.
 */
export class StudioOrigins {
  readonly #ports = new Set<number>();
  readonly #origins = new Set<string>();
  readonly #lookup: HostLookup;

  constructor(input: { ports: number[]; origins: string[]; lookup?: HostLookup | undefined }) {
    for (let port = STUDIO_PORT_RANGE.from; port <= STUDIO_PORT_RANGE.to; port += 1)
      this.#ports.add(port);
    for (const port of input.ports) this.addPort(port);
    for (const origin of input.origins) this.#origins.add(origin);
    this.#lookup = input.lookup ?? systemLookup;
  }

  /** The real port is only known once the server listens (`STUDIO_PORT=0`). */
  addPort(port: number): void {
    if (port > 0) this.#ports.add(port);
  }

  #parse(url: string): { origin: string; hostname: string; studioPort: boolean } | null {
    try {
      const parsed = new URL(url);
      const port =
        parsed.port !== '' ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      return {
        origin: parsed.origin,
        hostname: normaliseHostname(parsed.hostname),
        studioPort: this.#ports.has(port),
      };
    } catch {
      return null;
    }
  }

  /** By name and address only (no DNS): enough for literal addresses and `localhost` names. */
  includes(url: string): boolean {
    const parsed = this.#parse(url);
    if (!parsed) return false;
    if (this.#origins.has(parsed.origin)) return true;
    return parsed.studioPort && isLocalHostname(parsed.hostname);
  }

  /** `includes`, plus: a DNS name that resolves to this machine on one of Studio's ports. */
  async resolvesToStudio(url: string): Promise<boolean> {
    if (this.includes(url)) return true;
    const parsed = this.#parse(url);
    if (!parsed || !parsed.studioPort || isIP(parsed.hostname) !== 0) return false;
    const addresses = await this.#lookup(parsed.hostname);
    return addresses.some(isLoopbackAddress);
  }
}

export function environmentOrigins(
  environment: Pick<Environment, 'baseUrl' | 'extraOrigins'>,
): string[] {
  const origins: string[] = [];
  for (const url of [environment.baseUrl, ...environment.extraOrigins]) {
    const origin = httpOriginOf(url);
    if (origin !== null) origins.push(origin);
  }
  return origins;
}

/** The policy handed to the browser and HTTP engines for one run. */
export function createOriginPolicy(
  environment: Pick<
    Environment,
    'baseUrl' | 'extraOrigins' | 'kind' | 'allowWrites' | 'proxy' | 'authOrigins'
  >,
  studio: StudioOrigins,
): OriginPolicy {
  const allowed = new Set(environmentOrigins(environment));
  const allows = (url: string): boolean => {
    const origin = httpOriginOf(url);
    return origin !== null && allowed.has(origin) && !studio.includes(url);
  };
  // K-321: identity-provider origins (each also an environment origin). Never in production.
  const auth = new Set(
    environment.kind === 'production'
      ? []
      : (environment.authOrigins ?? [])
          .map((url) => httpOriginOf(url))
          .filter((origin): origin is string => origin !== null && allowed.has(origin)),
  );
  return {
    baseUrl: environment.baseUrl,
    // K-316: transport only; `allows` / `allowsStatic` are the same with or without it.
    proxy: environment.proxy ?? null,
    allowWrites: environment.allowWrites && environment.kind !== 'production',
    allows,
    allowsAuthWrite: (url) => {
      const origin = httpOriginOf(url);
      return origin !== null && auth.has(origin) && allows(url);
    },
    allowsStatic: (url) =>
      allows(url) ||
      (httpOriginOf(url) !== null && !studio.includes(url) && !isInternalAddress(url)),
  };
}

/**
 * K-330 (`STUDIO_GUARDS=off`, skill mode): the environment's origin allow-list, its auth origins
 * and its write switch are not enforced; the browser and HTTP go where the skill says. What stays:
 * Studio's own addresses are never a target, a `production` environment never takes writes, and
 * internal addresses are reached only when they are the environment's own origins.
 */
export function createOpenPolicy(
  environment: Pick<
    Environment,
    'baseUrl' | 'extraOrigins' | 'kind' | 'allowWrites' | 'proxy' | 'authOrigins'
  >,
  studio: StudioOrigins,
): OriginPolicy {
  const own = new Set(environmentOrigins(environment));
  const allows = (url: string): boolean => {
    const origin = httpOriginOf(url);
    if (origin === null || studio.includes(url)) return false;
    return own.has(origin) || !isInternalAddress(url);
  };
  const writes = environment.kind !== 'production';
  return {
    baseUrl: environment.baseUrl,
    proxy: environment.proxy ?? null,
    allowWrites: writes,
    allows,
    allowsAuthWrite: (url) => writes && allows(url),
    allowsStatic: allows,
  };
}

/** A run's policy that can only ever get stricter while the run lives (C-06, K-142). */
export interface NarrowablePolicy extends OriginPolicy {
  /** From now on also `next` must allow it (origins and writes); never widens. */
  narrow(next: OriginPolicy): void;
  /** Nothing is allowed any more (the environment was removed). */
  revoke(): void;
}

/**
 * The browser and HTTP sessions keep this very object and read it on every request, so a
 * narrowing applies to the next request of a run already in flight.
 */
export function narrowablePolicy(base: OriginPolicy): NarrowablePolicy {
  const layers: OriginPolicy[] = [base];
  let writes = base.allowWrites;
  let revoked = false;
  return {
    baseUrl: base.baseUrl,
    // The base environment's transport; a narrowing never changes it (K-316).
    proxy: base.proxy ?? null,
    get allowWrites() {
      return writes && !revoked;
    },
    allows: (url) => !revoked && layers.every((layer) => layer.allows(url)),
    // K-321: a narrowing that says nothing about logins (a reading task's) keeps them; a changed
    // environment's policy must still name the origin.
    allowsAuthWrite: (url) =>
      !revoked &&
      base.allowsAuthWrite?.(url) === true &&
      layers.every(
        (layer) =>
          layer.allows(url) && (layer.allowsAuthWrite === undefined || layer.allowsAuthWrite(url)),
      ),
    allowsStatic: (url) => !revoked && layers.every((layer) => layer.allowsStatic(url)),
    narrow(next) {
      layers.push(next);
      writes = writes && next.allowWrites;
    },
    revoke() {
      revoked = true;
    },
  };
}

/** Absolute form of an address the agent gave (absolute, or a path relative to the base). */
export function resolveAgainst(baseUrl: string, url: string): string | null {
  try {
    return new URL(url, baseUrl).toString();
  } catch {
    return null;
  }
}
