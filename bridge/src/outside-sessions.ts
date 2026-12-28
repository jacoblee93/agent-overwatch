/**
 * Sessions agents have that the bridge didn't start: threads from Robin's own app, Claude Code
 * in a terminal, an editor. Agents list them over ACP (session/list); this keeps the ones the
 * watch may see.
 *
 * The watch only works in the directories you allow, so a session counts only if it ran in one.
 * Agents that work remotely report "/": there's no local directory to protect, and the agent
 * itself is started in an allowed one.
 */
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { SessionInfo } from "./acp/types.ts";
import { AgentSession } from "./acp-session.ts";
import type { AgentConfig, Config } from "./config.ts";
import { clip } from "./transcript.ts";

export interface OutsideSession {
  agent: AgentConfig;
  sessionId: string;
  title: string;
  /** The allowed directory it's in, and where to start the agent to load it. */
  directoryId: string;
  directoryName: string;
  cwd: string;
  updatedAt: number;
}

interface Listing {
  sessions: OutsideSession[];
  failed: string[];
}

const MAX_PER_AGENT = 25;
/** Asking starts every agent, so going back and forth on the watch reuses the last answer. */
const CACHE_MS = 30_000;

export class OutsideSessions {
  private readonly config: Config;
  private readonly log: (msg: string) => void;
  private latest: { at: number; listing: Promise<Listing> } | undefined;

  constructor(config: Config, log: (msg: string) => void) {
    this.config = config;
    this.log = log;
  }

  list(): Promise<Listing> {
    if (!this.latest || Date.now() - this.latest.at > CACHE_MS) {
      const latest = { at: Date.now(), listing: this.ask() };
      // Fresh for a while after it arrives, not after it was asked for (agents can take seconds).
      void latest.listing.then(() => (latest.at = Date.now()));
      this.latest = latest;
    }
    return this.latest.listing;
  }

  private async ask(): Promise<Listing> {
    const failed: string[] = [];
    const start = this.config.directories[0]?.path;
    if (!start) return { sessions: [], failed };
    const perAgent = await Promise.all(
      this.config.agents.map(async (agent) => {
        try {
          const found = (await AgentSession.list(agent, start, this.log)).flatMap((s) => this.allowed(agent, s) ?? []);
          return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_PER_AGENT);
        } catch (e) {
          this.log(`[${agent.id}:list] couldn't list its threads: ${(e as Error).message}`);
          failed.push(agent.name);
          return [];
        }
      }),
    );
    return { sessions: perAgent.flat().sort((a, b) => b.updatedAt - a.updatedAt), failed };
  }

  private allowed(agent: AgentConfig, s: SessionInfo): OutsideSession | undefined {
    if (typeof s?.sessionId !== "string" || !s.sessionId || s.sessionId.length > 256 || typeof s.cwd !== "string" || s.archived)
      return undefined;
    const base = {
      agent,
      sessionId: s.sessionId,
      title: clip((s.title ?? "").replace(/\s+/g, " ").trim() || "Untitled", 80),
      updatedAt: Date.parse(s.updatedAt ?? "") || 0,
    };
    if (s.cwd === "/") {
      const dir = this.config.directories[0]!;
      return { ...base, directoryId: dir.id, directoryName: agent.name, cwd: dir.path };
    }
    const cwd = resolve(s.cwd);
    // The most specific allowed directory it's in.
    const dir = this.config.directories
      .filter((d) => cwd === resolve(d.path) || cwd.startsWith(resolve(d.path) + sep))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!dir || !existsSync(cwd)) return undefined;
    return { ...base, directoryId: dir.id, directoryName: dir.name, cwd };
  }
}
