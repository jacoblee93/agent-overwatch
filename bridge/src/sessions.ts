/**
 * Threads: one agent session each, with its transcript, its settings, and what it's
 * waiting on you for. The SessionManager ties together the agent sessions
 * (acp-session.ts), the transcript (transcript.ts), pending approvals and questions
 * (pending.ts) and saving to disk (thread-store.ts), and tells listeners when a
 * thread needs you.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RpcRequestError } from "./acp/connection.ts";
import type { CreateElicitationResult, StopReason, ToolCallFields } from "./acp/types.ts";
import { AgentSession, type AgentUpdate, type ApprovalRequest, type QuestionRequest, type ThreadSetting } from "./acp-session.ts";
import { autoAllowReason, rememberableCommand, withRememberedCommand } from "./approvals.ts";
import { type AgentConfig, type AgentKind, agentKind, type Config, overwatchHome, updateConfigFile, WATCH_PROMPT } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { ChangeFeed } from "./events.ts";
import { type PendingInput, PendingInputs, type PendingKind } from "./pending.ts";
import { describeQuestions } from "./questions.ts";
import { type OutsideSession, OutsideSessions } from "./outside-sessions.ts";
import { ThreadStore } from "./thread-store.ts";
import * as transcript from "./transcript.ts";
import { clip, type HasTranscript, MAX_HISTORY_ITEMS, MAX_TRANSCRIPT_ITEMS, type ThreadLink } from "./transcript.ts";
import { createWorktree, planWorktree, removeWorktree, type Worktree, type WorktreePlan } from "./worktrees.ts";

export type { ThreadSetting } from "./acp-session.ts";
export { toSettings } from "./acp-session.ts";
export type { PendingInput, PendingKind } from "./pending.ts";
export { findLinks, type ThreadLink, type TranscriptItem } from "./transcript.ts";

export type ThreadStatus =
  | "starting"
  | "working"
  /** Waiting on you: an approval or a question (see `pendingInput`). */
  | "needs_input"
  | "awaiting_reply"
  | "disconnected"
  | "error"
  /** You marked it done: off the inbox and the agent ring; replying picks it back up. */
  | "done"
  /**
   * Started outside the bridge, and you're only reading it. Not saved, and not one of your
   * threads (list, inbox, ring) until you reply.
   */
  | "opened"
  | "closed";

/** A thread as it's saved (threads.json). */
export interface ThreadRecord extends HasTranscript {
  id: string;
  agentId: string;
  agentName: string;
  directoryId: string;
  directoryName: string;
  cwd: string;
  title: string;
  status: ThreadStatus;
  createdAt: number;
  updatedAt: number;
  acpSessionId?: string;
  supportsLoad?: boolean;
  stopReason?: StopReason;
  error?: string;
  /** The session's current settings (model, effort, mode), if the agent exposes any. */
  settings?: ThreadSetting[];
  /** Its own git worktree and branch, if started with "New branch". */
  worktree?: Worktree;
  /** PRs and issues it's about or produced. */
  links?: ThreadLink[];
}

export interface ThreadSummary {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  agentKind: AgentKind;
  directoryName: string;
  status: ThreadStatus;
  updatedAt: number;
  preview: string;
  /** What it's waiting on you for, if anything. */
  pendingInput?: { id: string; kind: PendingKind };
  error?: string;
  /** e.g. "Edited 2 files (+12 −3) · ran 3 commands" */
  turnSummary?: string;
  /** The thread's own branch, when it runs in a worktree. */
  branch?: string;
  links: ThreadLink[];
}

export interface NeedsInputEvent {
  kind: PendingKind | "reply" | "error";
  threadId: string;
  threadTitle: string;
  agentName: string;
  message: string;
  /** For replies: what the turn did, e.g. "Edited 2 files (+12 −3) · ran 3 commands". */
  summary?: string;
  /** For approvals and questions. */
  input?: PendingInput;
}

const DAY_MS = 86_400_000;
/** Re-reading a thread's history starts its agent, so not on every look. */
const REFRESH_EVERY_MS = 15_000;
const READ_TIMEOUT_MS = 30_000;
/** How long a reply waits for a re-read that's under way. */
const REPLY_WAIT_MS = 10_000;
const isBusy = (s: ThreadStatus) => s === "working" || s === "starting" || s === "needs_input";

/** The messages, tool calls and plans among an agent's updates. */
function applyToTranscript(t: HasTranscript, u: AgentUpdate) {
  if (u.kind === "text") transcript.appendChunk(t, u.role, u.text);
  else if (u.kind === "tool") transcript.upsertTool(t, u.call);
  else if (u.kind === "plan") transcript.setPlan(t, u.entries);
}

