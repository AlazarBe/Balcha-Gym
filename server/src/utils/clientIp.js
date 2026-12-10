import { BlockList, isIP } from 'node:net';

function canonicalizeIp(value) {
  if (typeof value !== 'string' || value.includes('%')) return null;
  const family = isIP(value);
  if (family === 4) return value.split('.').map((part) => String(Number(part))).join('.');
  if (family !== 6) return null;

  const hostname = new URL(`http://[${value}]/`).hostname.slice(1, -1).toLowerCase();
  if (hostname.startsWith('::ffff:')) {
    const mapped = hostname.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return canonicalizeIp(mapped);
    const words = mapped.split(':');
    if (words.length === 2 && words.every((word) => /^[0-9a-f]{1,4}$/.test(word))) {
      const high = Number.parseInt(words[0], 16);
      const low = Number.parseInt(words[1], 16);
      return [
        String((high >> 8) & 255),
        String(high & 255),
        String((low >> 8) & 255),
        String(low & 255),
      ].join('.');
    }
  }
  return hostname;
}

export function createTrustedProxyMatcher(cidrs = []) {
  const blockList = new BlockList();
  for (const cidr of cidrs) {
    const separator = cidr.lastIndexOf('/');
    const address = cidr.slice(0, separator);
    const prefix = Number(cidr.slice(separator + 1));
    const family = isIP(address);
    if (!family) throw new TypeError('Trusted proxy configuration is invalid.');
    blockList.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return (value) => {
    const ip = canonicalizeIp(value);
    const family = ip ? isIP(ip) : 0;
    return Boolean(
      family
      && blockList.check(ip, family === 4 ? 'ipv4' : 'ipv6'),
    );
  };
}

export function canonicalizeClientIp(value) {
  return canonicalizeIp(value);
}
