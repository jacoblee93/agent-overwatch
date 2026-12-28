/**
 * Threads and each agent's default settings on disk (threads.json and
 * agent-settings.json in the overwatch home, 0600), written atomically.
 * With no path (tests), nothing is read or written.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThreadSetting } from "./acp-session.ts";
import type { ThreadRecord } from "./sessions.ts";

const MAX_THREADS_PERSISTED = 200;
const SAVE_DELAY_MS = 1000;

export class ThreadStore {
  private readonly path: string | null;
  private readonly log: (msg: string) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: (() => Iterable<ThreadRecord>) | null = null;

  constructor(path: string | null, log: (msg: string) => void) {
    this.path = path;
    this.log = log;
  }

  loadThreads(): ThreadRecord[] {
    return this.read<ThreadRecord[]>(this.path, "threads") ?? [];
  }

  /** Save soon (changes come in bursts while an agent streams). */
  scheduleSave(threads: () => Iterable<ThreadRecord>) {
    this.pending = threads;
    if (!this.path || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, SAVE_DELAY_MS);
  }

  /** Save now (e.g. on shutdown). The most recently updated threads are kept. */
  flush(threads?: () => Iterable<ThreadRecord>) {
    const source = threads ?? this.pending;
    if (!this.path || !source) return;
    const keep = [...source()]
      .filter((t) => t.status !== "closed" && t.status !== "opened")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_THREADS_PERSISTED);
    this.write(this.path, keep, "threads");
  }

  loadAgentDefaults(): Record<string, ThreadSetting[]> {
    return this.read<Record<string, ThreadSetting[]>>(this.agentSettingsPath(), "agent settings") ?? {};
  }

  saveAgentDefaults(defaults: Record<string, ThreadSetting[]>) {
    const path = this.agentSettingsPath();
    if (path) this.write(path, defaults, "agent settings");
  }

  private agentSettingsPath() {
    return this.path ? join(dirname(this.path), "agent-settings.json") : null;
  }

  private read<T>(path: string | null, what: string): T | undefined {
    if (!path || !existsSync(path)) return undefined;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch (e) {
      this.log(`could not read ${what} (${path}): ${(e as Error).message}`);
      return undefined;
    }
  }

  private write(path: string, data: unknown, what: string) {
    try {
      writeFileSync(path + ".tmp", JSON.stringify(data), { mode: 0o600 });
      renameSync(path + ".tmp", path);
    } catch (e) {
      this.log(`failed to save ${what} (${path}): ${(e as Error).message}`);
    }
  }
}
