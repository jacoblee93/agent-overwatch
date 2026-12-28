/**
 * The subset of ACP v1 (protocolVersion = 1) types this client uses.
 * See https://agentclientprotocol.com/protocol/overview
 */

export const ACP_PROTOCOL_VERSION = 1;

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string; title?: string }
  | { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } };

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

export interface ToolCallFields {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: ToolCallStatus;
  content?: ToolCallContent[];
  locations?: Array<{ path: string; line?: number }>;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface PlanEntry {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

export type SessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: ContentBlock }
  | { sessionUpdate: "agent_message_chunk"; content: ContentBlock }
  | { sessionUpdate: "agent_thought_chunk"; content: ContentBlock }
  | ({ sessionUpdate: "tool_call" } & ToolCallFields)
  | ({ sessionUpdate: "tool_call_update" } & ToolCallFields)
  | { sessionUpdate: "plan"; entries: PlanEntry[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: Array<{ name: string; description: string }> }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "session_info_update"; title?: string | null }
  | { sessionUpdate: string; [k: string]: unknown };

export interface SessionNotification {
  sessionId: string;
  update: SessionUpdate;
}

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
}

export interface RequestPermissionParams {
  sessionId: string;
  toolCall: ToolCallFields;
  options: PermissionOption[];
}

export type RequestPermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

/**
 * `elicitation/create` (agent → client): structured questions, e.g. Claude's
 * AskUserQuestion tool. Only offered by agents when the client advertises
 * `clientCapabilities.elicitation.form`. We support form mode, scoped to a session.
 */
export interface EnumOption {
  const: string;
  title?: string;
  description?: string;
}

export interface ElicitationProperty {
  type?: string;
  title?: string;
  description?: string;
  /** Single select, titled. */
  oneOf?: EnumOption[];
  /** Single select, untitled. */
  enum?: string[];
  /** Multi select. */
  items?: { anyOf?: EnumOption[]; enum?: string[] };
  [k: string]: unknown;
}

export interface CreateElicitationParams {
  mode: string;
  sessionId?: string;
  toolCallId?: string;
  message: string;
  requestedSchema?: { type?: string; properties?: Record<string, ElicitationProperty>; required?: string[] };
  [k: string]: unknown;
}

export type CreateElicitationResult =
  | { action: "accept"; content: Record<string, string | string[]> }
  | { action: "decline" }
  | { action: "cancel" };

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    /** Present when session/new and session/load accept a `systemPrompt` (appended by default). */
    sessionCapabilities?: { systemPrompt?: unknown; /** Present when session/list works. */ list?: unknown };
  };
  agentInfo?: { name: string; title?: string; version?: string };
  authMethods?: Array<{ id: string; name: string; description?: string }>;
}

/** One session from session/list, wherever it was started. */
export interface SessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  /** ISO 8601 */
  updatedAt?: string | null;
  archived?: boolean;
}

export interface SessionConfigSelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface SessionConfigSelectGroup {
  group: string;
  name: string;
  options: SessionConfigSelectOption[];
}

/** A session setting the agent lets the client change (ACP "session config options"). */
export interface SessionConfigOption {
  id: string;
  name: string;
  description?: string;
  /** "mode" | "model" | "model_config" | "thought_level" | "other" | "_custom"… */
  category?: string;
  type: string; // "select" | "boolean" | future types
  currentValue: string | boolean;
  options?: Array<SessionConfigSelectOption | SessionConfigSelectGroup>;
}

export interface NewSessionResult {
  sessionId: string;
  modes?: { currentModeId: string; availableModes: Array<{ id: string; name: string; description?: string }> };
  configOptions?: SessionConfigOption[] | null;
}

export function contentToText(block: ContentBlock | undefined | null): string {
  if (!block) return "";
  switch (block.type) {
    case "text":
      return block.text;
    case "resource_link":
      return `[${block.title ?? block.name}](${block.uri})`;
    case "resource":
      return block.resource.text ?? `[resource ${block.resource.uri}]`;
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    default:
      return "";
  }
}
