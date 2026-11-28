import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { PushConfig } from "./push.ts";

export interface AgentConfig {
  /** Stable identifier the watch uses to pick this agent. */
  id: string;
  name: string;
  /** Executable to spawn (no shell is involved). */
  command: string;
  args?: string[];
  /** Extra environment variables layered on top of the bridge's own env. */
  env?: Record<string, string>;
}

export type AgentKind = "claude" | "deepagents" | "codex" | "gemini" | "mock" | "other";

/** What kind of agent this is, from its command line; the watch shows a matching icon. */
export function agentKind(a: AgentConfig): AgentKind {
  const cmd = [a.command, ...(a.args ?? [])].join(" ").toLowerCase();
  if (cmd.includes("mock-agent")) return "mock";
  if (cmd.includes("claude")) return "claude";
  if (/\bdcode\b|deepagents/.test(cmd)) return "deepagents";
  if (cmd.includes("codex")) return "codex";
  if (cmd.includes("gemini")) return "gemini";
  return "other";
}

export interface DirectoryConfig {
  id: string;
  name: string;
  /** Absolute path used as the ACP session cwd. */
  path: string;
}

/** What agents are told about where their replies are read. */
export const WATCH_PROMPT =
  "The user follows this session from an Apple Watch and reads your replies on its small screen. " +
  "Keep replies to them short: lead with the result, or the question you need answered, then at most a few short bullets. " +
  "Put details in files, commits or the pull request rather than in the reply. This is about your replies only, not about how thoroughly you work.";

export interface Config {
  hostName: string;
  /** Plain-HTTP API for localhost tools, the simulator and `tailscale serve` (global token). */
  listen: { hostname: string; port: number };
  /**
   * Mutual-TLS API for the watch (works over any network) and the pairing
   * endpoint. Both use the bridge's own CA. Point an ingress (Tailscale Funnel
   * in raw-TCP mode, ngrok TLS, an SSH tunnel, or a public IP) at these ports.
   */
  secure: {
    hostname: string;
    port: number;
    pairPort: number;
    /** URL the watch should use for the mTLS API, e.g. https://my-mac.tailnet.ts.net */
    publicURL?: string;
    /** Extra DNS names / IPs to put on the server certificate (informational; the watch pins the CA). */
    publicHostnames?: string[];
  };
  /** Bearer token the watch must present. Generated on first run. */
  token: string;
  agents: AgentConfig[];
  directories: DirectoryConfig[];
  /** Apple push notifications with your own APNs key (see push.ts). Takes precedence over the relay. */
  push?: PushConfig;
  /** The Agent Overwatch relay (relay.ts): push without an APNs key of your own. On by default; false turns it off. */
  relay?: { url?: string } | false;
  /** Tool calls the bridge approves on its own (see approvals.ts). Default: read, search and think. */
  approvals?: { autoAllow?: { kinds?: string[]; commands?: string[] } };
  /**
   * Added to the agent's system prompt (for agents that accept one) so its replies suit a watch.
   * Default: WATCH_PROMPT; your own text replaces it; false turns it off.
   */
  watchPrompt?: string | false;
  /** Done and errored threads are removed after this many days without activity (default 7; 0 keeps them). */
  housekeeping?: { doneRetentionDays?: number };
  notify?: {
    /** Optional ntfy topic URL (ideally self-hosted) for push notifications to your phone/watch. */
    ntfyUrl?: string;
    /** Optional ntfy access token. */
    ntfyToken?: string;
  };
}

export function overwatchHome(): string {
  return process.env.OVERWATCH_HOME ?? join(homedir(), ".agent-overwatch");
}

export function configPath(): string {
  return join(overwatchHome(), "config.json");
}

