import { createSocket, type Socket, type SocketType } from "node:dgram";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { check } from "./protocol.js";
import { remotePublicUrl, remoteSocketPath } from "./remote-access.js";

const maximumAddresses = 16;
const routeTimeoutMs = 250;
type RouteSocket = Pick<Socket, "once" | "removeListener" | "connect" | "address" | "close">;
interface AddressSources {
  networkInterfaces?: typeof networkInterfaces;
  routeResolver?: () => Promise<readonly string[]>;
  createSocket?: (type: SocketType) => RouteSocket;
}

function canonicalAddress(value: string): string | undefined {
  if (typeof value !== "string" || value.includes("%")) return undefined;
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6) return undefined;
  return new URL(`http://[${value}]/`).hostname.slice(1, -1);
}

/** Only actual RFC1918 IPv4 and RFC4193 ULA IPv6 are advertised automatically. */
export function isPrivateRemoteAddress(value: string): boolean {
  const address = canonicalAddress(value);
  if (!address) return false;
  if (isIP(address) === 4) {
    const [first, second] = address.split(".").map(Number);
    return first === 10 || first === 172 && second !== undefined && second >= 16 && second <= 31 || first === 192 && second === 168;
  }
  const first = Number.parseInt(address.split(":")[0]!, 16);
  return first >= 0xfc00 && first <= 0xfdff;
}

function orderKey(address: string): string {
  if (isIP(address) === 4) return "4:" + address.split(".").map(value => value.padStart(3, "0")).join(".");
  const [left = "", right] = address.split("::");
  const first = left ? left.split(":") : [], last = right ? right.split(":") : [];
  const groups = right === undefined ? first : [...first, ...Array<string>(8 - first.length - last.length).fill("0"), ...last];
  return "6:" + groups.map(value => value.padStart(4, "0")).join(":");
}

function interfaceAddresses(source: ReturnType<typeof networkInterfaces>): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(source)) for (const entry of entries ?? []) {
    if (entry.internal || "scopeid" in entry && entry.scopeid !== 0) continue;
    const address = canonicalAddress(entry.address);
    if (address && isPrivateRemoteAddress(address)) addresses.add(address);
  }
  return [...addresses].sort((a, b) => orderKey(a) < orderKey(b) ? -1 : orderKey(a) > orderKey(b) ? 1 : 0);
}

function routeAddress(type: SocketType, target: string, factory: (type: SocketType) => RouteSocket): Promise<string | undefined> {
  return new Promise(resolve => {
    let socket: RouteSocket;
    try { socket = factory(type); } catch { resolve(undefined); return; }
    let settled = false;
    const onError = () => finish();
    const onConnect = () => {
      try { finish(canonicalAddress(socket.address().address)); } catch { finish(); }
    };
    const timer = setTimeout(() => finish(), routeTimeoutMs);
    const finish = (address?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const closed = (value?: string) => {
        socket.removeListener("error", onError);
        socket.removeListener("connect", onConnect);
        resolve(value);
      };
      // A route is useful only after the probe's actual close callback. No send
      // or DNS request is made: both connect targets are IP literals.
      try { socket.close(() => closed(address)); } catch { closed(); }
    };
    socket.once("error", onError);
    socket.once("connect", onConnect);
    try { socket.connect(9, target); } catch { finish(); }
  });
}

async function defaultRoutes(factory: (type: SocketType) => RouteSocket): Promise<string[]> {
  const values = await Promise.all([
    routeAddress("udp4", "1.1.1.1", factory),
    routeAddress("udp6", "2606:4700:4700::1111", factory),
  ]);
  return values.filter((value): value is string => value !== undefined);
}

/** Resolve listener hosts separately from public endpoints; importing does no I/O. */
export async function browserRemoteAddresses(
  input: { port: number; configuredPublicUrls?: readonly string[] },
  sources: AddressSources = {},
): Promise<{ hosts: string[]; endpoints: string[] }> {
  check(Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535,
    "INVALID_ARGUMENT", "Remote address discovery needs a valid explicit port.");
  check(input.configuredPublicUrls === undefined || Array.isArray(input.configuredPublicUrls) && input.configuredPublicUrls.length <= maximumAddresses,
    "INVALID_ARGUMENT", "Remote addresses accept at most sixteen configured endpoints.");
  let interfaces: ReturnType<typeof networkInterfaces> = {};
  try { interfaces = (sources.networkInterfaces ?? networkInterfaces)(); } catch { /* No unconfirmed local address is advertised. */ }
  const available = interfaceAddresses(interfaces);
  if (input.configuredPublicUrls?.length) {
    const endpoints = [...new Set(input.configuredPublicUrls.map(value => remotePublicUrl(value)))];
    for (const endpoint of endpoints) {
      const hostname = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
      const name = hostname.replace(/\.$/, "");
      check(name !== "localhost" && !name.endsWith(".localhost") && hostname !== "::1" && !hostname.startsWith("127.") &&
        !/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(hostname) && hostname !== "::ffff:0:0" && hostname !== "0.0.0.0" && hostname !== "::",
        "INVALID_ARGUMENT", "Remote bootstrap requires an explicit non-loopback endpoint.");
    }
    return { hosts: available.slice(0, maximumAddresses), endpoints };
  }
  if (!available.length) return { hosts: [], endpoints: [] };
  let routes: readonly string[] = [];
  try { routes = await (sources.routeResolver ?? (() => defaultRoutes(sources.createSocket ?? createSocket)))(); } catch { /* Keep the actual interface list if route selection is unavailable. */ }
  const preferred = routes.map(canonicalAddress).filter((address): address is string => !!address && available.includes(address));
  const hosts = [...new Set([...preferred, ...available])].slice(0, maximumAddresses);
  return { hosts, endpoints: hosts.map(host => `ws://${isIP(host) === 6 ? `[${host}]` : host}:${input.port}${remoteSocketPath}`) };
}
