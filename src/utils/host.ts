/**
 * Host classification for the master-user transport check.
 *
 * A plaintext IMAP login carries a server-wide master password, so it is only
 * allowed as an explicit test opt-in on a loopback or private-network host.
 * This is deliberately conservative: a DNS name that is not `localhost` is
 * treated as public, because resolving it here would make the decision depend
 * on mutable DNS.
 */

export default function isPrivateOrLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true;
  }
  if (normalized === '::1') {
    return true;
  }
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10) literals.
  if (/^f[cd][0-9a-f]{0,2}:/.test(normalized) || /^fe[89ab][0-9a-f]?:/.test(normalized)) {
    return true;
  }

  const parts = normalized.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return false;
  }
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 127 || // loopback
    a === 10 || // RFC 1918 10/8
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918 172.16/12
    (a === 192 && b === 168) || // RFC 1918 192.168/16
    (a === 169 && b === 254) // link-local
  );
}