function defaultConfig(): Config {
  return {
    hostName: hostname().replace(/\.local$/, ""),
    listen: { hostname: "127.0.0.1", port: 7878 },
    secure: { hostname: "127.0.0.1", port: 7879, pairPort: 7880 },
    token: randomBytes(32).toString("base64url"),
    agents: [
      // Scripted fake agent: exercises every watch flow (permission, approve, reply) with no API key.
      // Runs on the same Node binary as the bridge.
      {
        id: "mock",
        name: "Mock agent (no API key)",
        command: process.execPath,
        // .ts when run from source, .js when installed (compiled to dist/)
        args: [resolve(import.meta.dirname, `mock-agent${extname(import.meta.filename)}`)],
      },
      { id: "claude-code", name: "Claude Code", command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"] },
    ],
    directories: [{ id: "home", name: "Home", path: homedir() }],
    notify: {},
  };
}

const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export function validateConfig(c: Config): string[] {
  const errors: string[] = [];
  if (!c.token || c.token.length < 24) errors.push("token must be at least 24 characters");
  const badPort = (p: unknown) => !Number.isInteger(p) || (p as number) <= 0 || (p as number) > 65535;
  if (badPort(c.listen?.port)) errors.push("listen.port is invalid");
  if (badPort(c.secure?.port)) errors.push("secure.port is invalid");
  if (badPort(c.secure?.pairPort)) errors.push("secure.pairPort is invalid");
  if (new Set([c.listen?.port, c.secure?.port, c.secure?.pairPort]).size !== 3)
    errors.push("listen.port, secure.port and secure.pairPort must differ");
  if (c.secure?.publicURL) {
    try {
      if (new URL(c.secure.publicURL).protocol !== "https:") throw new Error();
    } catch {
      errors.push("secure.publicURL must be an https:// URL");
    }
  }
  const seen = new Set<string>();
  for (const a of c.agents ?? []) {
    if (!ID_RE.test(a.id)) errors.push(`agent id "${a.id}" must match ${ID_RE}`);
    if (seen.has(`a:${a.id}`)) errors.push(`duplicate agent id "${a.id}"`);
    seen.add(`a:${a.id}`);
    if (!a.command) errors.push(`agent "${a.id}" is missing command`);
  }
  for (const w of c.directories ?? []) {
    if (!ID_RE.test(w.id)) errors.push(`directory id "${w.id}" must match ${ID_RE}`);
    if (seen.has(`w:${w.id}`)) errors.push(`duplicate directory id "${w.id}"`);
    seen.add(`w:${w.id}`);
    if (!isAbsolute(w.path)) errors.push(`directory "${w.id}" path must be absolute`);
  }
  return errors;
}

export function writeConfig(c: Config) {
  const dir = overwatchHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = configPath() + ".tmp";
  writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, configPath());
  chmodSync(configPath(), 0o600);
}

/** Load the config, creating a default one (with a fresh token) if absent. */
export function loadConfig(): { config: Config; created: boolean } {
  const path = configPath();
  if (!existsSync(path)) {
    const c = defaultConfig();
    writeConfig(c);
    return { config: c, created: true };
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  const base = defaultConfig();
  const config: Config = {
    ...base,
    ...raw,
    listen: { ...base.listen, ...raw.listen },
    secure: { ...base.secure, ...raw.secure },
    agents: raw.agents ?? base.agents,
    directories: raw.directories ?? base.directories,
  } as Config;
  if (!raw.token) {
    // Persist a generated token so it stays stable across restarts.
    writeConfig(config);
  }
  if (process.env.OVERWATCH_PORT) config.listen.port = Number(process.env.OVERWATCH_PORT);
  if (process.env.OVERWATCH_HOSTNAME) config.listen.hostname = process.env.OVERWATCH_HOSTNAME;
  if (process.env.OVERWATCH_SECURE_PORT) config.secure.port = Number(process.env.OVERWATCH_SECURE_PORT);
  if (process.env.OVERWATCH_PAIR_PORT) config.secure.pairPort = Number(process.env.OVERWATCH_PAIR_PORT);
  if (process.env.OVERWATCH_SECURE_HOSTNAME) config.secure.hostname = process.env.OVERWATCH_SECURE_HOSTNAME;
  const errors = validateConfig(config);
  if (errors.length) throw new Error(`Invalid config at ${path}:\n  - ${errors.join("\n  - ")}`);
  return { config, created: false };
}

/**
 * Edit the config file as written on disk (not the loaded config, which has
 * defaults and OVERWATCH_* overrides applied). Throws, leaving the file
 * untouched, if the result is invalid.
 */
export function updateConfigFile(edit: (c: Config) => void): Config {
  loadConfig(); // creates the file if needed and validates the current one
  const raw = JSON.parse(readFileSync(configPath(), "utf8")) as Config;
  raw.directories ??= defaultConfig().directories;
  edit(raw);
  const errors = validateConfig({ ...defaultConfig(), ...raw });
  if (errors.length) throw new Error(errors.join("\n"));
  writeConfig(raw);
  return raw;
}

/**
 * Where watches pair from outside (what `overwatch pair` puts in its QR code, and `overwatch doctor`
 * checks): what Tailscale Funnel forwards to the pairing port (`funnelPair`), whichever of its ports
 * that is; else next to `secure.publicURL`: port 8443 when the API is on 443 (the usual Funnel
 * layout), otherwise the local pairing port (a machine with its ports open).
 */
export function publicPairingURL(config: Config, funnelPair?: string): string | undefined {
  if (funnelPair) return funnelPair;
  if (!config.secure.publicURL) return undefined;
  const api = new URL(config.secure.publicURL);
  const port = Number(api.port || 443) === 443 ? 8443 : config.secure.pairPort;
  return `https://${api.hostname}:${port}`;
}
