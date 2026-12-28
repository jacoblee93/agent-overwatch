/**
 * A tiny ACP v1 agent for tests. On each prompt it streams a message, asks for
 * permission to run a command, reports the tool result, and ends the turn.
 * If the prompt text is "no-permission" it skips the permission step; "ask" asks a
 * multiple-choice question (form elicitation) instead.
 * It also exposes model / effort / mode config options, like real agents do.
 * With MOCK_LOAD_SESSION=1 it supports session/load, which (like some real agents)
 * brings the session back with default settings. MOCK_SESSIONS (a JSON array of session/list
 * entries) also makes it list those, one per page, and replay a short history when loading them,
 * then whatever is in the MOCK_HISTORY file (a JSON array of [role, text]), if it exists.
 */
import { existsSync, readFileSync } from "node:fs";

const listed: Array<{ sessionId: string; title?: string }> = JSON.parse(process.env.MOCK_SESSIONS ?? "[]");
const sessions = new Map<string, { model: string; effort: string; mode: string }>();
/** The system-prompt text each session was given (session/new or session/load). */
const systemPrompts = new Map<string, string>();

function configOptions(s: { model: string; effort: string; mode: string }) {
  // The "smart" model offers a higher effort level, so switching models changes the effort choices.
  const efforts = s.model === "smart" ? ["low", "medium", "high"] : ["low", "medium"];
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: [
        { value: "fast", name: "Mock Fast" },
        { value: "smart", name: "Mock Smart" },
      ],
    },
    {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: s.effort,
      options: efforts.map((e) => ({ value: e, name: e[0]!.toUpperCase() + e.slice(1) })),
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: s.mode,
      options: [
        { value: "default", name: "Ask first" },
        { value: "plan", name: "Plan" },
      ],
    },
    { id: "verbose", name: "Verbose", category: "other", type: "boolean", currentValue: false },
  ];
}
let nextId = 1000;
const waiting = new Map<number, (r: any) => void>();

function send(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function update(sessionId: string, u: Record<string, unknown>) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
}
function request(method: string, params: unknown): Promise<any> {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function handle(msg: any) {
  if (msg.id !== undefined && !msg.method) {
    waiting.get(msg.id)?.(msg.result ?? { error: msg.error });
    waiting.delete(msg.id);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: Number(process.env.MOCK_PROTOCOL_VERSION ?? 1),
          agentCapabilities: {
            loadSession: process.env.MOCK_LOAD_SESSION === "1",
            sessionCapabilities: { systemPrompt: { mode: { override: {} } }, ...(listed.length ? { list: {} } : {}) },
          },
          agentInfo: { name: "mock" },
          authMethods: [],
        },
      });
      return;
    case "session/new": {
      const sid = `sess_${sessions.size + 1}`;
      const s = { model: "fast", effort: "low", mode: "default" };
      sessions.set(sid, s);
      if (params.systemPrompt) systemPrompts.set(sid, params.systemPrompt.content.map((b: any) => b.text).join("\n\n"));
      send({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: configOptions(s) } });
      return;
    }
    case "session/list": {
      const at = Number(params.cursor ?? 0);
      const nextCursor = at + 1 < listed.length ? String(at + 1) : null;
      send({ jsonrpc: "2.0", id, result: { sessions: listed.slice(at, at + 1), nextCursor } });
      return;
    }
    case "session/load": {
      if (listed.some((x) => x.sessionId === params.sessionId)) {
        const say = (sessionUpdate: string, text: string) => update(params.sessionId, { sessionUpdate, content: { type: "text", text } });
        say("user_message_chunk", "Earlier question");
        update(params.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "old_1",
          title: "Read app.ts",
          kind: "read",
          status: "completed",
        });
        say("agent_message_chunk", "Earlier answer, see https://github.com/acme/app/pull/7");
        const more = process.env.MOCK_HISTORY;
        if (more && existsSync(more))
          for (const [role, text] of JSON.parse(readFileSync(more, "utf8")))
            say(role === "thought" ? "agent_thought_chunk" : `${role}_message_chunk`, text);
      }
      const s = { model: "fast", effort: "low", mode: "default" };
      sessions.set(params.sessionId, s);
      send({ jsonrpc: "2.0", id, result: { configOptions: configOptions(s) } });
      return;
    }
    case "session/set_config_option": {
      const s = sessions.get(params.sessionId);
      const opt = s && configOptions(s).find((o) => o.id === params.configId);
      if (!s || !opt || !opt.options?.some((o) => o.value === params.value)) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid config option" } });
        return;
      }
      (s as Record<string, string>)[params.configId] = params.value;
      if (!configOptions(s)[1]!.options!.some((o) => o.value === s.effort)) s.effort = "low";
      send({ jsonrpc: "2.0", id, result: { configOptions: configOptions(s) } });
      return;
    }
    case "session/cancel":
      // The client answers outstanding permission requests with "cancelled" itself.
      return;
    case "session/prompt": {
      const sid = params.sessionId;
      const text = params.prompt?.[0]?.text ?? "";
      if (text === "show-system-prompt") {
        update(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `system prompt: ${systemPrompts.get(sid) ?? "none"}` },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      if (text === "ask") {
        // Like Claude's AskUserQuestion through claude-agent-acp: a form elicitation.
        const res = await request("elicitation/create", {
          mode: "form",
          sessionId: sid,
          toolCallId: "ask_1",
          message: "Which cache should I use?",
          requestedSchema: {
            type: "object",
            properties: {
              question_0: {
                type: "string",
                title: "Cache",
                oneOf: [
                  { const: "Redis", title: "Redis", description: "Fast, needs a server" },
                  { const: "SQLite", title: "SQLite" },
                ],
              },
              question_0_custom: { type: "string", title: "Other" },
            },
          },
        });
        const answer =
          res?.action === "accept"
            ? `${res.content.question_0 ?? ""}${res.content.question_0_custom ? ` (${res.content.question_0_custom})` : ""}`
            : res?.action;
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer: ${answer}` } });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Sure, " } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `working on: ${text}` } });
      update(sid, {
        sessionUpdate: "plan",
        entries: [{ content: "Run tests", priority: "high", status: "in_progress" }],
      });
      if (text === "edit-file") {
        // A read that asks permission (auto-approved by the default rules), then an edit.
        update(sid, {
          sessionUpdate: "tool_call",
          toolCallId: "read_1",
          title: "Read app.ts",
          kind: "read",
          status: "pending",
          locations: [{ path: "/repo/app.ts" }],
        });
        const res = await request("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "read_1" },
          options: [
            { optionId: "approve", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        update(sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: "read_1",
          status: res?.outcome?.optionId === "approve" ? "completed" : "failed",
        });
        update(sid, {
          sessionUpdate: "tool_call",
          toolCallId: "edit_1",
          title: "Edit app.ts",
          kind: "edit",
          status: "completed",
          content: [{ type: "diff", path: "/repo/app.ts", oldText: "a\nb\nc", newText: "a\nB\nc\nd" }],
        });
      } else if (text !== "no-permission") {
        update(sid, {
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          title: "Run `pnpm test`",
          kind: "execute",
          status: "pending",
          rawInput: { command: "pnpm test" },
        });
        const res = await request("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "call_1" },
          options: [
            { optionId: "approve", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        if (res?.outcome?.outcome === "cancelled") {
          send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
          return;
        }
        const ok = res?.outcome?.optionId === "approve";
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: ok ? "completed" : "failed" });
      }
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\nDone. Anything else?" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    default:
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "nope" } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    void handle(msg);
  }
}
