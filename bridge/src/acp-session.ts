/**
 * One agent process and its ACP session. This is the only place that speaks ACP:
 * it starts the agent, does the handshake, opens or loads the session, and turns
 * what the agent sends into protocol-neutral events (`AgentUpdate`, approvals,
 * questions) for the SessionManager. A future protocol version would be another
 * implementation of this same surface.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { attachToProcess, type JsonRpcPeer } from "./acp/connection.ts";
import {
  ACP_PROTOCOL_VERSION,
  contentToText,
  type CreateElicitationParams,
  type CreateElicitationResult,
  type InitializeResult,
  type NewSessionResult,
  type PermissionOption,
  type RequestPermissionOutcome,
  type RequestPermissionParams,
  type SessionConfigOption,
  type SessionInfo,
  type SessionNotification,
  type StopReason,
  type ToolCallFields,
} from "./acp/types.ts";
import type { AgentConfig } from "./config.ts";
import { type Question, questionsFrom } from "./questions.ts";
import { VERSION } from "./version.ts";

/**
 * A setting the watch can change, from the agent's ACP config options: the
 * model, the reasoning effort ("thought_level") and the mode, in that order.
 * Other categories and non-select options aren't shown on the watch.
 */
export interface ThreadSetting {
  id: string;
  name: string;
  category: "model" | "thought_level" | "mode";
  currentValue: string;
  options: Array<{ value: string; name: string }>;
}

const SHOWN_CATEGORIES = ["model", "thought_level", "mode"] as const;

export function toSettings(opts: SessionConfigOption[] | null | undefined): ThreadSetting[] {
  const out: ThreadSetting[] = [];
  for (const o of opts ?? []) {
    const category = SHOWN_CATEGORIES.find((c) => c === o.category);
    if (!category || o.type !== "select" || typeof o.currentValue !== "string") continue;
    const options = (o.options ?? []).flatMap((x) =>
      "group" in x ? x.options.map((y) => ({ value: y.value, name: y.name })) : [{ value: x.value, name: x.name }],
    );
    if (options.length) out.push({ id: o.id, name: o.name, category, currentValue: o.currentValue, options });
  }
  return out.sort((a, b) => SHOWN_CATEGORIES.indexOf(a.category) - SHOWN_CATEGORIES.indexOf(b.category));
}

/** What the agent reports while it works. */
export type AgentUpdate =
  | { kind: "text"; role: "agent" | "thought" | "user"; text: string }
  | { kind: "tool"; call: ToolCallFields }
  | { kind: "plan"; entries: Array<{ content: string; status: string }> }
  | { kind: "settings"; settings: ThreadSetting[] }
  | { kind: "mode"; modeId: string }
  | { kind: "title"; title: string };

export interface ApprovalRequest {
  toolCall: ToolCallFields;
  options: PermissionOption[];
}

export interface QuestionRequest {
  message: string;
  questions: Question[];
  /** Fields the form marks required. */
  required: string[];
}

export interface SessionHandlers {
  update(u: AgentUpdate): void;
  /** Resolves with the chosen option, or null when it's cancelled. */
  approval(req: ApprovalRequest): Promise<string | null>;
  question(req: QuestionRequest): Promise<CreateElicitationResult>;
  /** This session's agent process went away (not called when we close it). */
  closed(session: AgentSession, reason: string): void;
}

export interface OpenOptions {
  agent: AgentConfig;
  cwd: string;
  /** Prefix for log lines, e.g. "[claude:1a2b3c4d]". */
  tag: string;
  log: (msg: string) => void;
  handlers: SessionHandlers;
  /** Extra system-prompt text, for agents that accept it. */
  systemPrompt?: string;
  /** Load this session instead of starting a new one. */
  resume?: string;
  /** With `resume`: gets the history the agent replays (by default it's ignored, since the thread already has it). */
  onReplay?: (u: AgentUpdate) => void;
  /** Give up (and stop the agent) if the session isn't open by then. */
  timeoutMs?: number;
}

/** Enough for the most recent sessions, without paging through years of them. */
const MAX_LIST_PAGES = 5;
const LIST_TIMEOUT_MS = 30_000;

const CLIENT = {
  protocolVersion: ACP_PROTOCOL_VERSION,
  // No fs or terminal: agents use their own tools. Form elicitation: agents can ask
  // multiple-choice questions (e.g. Claude's AskUserQuestion).
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
  clientInfo: { name: "agent-overwatch", title: "AgentOverwatch", version: VERSION },
};