export class SessionManager {
  private threads = new Map<string, ThreadRecord>();
  private live = new Map<string, AgentSession>();
  private pending = new PendingInputs();
  /** Recent tool calls' raw input (`threadId:toolCallId`), for agents that only send it on the tool call, not the approval request. */
  private toolInputs = new Map<string, unknown>();
  private needsInputListeners: Array<(e: NeedsInputEvent) => void> = [];
  /** Each agent's settings as a fresh session reports them (i.e. its defaults). */
  private agentDefaults = new Map<string, ThreadSetting[]>();
  private probes = new Map<string, Promise<ThreadSetting[]>>();

  /** When you last opened each session from elsewhere, to forget the ones you only read. */
  private openedAt = new Map<string, number>();

  /** Re-reads of threads' histories under way, and when each thread was last known to be current. */
  private refreshes = new Map<string, Promise<void>>();
  private currentAt = new Map<string, number>();

  private readonly config: Config;
  private readonly feed: ChangeFeed;
  private readonly log: (msg: string) => void;
  private readonly store: ThreadStore;
  private readonly outside: OutsideSessions;

  constructor(
    config: Config,
    feed: ChangeFeed,
    log: (msg: string) => void = console.log,
    persistPath: string | null = join(overwatchHome(), "threads.json"),
  ) {
    this.config = config;
    this.feed = feed;
    this.log = log;
    this.store = new ThreadStore(persistPath, log);
    this.outside = new OutsideSessions(config, log);
    this.restore();
    for (const [id, settings] of Object.entries(this.store.loadAgentDefaults())) this.agentDefaults.set(id, settings);
    this.prune();
    setInterval(() => this.prune(), 3_600_000).unref();
  }

  onNeedsInput(fn: (e: NeedsInputEvent) => void) {
    this.needsInputListeners.push(fn);
  }

  // ---- Queries ------------------------------------------------------------

