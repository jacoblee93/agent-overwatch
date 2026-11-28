/**
 * Finds the bridge's public URLs from Tailscale Funnel, so `secure.publicURL`
 * doesn't have to be configured: if Funnel forwards raw TCP to the bridge's
 * mTLS and pairing ports, those are the addresses the watch should use.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const CANDIDATES = [
  "tailscale",
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

export interface FunnelStatus {
  TCP?: Record<string, { TCPForward?: string }>;
  AllowFunnel?: Record<string, boolean>;
}

function tailscaleJSON<T>(bin: string, args: string[]): T | undefined {
  try {
    const out = execFileSync(bin, [...args, "--json"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(out) as T;
  } catch {
    return undefined;
  }
}

export function funnelStatus(bin?: string): FunnelStatus | undefined {
  for (const b of bin ? [bin] : CANDIDATES) {
    if (b.includes("/") && !existsSync(b)) continue;
    const status = tailscaleJSON<FunnelStatus>(b, ["funnel", "status"]);
    if (status) return status;
    // not installed / not logged in / no Funnel: try the next location
  }
  return undefined;
}

/** The first working `tailscale` command (on PATH, Homebrew, or inside the Mac app). */
export function findTailscale(): string | undefined {
  for (const bin of CANDIDATES) {
    if (bin.includes("/") && !existsSync(bin)) continue;
    try {
      execFileSync(bin, ["version"], { timeout: 3000, stdio: "ignore" });
      return bin;
    } catch {
      // try the next location
    }
  }
  return undefined;
}

/** Whether Tailscale is up and signed in ("Running"), from `tailscale status`. */
export function tailscaleRunning(bin: string): boolean {
  return tailscaleJSON<{ BackendState?: string }>(bin, ["status"])?.BackendState === "Running";
}

/** The public ports Funnel allows. */
export const FUNNEL_PORTS = [443, 8443, 10000] as const;

/**
 * Which public Funnel port to forward to each local port: one that already forwards to it,
 * else a free one (443 and 8443 first, so the URLs stay short). Undefined if none are free.
 */
export function pickFunnelPorts(
  status: FunnelStatus | undefined,
  securePort: number,
  pairPort: number,
): { api: number; pair: number } | undefined {
  const tcp = status?.TCP ?? {};
  const forwarding = (local: number) => FUNNEL_PORTS.find((p) => tcp[p]?.TCPForward?.endsWith(`:${local}`));
  const taken = new Set(Object.keys(tcp).map(Number));
  const pick = (local: number) => {
    const existing = forwarding(local);
    if (existing) return existing;
    const free = FUNNEL_PORTS.find((p) => !taken.has(p));
    if (free) taken.add(free);
    return free;
  };
  const api = pick(securePort);
  const pair = pick(pairPort);
  return api && pair ? { api, pair } : undefined;
}

export interface FunnelURLs {
  /** The mTLS API, e.g. https://my-mac.tailnet.ts.net */
  api?: string;
  /** Pairing, e.g. https://my-mac.tailnet.ts.net:8443 */
  pair?: string;
}

/** Public URLs Funnel exposes for the given local ports, if any. */
export function funnelURLs(securePort: number, pairPort: number, status = funnelStatus()): FunnelURLs {
  const out: FunnelURLs = {};
  if (!status?.TCP) return out;
  for (const [hostPort, allowed] of Object.entries(status.AllowFunnel ?? {})) {
    if (!allowed) continue;
    const i = hostPort.lastIndexOf(":");
    const host = hostPort.slice(0, i);
    const port = hostPort.slice(i + 1);
    const target = status.TCP[port]?.TCPForward ?? "";
    const url = `https://${host}${port === "443" ? "" : `:${port}`}`;
    if (target.endsWith(`:${securePort}`)) out.api ??= url;
    if (target.endsWith(`:${pairPort}`)) out.pair ??= url;
  }
  return out;
}
