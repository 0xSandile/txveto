import { isIPv4, isIPv6 } from "node:net";

export function hostname(address: string): string {
  if (isIPv6(address)) return new URL(`http://[${address}]`).hostname;
  return address.toLowerCase();
}

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function listenName(host: string) {
  const name = hostname(host);
  if (name === "0.0.0.0") return "127.0.0.1";
  if (name === "[::]") return "[::1]";
  return name;
}

export function acceptsAuthority(
  bind: string,
  local: string | undefined,
  port: number | undefined,
  host: string | undefined,
  origin: string | undefined,
): boolean {
  // Link-local zone identifiers are not valid HTTP URL hosts in Node.
  if (!local || local.includes("%") || !port || !host) return false;
  const mapped = local.startsWith("::ffff:") ? local.slice(7) : "";
  const address = hostname(isIPv4(mapped) ? mapped : local);
  // A wildcard is a bind instruction. Only the interface that received this request is eligible.
  const expected = bind === "0.0.0.0" || bind === "[::]" ? address : bind;
  const candidates = loopback.has(expected) && loopback.has(address) ? loopback : [expected];
  const authority = host.toLowerCase();
  for (const name of candidates) {
    const withPort = `${name}:${port}`;
    if (authority !== withPort && !(port === 80 && authority === name)) continue;
    if (origin === undefined) return true;
    // A browser origin must match the actual Host, even between loopback aliases.
    const value = origin.toLowerCase();
    return value === `http://${withPort}` || (port === 80 && value === `http://${name}`);
  }
  return false;
}