  listThreads(): ThreadSummary[] {
    return [...this.threads.values()]
      .filter((t) => t.status !== "closed" && t.status !== "opened")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => this.summarize(t));
  }

  getThread(id: string, limit = 120) {
    const t = this.mustGet(id);
    return {
      ...this.summarize(t),
      directoryId: t.directoryId,
      cwd: t.cwd,
      createdAt: t.createdAt,
      stopReason: t.stopReason,
      pendingInput: this.pending.forThread(id),
      settings: t.settings ?? [],
      canReply: this.canReply(t),
      transcript: t.transcript.slice(-Math.max(1, Math.min(limit, MAX_TRANSCRIPT_ITEMS))),
    };
  }

  /** Everything agents are waiting on you for, oldest first. */
  listPending(): PendingInput[] {
    return this.pending.list();
  }

  /** Number of agent processes currently attached (for diagnostics/tests). */
  get liveAgentCount(): number {
    return this.live.size;
  }

  /**
   * Threads linked to a PR or issue: it's in their links, or (for a PR) the thread's own
   * worktree branch is the PR's branch.
   */
  threadsLinkedTo(kind: ThreadLink["kind"], id: string, pr?: { branch: string }): string[] {
    return [...this.threads.values()]
      .filter((t) => t.status !== "closed" && t.status !== "opened")
      .filter((t) => t.links?.some((l) => l.kind === kind && l.id === id) || (pr && t.worktree?.branch === pr.branch))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => t.id);
  }

  // ---- Commands -----------------------------------------------------------

  /**
   * The settings a new thread with this agent can pick from (model, effort,
   * mode), with the agent's defaults as `currentValue`. Learned from the last
   * session the agent started; if there's none yet, starts the agent once,
   * opens a session to read them, and stops it.
   */
  async agentSettings(agentId: string): Promise<ThreadSetting[]> {
    const agent = this.config.agents.find((a) => a.id === agentId);
    if (!agent) throw new HttpError(404, `unknown agent "${agentId}"`);
    const known = this.agentDefaults.get(agentId);
    if (known) return known;
    let probe = this.probes.get(agentId);
    if (!probe) {
      const cwd = this.config.directories[0]?.path ?? homedir();
      probe = AgentSession.readDefaults(agent, cwd, this.log)
        .then((settings) => {
          this.rememberAgentDefaults(agent.id, settings);
          return settings;
        })
        .finally(() => this.probes.delete(agentId));
      this.probes.set(agentId, probe);
    }
    try {
      return await probe;
    } catch (e) {
      throw new HttpError(502, `couldn't start ${agent.name} to read its settings: ${(e as Error).message}`);
    }
  }

  async startThread(
    agentId: string,
    directoryId: string,
    prompt: string,
    settings: Record<string, string> = {},
    opts: { worktree?: boolean; title?: string; branch?: string } = {},
  ): Promise<ThreadSummary> {
    const agent = this.config.agents.find((a) => a.id === agentId);
    if (!agent) throw new HttpError(400, `unknown agent "${agentId}"`);
    const ws = this.config.directories.find((w) => w.id === directoryId);
    if (!ws) throw new HttpError(400, `unknown directory "${directoryId}"`);
    const text = prompt.trim();
    if (!text) throw new HttpError(400, "prompt is required");
    // A short title (e.g. "PR #42 · add dark mode") when the prompt opens with boilerplate context.
    const title = clip((opts.title?.trim() || text).replace(/\s+/g, " "), 60);

    // Use Worktree: its own worktree, so parallel agents in one repo don't collide. The quick checks
    // answer now; the checkout (tens of seconds in a big repo) runs in the background.
    let plan: WorktreePlan | undefined;
    if (opts.worktree) {
      try {
        plan = await planWorktree(ws.path, opts.title?.trim() || text, opts.branch?.trim() || undefined);
      } catch (e) {
        throw new HttpError(400, `couldn't create a branch: ${(e as Error).message}`);
      }
    }

    const now = Date.now();
    const t: ThreadRecord = {
      id: randomUUID(),
      agentId: agent.id,
      agentName: agent.name,
      directoryId: ws.id,
      directoryName: ws.name,
      cwd: plan?.cwd ?? ws.path,
      worktree: plan?.worktree,
      title,
      status: "starting",
      createdAt: now,
      updatedAt: now,
      transcript: [],
    };
    this.threads.set(t.id, t);
    transcript.push(t, { kind: "user", text });
    this.collectLinks(t, text);
    this.changed(t);

    // Connect + prompt in the background; the watch shouldn't wait on model latency.
    void (async () => {
      try {
        if (plan) await this.checkOut(t, plan);
        if (t.status === "closed" || this.threads.get(t.id) !== t) return;
        const session = await this.connect(t, agent);
        await this.applyWanted(t, session, settings);
        this.runPrompt(t, text);
      } catch (e) {
        this.fail(t, e);
      }
    })();
    return this.summarize(t);
  }

  /**
   * An agent's sessions started outside the bridge (Robin's app, Claude Code in a terminal),
   * newest first. Starts the agent to ask, so only on demand.
   */
  async outsideSessions(agentId: string) {
    const agent = this.config.agents.find((a) => a.id === agentId);
    if (!agent) throw new HttpError(404, `unknown agent "${agentId}"`);
    let found: OutsideSession[];
    try {
      found = await this.outside.list(agent);
    } catch (e) {
      this.log(`[${agent.id}:list] couldn't list its threads: ${(e as Error).message}`);
      throw new HttpError(502, `couldn't ask ${agent.name} for its threads`);
    }
    return found
      .filter((s) => !this.attachedTo(s))
      .map((s) => ({
        sessionId: s.sessionId,
        agentId: s.agent.id,
        agentName: s.agent.name,
        agentKind: agentKind(s.agent),
        title: s.title,
        directoryName: s.directoryName,
        updatedAt: s.updatedAt,
      }));
  }

  /**
   * Read a session started outside the bridge: loads its history and stops the agent again.
   * It becomes one of your threads when you reply. Opening it again reloads it, since it may
   * have moved on meanwhile.
   */
  async openOutside(agentId: string, sessionId: string): Promise<ThreadSummary> {
    // Only what the list offers: that's where the allowed directories are enforced.
    const agent = this.config.agents.find((a) => a.id === agentId);
    const s = agent && (await this.outside.find(agent, sessionId).catch(() => undefined));
    if (!s) throw new HttpError(404, "that thread isn't available anymore; refresh the list");
    const attached = this.attachedTo(s);
    if (attached) return this.summarize(attached);

    const before = [...this.threads.values()].find((t) => t.status === "opened" && t.agentId === agentId && t.acpSessionId === sessionId);
    const t: ThreadRecord = {
      id: before?.id ?? randomUUID(),
      agentId: s.agent.id,
      agentName: s.agent.name,
      directoryId: s.directoryId,
      directoryName: s.directoryName,
      cwd: s.cwd,
      title: s.title,
      status: "opened",
      createdAt: s.updatedAt,
      updatedAt: s.updatedAt,
      acpSessionId: sessionId,
      supportsLoad: true,
      transcript: [],
    };
    try {
      const read = await this.readHistory(t, s.agent);
      t.transcript = read.transcript.slice(-MAX_TRANSCRIPT_ITEMS);
      t.settings = read.settings;
    } catch (e) {
      throw new HttpError(502, `couldn't open it in ${s.agent.name}: ${(e as Error).message}`);
    }
    // You may have replied to it while it was loading.
    const now = this.attachedTo(s);
    if (now) return this.summarize(now);
    if (before) this.teardown(before.id);
    this.collectLinks(t, transcript.plainText(t));
    this.threads.set(t.id, t);
    this.openedAt.set(t.id, Date.now());
    this.currentAt.set(t.id, Date.now());
    return this.summarize(t);
  }

  /** A session's whole history as its agent has it now. Starts the agent (its own process) and stops it again. */
  private async readHistory(t: ThreadRecord, agent: AgentConfig) {
    const read: HasTranscript = { transcript: [], maxItems: MAX_HISTORY_ITEMS };
    // Reading must never answer anything on your behalf: whatever it asks stays unanswered.
    const never = () => new Promise<never>(() => {});
    const session = await AgentSession.open({
      ...this.openOptions(t, agent),
      systemPrompt: undefined,
      handlers: { update: () => {}, approval: never, question: never, closed: () => {} },
      resume: t.acpSessionId,
      onReplay: (u) => applyToTranscript(read, u),
      timeoutMs: READ_TIMEOUT_MS,
    });
    session.close("read its history");
    return { transcript: read.transcript, settings: session.settings };
  }

  /**
   * You're looking at a thread: catch up in the background if it was continued elsewhere (the
   * agent's own app, a terminal). The watch hears about it like any other change.
   */
  refresh(threadId: string): Promise<void> {
    const t = this.threads.get(threadId);
    const running = this.refreshes.get(threadId);
    if (running) return running;
    if (!t || isBusy(t.status) || t.status === "closed" || !t.supportsLoad || !t.acpSessionId) return Promise.resolve();
    if (Date.now() - (this.currentAt.get(t.id) ?? 0) < REFRESH_EVERY_MS) return Promise.resolve();
    const done = this.catchUp(t)
      .catch((e) => this.log(`[${t.agentId}:${t.id.slice(0, 8)}] couldn't check for newer messages: ${(e as Error).message}`))
      .finally(() => {
        this.refreshes.delete(t.id);
        this.currentAt.set(t.id, Date.now());
      });
    this.refreshes.set(t.id, done);
    return done;
  }

  private async catchUp(t: ThreadRecord) {
    const { status, updatedAt } = t;
    const read = await this.readHistory(t, this.resumable(t));
    // You replied, or something else happened to it meanwhile: that wins.
    if (this.threads.get(t.id) !== t || t.status !== status || t.updatedAt !== updatedAt) return;
    const merged = transcript.mergeReplay(t.transcript, read.transcript, status === "error");
    if (!merged) {
      if (read.transcript.length && !transcript.overlaps(t.transcript, read.transcript))
        this.log(`[${t.agentId}:${t.id.slice(0, 8)}] its agent's history has nothing in common with what's here, so it's left as it was`);
      return;
    }
    t.transcript = merged;
    // An agent still attached from your last reply doesn't know about the new messages: the next
    // reply loads the session again.
    this.teardown(t.id);
    if (t.status === "error" || t.status === "disconnected") {
      t.status = "awaiting_reply";
      t.error = undefined;
    }
    this.collectLinks(t, transcript.plainText(t));
    this.changed(t);
  }

  /** Before acting on a thread: let a re-read finish, so the agent works from the latest. */
  private async settled(threadId: string) {
    const running = this.refreshes.get(threadId);
    if (!running) return;
    const waited = new AbortController();
    await Promise.race([running, sleep(REPLY_WAIT_MS, undefined, { signal: waited.signal }).catch(() => {})]);
    waited.abort();
  }

  /** The thread of yours that a session belongs to, if any. */
  private attachedTo(s: OutsideSession): ThreadRecord | undefined {
    return [...this.threads.values()].find(
      (t) => t.agentId === s.agent.id && t.acpSessionId === s.sessionId && t.status !== "opened" && t.status !== "closed",
    );
  }

  async sendPrompt(threadId: string, text: string) {
    const t = this.mustGet(threadId);
    const body = text.trim();
    if (!body) throw new HttpError(400, "text is required");
    await this.settled(t.id);
    if (isBusy(t.status)) throw new HttpError(409, "agent is still working; cancel it first or wait for its turn to end");
    if (t.status === "closed") throw new HttpError(409, "thread is closed");

    if (!this.live.has(t.id)) {
      const agent = this.resumable(t);
      t.status = "starting";
      transcript.push(t, { kind: "user", text: body });
      this.changed(t);
      try {
        await this.reconnect(t, agent);
      } catch (e) {
        this.fail(t, e);
        throw new HttpError(502, `could not resume session: ${(e as Error).message}`);
      }
      this.runPrompt(t, body);
      return;
    }
    transcript.push(t, { kind: "user", text: body });
    this.runPrompt(t, body);
  }

  async setSetting(threadId: string, settingId: string, value: string) {
    const t = this.mustGet(threadId);
    await this.settled(t.id);
    if (t.status === "closed") throw new HttpError(409, "thread is closed");
    const known = t.settings?.find((x) => x.id === settingId);
    if (!known) throw new HttpError(400, `unknown setting "${settingId}"`);
    if (!known.options.some((o) => o.value === value)) throw new HttpError(400, `"${value}" isn't an option for ${known.name}`);
    // A done or idle thread's agent may have been stopped (Mark done, a bridge restart):
    // resume its session first, like a reply would.
    if (!this.live.has(t.id)) {
      const agent = this.resumable(t);
      try {
        await this.reconnect(t, agent);
      } catch (e) {
        throw new HttpError(502, `could not resume session: ${(e as Error).message}`);
      }
      if (t.status === "disconnected" || t.status === "error") {
        t.status = "awaiting_reply";
        t.error = undefined;
      }
    }
    const session = this.live.get(t.id);
    // Resuming can refresh the list (e.g. a new model's effort levels), so look it up again.
    const setting = t.settings?.find((x) => x.id === settingId);
    const option = setting?.options.find((o) => o.value === value);
    if (!session || !setting || !option) throw new HttpError(409, `${known.name} can't be changed right now`);
    await this.applySetting(t, session, setting.id, option.value);
    transcript.push(t, { kind: "system", text: `${setting.name}: ${option.name}` });
    this.changed(t);
  }

  cancel(threadId: string) {
    const t = this.mustGet(threadId);
    // Per spec: everything the turn was waiting on is answered "cancelled".
    this.pending.cancelThread(t.id);
    this.live.get(t.id)?.cancel();
    transcript.cancelRunningTools(t);
    this.changed(t);
  }

  /**
   * Resolve a thread: it leaves the inbox and the agent ring but stays in the
   * list. A running turn is cancelled. Agents that can resume (session/load)
   * are stopped to free resources; others stay attached so you can still reply.
   */
  markDone(threadId: string) {
    const t = this.mustGet(threadId);
    if (t.status === "closed") throw new HttpError(409, "thread is closed");
    if (t.status === "starting") throw new HttpError(409, "the agent is still starting; try again in a moment");
    if (t.status === "done") return;
    if (t.status === "working" || t.status === "needs_input") this.cancel(threadId);
    t.status = "done";
    if (t.supportsLoad && t.acpSessionId) this.teardown(t.id);
    transcript.push(t, { kind: "system", text: "Marked done" });
    this.changed(t);
  }

  /** Delete: stop the agent and drop the thread. Its worktree goes too, unless that would lose work. */
  async close(threadId: string): Promise<{ keptWorktree?: string }> {
    const t = this.mustGet(threadId);
    this.cancel(threadId);
    this.teardown(t.id);
    t.status = "closed";
    this.changed(t);
    return { keptWorktree: await this.cleanUpWorktree(t) };
  }

  /**
   * Answer an approval with one of its options (null dismisses it). With `remember`, an
   * allow also adds the call's exact command to the approval rules, so it's never asked again.
   * For a question, null skips it (the agent hears you declined).
   */
  approve(inputId: string, optionId: string | null, remember = false) {
    const answered = this.pending.approve(inputId, optionId, remember);
    if (answered.remember) this.rememberCommand(answered.remember);
    this.settle(answered.input, answered.said);
  }

  /** Answer a question from the agent: `{ [questionId or its textField]: value | value[] }`. */
  answer(inputId: string, answers: Record<string, unknown>) {
    const answered = this.pending.answer(inputId, answers);
    this.settle(answered.input, answered.said);
  }

  shutdown() {
    for (const id of this.live.keys()) this.teardown(id);
    this.store.flush(() => this.threads.values());
  }

  /** Housekeeping: drop done and errored threads that have been idle past the retention window. */
  prune(now = Date.now()) {
    for (const [id, at] of this.openedAt) {
      if (now - at < DAY_MS) continue;
      this.openedAt.delete(id);
      if (this.threads.get(id)?.status !== "opened") continue;
      this.teardown(id);
      this.threads.delete(id);
    }
    const days = this.config.housekeeping?.doneRetentionDays ?? 7;
    if (!(days > 0)) return 0;
    let removed = 0;
    for (const t of this.threads.values()) {
      const stale = (t.status === "done" || t.status === "error" || t.status === "closed") && now - t.updatedAt > days * DAY_MS;
      if (!stale) continue;
      this.teardown(t.id);
      this.threads.delete(t.id);
      void this.cleanUpWorktree(t);
      removed++;
    }
    if (removed) {
      this.log(`housekeeping: removed ${removed} thread(s) idle for more than ${days} day(s)`);
      this.feed.bump();
      this.store.scheduleSave(() => this.threads.values());
    }
    return removed;
  }

  // ---- Agent sessions -----------------------------------------------------

  /** Start the thread's agent with a new session. */
  private async connect(t: ThreadRecord, agent: AgentConfig): Promise<AgentSession> {
    const session = await AgentSession.open(this.openOptions(t, agent));
    t.acpSessionId = session.sessionId;
    t.supportsLoad = session.supportsLoad;
    t.settings = session.settings;
    this.rememberAgentDefaults(agent.id, session.settings);
    this.live.set(t.id, session);
    return session;
  }

  /** Start the thread's agent again and load its session, keeping the settings the thread was using. */
  private async reconnect(t: ThreadRecord, agent: AgentConfig): Promise<AgentSession> {
    // Agents may load a session with their defaults: note what the thread had.
    const chosen = Object.fromEntries((t.settings ?? []).map((x) => [x.id, x.currentValue]));
    const session = await AgentSession.open({ ...this.openOptions(t, agent), resume: t.acpSessionId });
    t.supportsLoad = session.supportsLoad;
    if (session.settings.length) t.settings = session.settings;
    this.live.set(t.id, session);
    // In display order, looking each one up again: restoring the model can change the effort choices.
    for (const id of (t.settings ?? []).map((x) => x.id)) {
      const setting = t.settings?.find((x) => x.id === id);
      const value = chosen[id];
      if (!setting || !value || setting.currentValue === value || !setting.options.some((o) => o.value === value)) continue;
      try {
        await this.applySetting(t, session, id, value);
      } catch (e) {
        transcript.push(t, { kind: "system", text: `Couldn't restore ${setting.name}: ${(e as Error).message}` });
      }
    }
    return session;
  }

  /** Change a setting, keeping the thread's copy current (the agent may send back the whole new set). */
  private async applySetting(t: ThreadRecord, session: AgentSession, id: string, value: string) {
    const all = await session.setSetting(id, value);
    t.settings = all ?? (t.settings ?? []).map((s) => (s.id === id ? { ...s, currentValue: value } : s));
  }

  /** Settings picked for a new thread, in display order (the model first: it can change the effort choices). */
  private async applyWanted(t: ThreadRecord, session: AgentSession, wanted: Record<string, string>) {
    for (const id of (t.settings ?? []).map((x) => x.id)) {
      const value = wanted[id];
      const setting = t.settings?.find((x) => x.id === id);
      if (!value || !setting || setting.currentValue === value) continue;
      if (!setting.options.some((o) => o.value === value)) {
        transcript.push(t, { kind: "system", text: `${setting.name} "${value}" isn't available; using the agent's default.` });
        continue;
      }
      await this.applySetting(t, session, id, value);
    }
  }

  private openOptions(t: ThreadRecord, agent: AgentConfig) {
    // Agents that accept extra system-prompt text are told their replies are read on a watch.
    const watchPrompt = this.config.watchPrompt === undefined ? WATCH_PROMPT : this.config.watchPrompt;
    return {
      agent,
      cwd: t.cwd,
      tag: `[${agent.id}:${t.id.slice(0, 8)}]`,
      log: this.log,
      systemPrompt: watchPrompt || undefined,
      handlers: {
        update: (u: AgentUpdate) => this.applyUpdate(t, u),
        approval: (req: ApprovalRequest) => this.requestApproval(t, req),
        question: (req: QuestionRequest) => this.askQuestion(t, req),
        closed: (session: AgentSession, reason: string) => this.agentExited(t, session, reason),
      },
    };
  }

  /** The agent for a thread whose process is gone, if its session can be resumed. */
  private resumable(t: ThreadRecord): AgentConfig {
    if (!t.supportsLoad || !t.acpSessionId) throw new HttpError(409, "the agent process is gone and this agent can't resume sessions");
    const agent = this.config.agents.find((a) => a.id === t.agentId);
    const ws = this.config.directories.find((w) => w.id === t.directoryId);
    if (!agent || !ws) throw new HttpError(409, "agent or directory no longer configured");
    return agent;
  }

  private runPrompt(t: ThreadRecord, text: string) {
    const session = this.live.get(t.id);
    if (!session) {
      this.fail(t, new Error("agent is not connected"));
      return;
    }
    t.status = "working";
    t.stopReason = undefined;
    t.error = undefined;
    t.turnToolIds = [];
    this.changed(t);
    session
      .prompt(text)
      .then((stopReason) => {
        this.currentAt.set(t.id, Date.now());
        t.stopReason = stopReason;
        if (t.status === "closed" || t.status === "done") return;
        t.status = "awaiting_reply";
        if (stopReason && stopReason !== "end_turn") {
          transcript.push(t, { kind: "system", text: `Turn ended: ${stopReason.replace(/_/g, " ")}` });
        }
        this.collectLinks(t, transcript.plainText(t));
        const summary = transcript.endTurn(t);
        if (summary) transcript.push(t, { kind: "summary", text: summary });
        this.changed(t);
        if (stopReason !== "cancelled") {
          this.emit({
            kind: "reply",
            threadId: t.id,
            threadTitle: t.title,
            agentName: t.agentName,
            message: clip(transcript.lastAgentText(t) || "Finished its turn", 180),
            summary,
          });
        }
      })
      .catch((e) => {
        if (t.status === "closed" || t.status === "done") return;
        this.fail(t, e);
      });
  }

  private applyUpdate(t: ThreadRecord, u: AgentUpdate) {
    switch (u.kind) {
      case "text":
      case "plan":
        applyToTranscript(t, u);
        break;
      case "tool":
        this.noteTool(t, u.call);
        break;
      case "settings":
        t.settings = u.settings;
        break;
      case "mode": {
        const mode = t.settings?.find((x) => x.category === "mode");
        if (mode) mode.currentValue = u.modeId;
        break;
      }
      case "title":
        t.title = clip(u.title, 80);
        break;
    }
    this.changed(t, false);
  }

  private noteTool(t: ThreadRecord, tc: ToolCallFields) {
    transcript.upsertTool(t, tc);
    if (tc.rawInput == null) return;
    const key = `${t.id}:${tc.toolCallId}`;
    this.toolInputs.delete(key);
    this.toolInputs.set(key, tc.rawInput);
    if (this.toolInputs.size > 500) this.toolInputs.delete(this.toolInputs.keys().next().value!);
  }

  /** A tool call that needs approving: auto-approved by the rules, or it waits for you. */
  private requestApproval(t: ThreadRecord, req: ApprovalRequest): Promise<string | null> {
    const tc = req.toolCall;
    if (tc.toolCallId) this.noteTool(t, tc);
    const existing = tc.toolCallId ? transcript.toolItem(t, tc.toolCallId) : undefined;
    const allowOnce = req.options.find((o) => o.kind === "allow_once");
    const kind = tc.kind ?? existing?.toolKind;
    const rawInput = tc.rawInput ?? this.toolInputs.get(`${t.id}:${tc.toolCallId}`) ?? undefined;

    // Approval rules: answer routine requests (reads, allow-listed commands) without bothering you.
    if (allowOnce && autoAllowReason(this.config, kind, rawInput)) {
      transcript.push(t, { kind: "system", text: `Auto-approved: ${tc.title ?? existing?.title ?? "tool call"}` });
      this.changed(t, false);
      return Promise.resolve(allowOnce.optionId);
    }
    const always = allowOnce ? rememberableCommand(this.config, kind, rawInput) : undefined;
    const { input, done } = this.pending.approval({
      ...this.inputBase(t),
      title: tc.title ?? existing?.title ?? "Approval requested",
      toolKind: kind,
      detail: transcript.describeToolCall(tc) ?? existing?.text,
      options: req.options,
      ...(always ? { alwaysAllowCommand: always } : {}),
    });
    this.waiting(t, input);
    return done;
  }

  /** The agent asks you something: it waits like an approval does. */
  private askQuestion(t: ThreadRecord, req: QuestionRequest): Promise<CreateElicitationResult> {
    const { questions } = req;
    const { input, done } = this.pending.question(
      {
        ...this.inputBase(t),
        title: clip(questions.length === 1 ? questions[0]!.text : req.message || "The agent has questions", 300),
        toolKind: "question",
        detail: questions.length === 1 ? undefined : clip(describeQuestions(questions), 1_000),
        questions,
      },
      req.required,
    );
    this.waiting(t, input);
    return done;
  }

  private inputBase(t: ThreadRecord) {
    return { threadId: t.id, threadTitle: t.title, agentName: t.agentName, agentKind: this.kindOf(t.agentId) };
  }

  private waiting(t: ThreadRecord, input: PendingInput) {
    t.status = "needs_input";
    this.changed(t);
    this.emit({ kind: input.kind, threadId: t.id, threadTitle: t.title, agentName: t.agentName, message: input.title, input });
  }

  /** Something it was waiting on was answered: note it in the transcript and carry on. */
  private settle(input: PendingInput, said: string) {
    const t = this.threads.get(input.threadId);
    if (!t) return;
    transcript.push(t, { kind: "system", text: said });
    if (t.status === "needs_input" && !this.pending.forThread(t.id)) t.status = "working";
    this.changed(t);
  }

  private agentExited(t: ThreadRecord, session: AgentSession, reason: string) {
    // Only the thread's current session counts (not one it has since replaced).
    if (this.live.get(t.id) !== session) return;
    this.live.delete(t.id);
    this.pending.cancelThread(t.id);
    // Waiting on you with a resumable session: nothing's lost, the next reply restarts the agent.
    if (t.status === "awaiting_reply" && t.supportsLoad && t.acpSessionId) return;
    if (t.status === "opened" || t.status === "closed" || t.status === "error" || t.status === "done") return;
    t.status = t.supportsLoad ? "disconnected" : "error";
    if (!t.supportsLoad) t.error = reason;
    transcript.push(t, {
      kind: "system",
      text: `Agent process ended (${reason}).${t.supportsLoad ? " Reply to pick up where it left off." : ""}`,
    });
    this.changed(t);
  }

  private teardown(id: string) {
    const session = this.live.get(id);
    if (!session) return;
    this.live.delete(id);
    session.close();
  }

  private fail(t: ThreadRecord, e: unknown) {
    const msg = e instanceof RpcRequestError ? e.message : String((e as Error)?.message ?? e);
    this.log(`[${t.agentId}:${t.id.slice(0, 8)}] error: ${msg}`);
    t.status = "error";
    t.error = clip(msg, 500);
    transcript.push(t, { kind: "system", text: `Error: ${t.error}` });
    this.changed(t);
    this.emit({ kind: "error", threadId: t.id, threadTitle: t.title, agentName: t.agentName, message: t.error });
  }

  // ---- Helpers ------------------------------------------------------------

  /** Add a command to the approval rules, here and in the config file (which the bridge reloads). */
  private rememberCommand(command: string) {
    this.config.approvals = withRememberedCommand(this.config, command);
    try {
      updateConfigFile((c) => {
        c.approvals = withRememberedCommand(c, command);
      });
      this.log(`approvals: always allowing \`${command}\``);
    } catch (e) {
      this.log(`couldn't save the approval rule for \`${command}\`: ${(e as Error).message}`);
    }
  }

  private rememberAgentDefaults(agentId: string, settings: ThreadSetting[]) {
    this.agentDefaults.set(agentId, structuredClone(settings));
    this.store.saveAgentDefaults(Object.fromEntries(this.agentDefaults));
  }

  /** Checkouts still running, by thread id (cleanup waits for them). */
  private checkouts = new Map<string, Promise<void>>();

  private async checkOut(t: ThreadRecord, plan: WorktreePlan) {
    const started = Date.now();
    const done = createWorktree(plan);
    this.checkouts.set(
      t.id,
      done.catch(() => {}),
    );
    try {
      await done;
      this.log(`worktree ${plan.worktree.path} on ${plan.worktree.branch} (${Date.now() - started}ms)`);
    } catch (e) {
      t.worktree = undefined; // nothing was left behind
      throw new Error(`couldn't create a branch: ${(e as Error).message}`);
    } finally {
      this.checkouts.delete(t.id);
    }
  }

  private async cleanUpWorktree(t: ThreadRecord): Promise<string | undefined> {
    await this.checkouts.get(t.id);
    if (!t.worktree) return undefined;
    const wt = t.worktree;
    t.worktree = undefined;
    try {
      const r = await removeWorktree(wt);
      this.log(r.removed ? `removed worktree ${wt.path}` : `worktree ${r.kept}`);
      return r.kept;
    } catch (e) {
      this.log(`couldn't clean up worktree ${wt.path}: ${String(e)}`);
      return `kept ${wt.path}`;
    }
  }

  private mustGet(id: string) {
    const t = this.threads.get(id);
    if (!t) throw new HttpError(404, "thread not found");
    return t;
  }

  private canReply(t: ThreadRecord) {
    if (t.status === "awaiting_reply") return true;
    if (t.status === "opened") return true;
    if (t.status === "done" && (this.live.has(t.id) || (t.supportsLoad && t.acpSessionId))) return true;
    if ((t.status === "disconnected" || t.status === "error") && t.supportsLoad && t.acpSessionId) return true;
    return false;
  }

  private collectLinks(t: ThreadRecord, text: string) {
    for (const link of transcript.findLinks(text)) {
      t.links ??= [];
      if (!t.links.some((l) => l.kind === link.kind && l.id === link.id)) t.links.push(link);
    }
  }

  private kindOf(agentId: string): AgentKind {
    const agent = this.config.agents.find((a) => a.id === agentId);
    return agent ? agentKind(agent) : "other";
  }

  private summarize(t: ThreadRecord): ThreadSummary {
    const pending = this.pending.forThread(t.id);
    return {
      id: t.id,
      title: t.title,
      agentId: t.agentId,
      agentName: t.agentName,
      agentKind: this.kindOf(t.agentId),
      directoryName: t.directoryName,
      status: t.status,
      updatedAt: t.updatedAt,
      preview: transcript.preview(t),
      ...(pending ? { pendingInput: { id: pending.id, kind: pending.kind } } : {}),
      error: t.error,
      turnSummary: transcript.latestTurnSummary(t),
      branch: t.worktree?.branch,
      links: t.links ?? [],
    };
  }

  private emit(e: NeedsInputEvent) {
    for (const l of this.needsInputListeners) {
      try {
        l(e);
      } catch (err) {
        this.log(`needs-input listener failed: ${String(err)}`);
      }
    }
  }

  private changed(t: ThreadRecord, touch = true) {
    if (touch) t.updatedAt = Date.now();
    else t.updatedAt = Math.max(t.updatedAt, Date.now() - 1);
    this.feed.bump();
    this.store.scheduleSave(() => this.threads.values());
  }

  private restore() {
    for (const t of this.store.loadThreads()) {
      // A thread waiting on you is still waiting on you: replying resumes its session.
      // One that was mid-turn was cut off, and says so.
      if (t.status === "awaiting_reply" && t.supportsLoad && t.acpSessionId) {
        // unchanged
      } else if (t.status !== "closed" && t.status !== "error" && t.status !== "done") {
        if (isBusy(t.status))
          transcript.push(t, { kind: "system", text: "The bridge restarted mid-turn. Reply to pick up where it left off." });
        t.status = t.supportsLoad && t.acpSessionId ? "disconnected" : "error";
        if (t.status === "error") t.error ??= "The bridge restarted, and this agent can't resume sessions.";
      }
      this.threads.set(t.id, t);
    }
  }
}
