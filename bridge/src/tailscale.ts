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

interface FunnelStatus {
  TCP?: Record<string, { TCPForward?: string }>;
  AllowFunnel?: Record<string, boolean>;
}

function funnelStatus(): FunnelStatus | undefined {
  for (const bin of CANDIDATES) {
    if (bin.includes("/") && !existsSync(bin)) continue;
    try {
      const out = execFileSync(bin, ["funnel", "status", "--json"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return JSON.parse(out) as FunnelStatus;
    } catch {
      // not installed / not logged in / no Funnel: try the next location
    }
  }
  return undefined;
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
