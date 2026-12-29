/**
 * K-372: the networks an Android device may be connected from, and IPv4 arithmetic. Pure; the
 * configuration checks its setting with it.
 */
export interface Net {
  cidr: string;
  base: number;
  mask: number;
}

/** Four plain decimal octets (no leading zeros) as an unsigned 32-bit number; null otherwise. */
export function ipv4(parts: string[]): number | null {
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/**
 * The allowed networks, as "a.b.c.d/n" with n between 8 and 32. Anything else throws: a typo
 * must not silently allow more (or nothing).
 */
export function parseNets(list: string[]): Net[] {
  return list.map((raw) => {
    const cidr = raw.trim();
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
    const address = match ? ipv4(match.slice(1, 5)) : null;
    const bits = match ? Number(match[5]) : NaN;
    if (address === null || !(bits >= 8 && bits <= 32))
      throw new Error(
        'Geçersiz ağ aralığı: "' + raw + '" (örnek: 10.20.0.0/16; önek 8 ile 32 arası)',
      );
    const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
    return { cidr, base: (address & mask) >>> 0, mask };
  });
}
