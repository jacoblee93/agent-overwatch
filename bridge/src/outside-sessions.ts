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

const MAX_PER_AGENT = 25;
/** Asking starts the agent, so going back and forth on the watch reuses the last answer. */
const CACHE_MS = 30_000;

export class OutsideSessions {
  private readonly config: Config;
  private readonly log: (msg: string) => void;
  /** Each agent's latest answer (or the one on its way, which later callers share). */
  private latest = new Map<string, { at: number; sessions: Promise<OutsideSession[]> }>();

  constructor(config: Config, log: (msg: string) => void) {
    this.config = config;
    this.log = log;
  }

  /** One agent's sessions the watch may see, newest first. Fails if the agent can't be asked. */
  list(agent: AgentConfig): Promise<OutsideSession[]> {
    const known = this.latest.get(agent.id);
    if (known && Date.now() - known.at < CACHE_MS) return known.sessions;
    const asked = { at: Date.now(), sessions: this.ask(agent) };
    this.latest.set(agent.id, asked);
    asked.sessions.then(
      () => (asked.at = Date.now()), // fresh for a while after it arrives, not after it was asked for
      () => this.latest.get(agent.id) === asked && this.latest.delete(agent.id), // a failure isn't an answer: ask again next time
    );
    return asked.sessions;
  }

  /**
   * One the watch was offered. An older answer will do (you may read the list for a while before
   * tapping), as long as its directory is still allowed.
   */
  async find(agent: AgentConfig, sessionId: string): Promise<OutsideSession | undefined> {
    const match = (all: OutsideSession[] | undefined) =>
      all?.find((s) => s.sessionId === sessionId && this.config.directories.some((d) => d.id === s.directoryId));
    return match(await this.latest.get(agent.id)?.sessions) ?? match(await this.list(agent));
  }

  private async ask(agent: AgentConfig): Promise<OutsideSession[]> {
    const start = this.config.directories[0]?.path;
    if (!start) return [];
    const found = (await AgentSession.list(agent, start, this.log)).flatMap((s) => this.allowed(agent, s) ?? []);
    return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_PER_AGENT);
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