function startProcess(agent: AgentConfig, cwd: string): ChildProcessWithoutNullStreams {
  // argv array, no shell: the command and args come only from the bridge config.
  return spawn(agent.command, agent.args ?? [], {
    cwd,
    env: { ...process.env, ...agent.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

async function initialize(peer: JsonRpcPeer): Promise<InitializeResult> {
  const init = await peer.request<InitializeResult>("initialize", CLIENT);
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new Error(`agent speaks ACP protocol v${init.protocolVersion}; AgentOverwatch supports v${ACP_PROTOCOL_VERSION}`);
  }
  return init;
}

export class AgentSession {
  readonly sessionId: string;
  readonly supportsLoad: boolean;
  /** As the agent reported them when the session opened (later changes arrive as updates). */
  readonly settings: ThreadSetting[];

  private readonly peer: JsonRpcPeer;
  private readonly proc: ChildProcessWithoutNullStreams;
  private closing = false;

  private constructor(
    peer: JsonRpcPeer,
    proc: ChildProcessWithoutNullStreams,
    sessionId: string,
    supportsLoad: boolean,
    settings: ThreadSetting[],
  ) {
    this.peer = peer;
    this.proc = proc;
    this.sessionId = sessionId;
    this.supportsLoad = supportsLoad;
    this.settings = settings;
  }

  /** Start the agent and open (or load) a session. Fails, with the process stopped, if the handshake does. */
  static async open(o: OpenOptions): Promise<AgentSession> {
    const proc = startProcess(o.agent, o.cwd);
    const peer = attachToProcess(proc, (m) => o.log(`${o.tag} ${m}`));
    let session: AgentSession | undefined;
    let sessionId = o.resume;
    let replaying = false;
    const timer = o.timeoutMs ? setTimeout(() => proc.kill(), o.timeoutMs) : undefined;

    peer.onNotification("session/update", (params: SessionNotification) => {
      if (sessionId && params?.sessionId && params.sessionId !== sessionId) return;
      const u = toUpdate(params);
      if (!u) return;
      if (replaying) o.onReplay?.(u);
      else o.handlers.update(u);
    });
    peer.onRequest(
      "session/request_permission",
      async (params: RequestPermissionParams): Promise<{ outcome: RequestPermissionOutcome }> => {
        const optionId = await o.handlers.approval({
          toolCall: params.toolCall ?? { toolCallId: "" },
          options: (params.options ?? []).map((x) => ({ optionId: x.optionId, name: x.name, kind: x.kind })),
        });
        return { outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId } };
      },
    );
    peer.onRequest("elicitation/create", (params: CreateElicitationParams): Promise<CreateElicitationResult> => {
      const questions = params && sessionId && params.sessionId === sessionId ? questionsFrom(params) : [];
      // URL mode, request-scoped (setup) forms and forms we can't show: declined, so the agent carries on.
      if (!questions.length) return Promise.resolve({ action: "decline" });
      const required = (params.requestedSchema?.required ?? []).filter((r) => typeof r === "string");
      return o.handlers.question({ message: params.message ?? "", questions, required });
    });
    // Other agent→client methods (fs, terminal) fall through to "method not found".
    peer.onClose((reason) => {
      if (session && !session.closing) o.handlers.closed(session, reason);
    });

    try {
      const init = await initialize(peer);
      const supportsLoad = Boolean(init.agentCapabilities?.loadSession);
      const systemPrompt =
        o.systemPrompt && init.agentCapabilities?.sessionCapabilities?.systemPrompt
          ? { systemPrompt: { mode: "append", content: [{ type: "text", text: o.systemPrompt }] } }
          : {};
      if (init.authMethods?.length) {
        o.log(
          `${o.tag} agent advertises auth methods (${init.authMethods.map((m) => m.id).join(", ")}); ` +
            "authenticate it once from a terminal/editor if session/new fails.",
        );
      }
      let settings: ThreadSetting[];
      if (o.resume) {
        replaying = true;
        try {
          const res = await peer.request<Partial<NewSessionResult> | null>("session/load", {
            sessionId: o.resume,
            cwd: o.cwd,
            mcpServers: [],
            ...systemPrompt,
          });
          settings = toSettings(res?.configOptions);
        } finally {
          replaying = false;
        }
      } else {
        const res = await peer.request<NewSessionResult>("session/new", { cwd: o.cwd, mcpServers: [], ...systemPrompt });
        sessionId = res.sessionId;
        settings = toSettings(res.configOptions);
      }
      session = new AgentSession(peer, proc, sessionId!, supportsLoad, settings);
      return session;
    } catch (e) {
      peer.close("handshake failed");
      proc.kill();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Start the agent, open a session to read its settings (its defaults), and stop it. */
  static async readDefaults(agent: AgentConfig, cwd: string, log: (msg: string) => void): Promise<ThreadSetting[]> {
    const proc = startProcess(agent, cwd);
    const peer = attachToProcess(proc, (m) => log(`[${agent.id}:probe] ${m}`));
    const timer = setTimeout(() => proc.kill(), 60_000);
    try {
      await initialize(peer);
      const res = await peer.request<NewSessionResult>("session/new", { cwd, mcpServers: [] });
      return toSettings(res.configOptions);
    } finally {
      clearTimeout(timer);
      peer.close("done");
      proc.kill();
    }
  }

  /** The agent's sessions, including ones started elsewhere (its own app, an editor, a terminal). Empty if it can't list or load them. */
  static async list(agent: AgentConfig, cwd: string, log: (msg: string) => void): Promise<SessionInfo[]> {
    const proc = startProcess(agent, cwd);
    const peer = attachToProcess(proc, (m) => log(`[${agent.id}:list] ${m}`));
    const timer = setTimeout(() => proc.kill(), LIST_TIMEOUT_MS);
    try {
      const { agentCapabilities: can } = await initialize(peer);
      if (!can?.loadSession || !can.sessionCapabilities?.list) return [];
      const out: SessionInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const res = await peer.request<{ sessions?: SessionInfo[]; nextCursor?: string | null }>("session/list", cursor ? { cursor } : {});
        out.push(...(res.sessions ?? []));
        cursor = res.nextCursor ?? undefined;
        if (!cursor) break;
      }
      return out;
    } finally {
      clearTimeout(timer);
      peer.close("done");
      proc.kill();
    }
  }

  /** Run a turn. Resolves when it ends, with why. */
  async prompt(text: string): Promise<StopReason | undefined> {
    const res = await this.peer.request<{ stopReason: StopReason } | null>("session/prompt", {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text }],
    });
    return res?.stopReason;
  }

  /** Stop the current turn. Pending approvals and questions are cancelled by the caller. */
  cancel() {
    this.peer.notify("session/cancel", { sessionId: this.sessionId });
  }

  /**
   * Change a setting. Returns the complete, possibly changed, set (e.g. a new model's effort levels)
   * when the agent sends it, or null when it doesn't (the change applied as asked).
   */
  async setSetting(id: string, value: string): Promise<ThreadSetting[] | null> {
    const res = await this.peer.request<{ configOptions?: SessionConfigOption[] } | null>("session/set_config_option", {
      sessionId: this.sessionId,
      configId: id,
      value,
    });
    return res?.configOptions ? toSettings(res.configOptions) : null;
  }

  /** Stop the agent process. `closed` isn't called for this. */
  close(reason = "closed by user") {
    this.closing = true;
    this.peer.close(reason);
    this.proc.kill(); // a no-op if it already exited
  }
}

/** An ACP session/update as an AgentUpdate (or nothing, for ones the watch doesn't show). */
function toUpdate(n: SessionNotification): AgentUpdate | undefined {
  const u = n?.update as Record<string, any> | undefined;
  if (!u || typeof u.sessionUpdate !== "string") return undefined;
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      return { kind: "text", role: "agent", text: contentToText(u.content) };
    case "agent_thought_chunk":
      return { kind: "text", role: "thought", text: contentToText(u.content) };
    case "user_message_chunk":
      return { kind: "text", role: "user", text: contentToText(u.content) };
    case "tool_call":
    case "tool_call_update":
      return { kind: "tool", call: u as ToolCallFields };
    case "plan":
      return { kind: "plan", entries: Array.isArray(u.entries) ? u.entries : [] };
    case "config_option_update":
      return { kind: "settings", settings: toSettings(u.configOptions) };
    case "current_mode_update":
      return typeof u.currentModeId === "string" ? { kind: "mode", modeId: u.currentModeId } : undefined;
    case "session_info_update":
      return typeof u.title === "string" && u.title.trim() ? { kind: "title", title: u.title.trim() } : undefined;
    default:
      // available_commands_update, usage_update, etc. are not surfaced on the watch.
      return undefined;
  }
}
