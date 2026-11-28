import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "./expect.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { ChangeFeed } from "../src/events.ts";
import { createHandler } from "../src/server.ts";
import { SessionManager } from "../src/sessions.ts";

const home = mkdtempSync(join(tmpdir(), "overwatch-test-"));
process.env.OVERWATCH_HOME = home;

const TOKEN = "test-token-0123456789abcdefghijkl";
const config: Config = {
  hostName: "test-host",
  listen: { hostname: "127.0.0.1", port: 0 },
  secure: { hostname: "127.0.0.1", port: 1, pairPort: 2 },
  token: TOKEN,
  agents: [
    { id: "mock", name: "Mock Agent", command: process.execPath, args: [join(import.meta.dirname, "../src/mock-agent.ts")] },
    {
      id: "mock-v2",
      name: "v2-only Mock",
      command: process.execPath,
      args: [join(import.meta.dirname, "../src/mock-agent.ts")],
      env: { MOCK_PROTOCOL_VERSION: "2" },
    },
    {
      id: "mock-load",
      name: "Resumable Mock",
      command: process.execPath,
      args: [join(import.meta.dirname, "../src/mock-agent.ts")],
      env: { MOCK_LOAD_SESSION: "1" },
    },
  ],
  directories: [{ id: "tmp", name: "Tmp", path: home }],
};

const feed = new ChangeFeed();
const sessions = new SessionManager(config, feed, () => {}, null);
const handle = createHandler({ config, feed, sessions });

function call(path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = init.token === undefined ? TOKEN : init.token;
  if (token) headers.authorization = `Bearer ${token}`;
  return handle(
    new Request(`http://localhost${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers,
      body: init.body ? JSON.stringify(init.body) : undefined,
    }),
  );
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error("timed out");
}

after(() => {
  sessions.shutdown();
  rmSync(home, { recursive: true, force: true });
});

describe("auth", () => {
  test("rejects missing and wrong tokens", async () => {
    expect((await call("/api/overview", { token: null })).status).toBe(401);
    expect((await call("/api/overview", { token: "nope" })).status).toBe(401);
    expect((await call("/api/overview")).status).toBe(200);
  });

  test("health is public", async () => {
    expect((await call("/api/health", { token: null })).status).toBe(200);
  });
});

describe("ACP threads", () => {
  let threadId = "";

  test("rejects unknown agents and directories", async () => {
    expect((await call("/api/threads", { body: { agentId: "bash", directoryId: "tmp", prompt: "x" } })).status).toBe(400);
    expect((await call("/api/threads", { body: { agentId: "mock", directoryId: "/etc", prompt: "x" } })).status).toBe(400);
  });

  test("starts a thread, surfaces a permission request, and completes after approval", async () => {
    const res = await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "fix the build" } });
    expect(res.status).toBe(201);
    threadId = (await res.json()).id;

    const perm = await waitFor(async () => {
      const o = await (await call("/api/overview")).json();
      return o.pending[0];
    });
    expect(perm.title).toBe("Run `pnpm test`");
    expect(perm.detail).toBe("pnpm test");
    expect(perm.options.map((o: any) => o.optionId)).toEqual(["approve", "reject"]);

    const t1 = await (await call(`/api/threads/${threadId}`)).json();
    expect(t1.status).toBe("needs_input");

    // Replying while it's working is refused.
    expect((await call(`/api/threads/${threadId}/prompt`, { body: { text: "hello?" } })).status).toBe(409);
    expect((await call(`/api/inputs/${perm.id}`, { body: { optionId: "bogus" } })).status).toBe(400);
    expect((await call(`/api/inputs/${perm.id}`, { body: { optionId: "approve" } })).status).toBe(200);

    const done = await waitFor(async () => {
      const t = await (await call(`/api/threads/${threadId}`)).json();
      return t.status === "awaiting_reply" ? t : undefined;
    });
    const agentText = done.transcript
      .filter((i: any) => i.kind === "agent")
      .map((i: any) => i.text)
      .join("");
    expect(agentText).toContain("Sure, working on: fix the build");
    expect(agentText).toContain("Done. Anything else?");
    const tool = done.transcript.find((i: any) => i.kind === "tool");
    expect(tool.status).toBe("completed");
    expect(done.transcript.find((i: any) => i.kind === "plan").text).toContain("Run tests");
    expect(done.canReply).toBe(true);
  });

  test("follow-up prompt in the same session", async () => {
    expect((await call(`/api/threads/${threadId}/prompt`, { body: { text: "no-permission" } })).status).toBe(200);
    const t = await waitFor(async () => {
      const t = await (await call(`/api/threads/${threadId}`)).json();
      return t.status === "awaiting_reply" && t.transcript.filter((i: any) => i.kind === "user").length === 2 ? t : undefined;
    });
    expect(t.preview).toContain("Anything else?");
  });

  test("agent settings: discovered, applied at start, changed mid-thread", async () => {
    const discovered = await (await call("/api/agents/mock/settings")).json();
    // Only model / effort / mode selects, in that order; the boolean "verbose" is left out.
    expect(discovered.settings.map((x: any) => `${x.category}:${x.currentValue}`)).toEqual([
      "model:fast",
      "thought_level:low",
      "mode:default",
    ]);
    expect((await call("/api/agents/nope/settings")).status).toBe(404);

    const res = await call("/api/threads", {
      body: { agentId: "mock", directoryId: "tmp", prompt: "no-permission", settings: { model: "smart", effort: "high", mode: "bogus" } },
    });
    const { id } = await res.json();
    const started = await waitFor(async () => {
      const d = await (await call(`/api/threads/${id}`)).json();
      return d.status === "awaiting_reply" ? d : undefined;
    });
    // effort "high" only exists once the model is "smart": the model must be set first.
    expect(started.settings.map((x: any) => x.currentValue)).toEqual(["smart", "high", "default"]);
    expect(started.transcript.some((i: any) => i.kind === "system" && i.text.includes("bogus"))).toBe(true);

    const changed = await (await call(`/api/threads/${id}/settings`, { body: { id: "model", value: "fast" } })).json();
    // Switching to "fast" drops "high"; the agent's full response wins.
    expect(changed.settings.map((x: any) => x.currentValue)).toEqual(["fast", "low", "default"]);
    expect(changed.transcript.at(-1).text).toBe("Model: Mock Fast");
    expect((await call(`/api/threads/${id}/settings`, { body: { id: "model", value: "huge" } })).status).toBe(400);

    // Defaults for the picker are the agent's, not this thread's.
    expect((await (await call("/api/agents/mock/settings")).json()).settings[0].currentValue).toBe("fast");
  });

  test("changing a setting on a done thread resumes its agent; resuming keeps the thread's settings", async () => {
    const { id } = await (
      await call("/api/threads", {
        body: { agentId: "mock-load", directoryId: "tmp", prompt: "no-permission", settings: { model: "smart" } },
      })
    ).json();
    await waitFor(async () => (await (await call(`/api/threads/${id}`)).json()).status === "awaiting_reply" || undefined);
    await call(`/api/threads/${id}/done`, { method: "POST" }); // stops the agent

    // The mock loads sessions with its defaults (model "fast"); the thread's "smart" comes back, then effort applies.
    const res = await call(`/api/threads/${id}/settings`, { body: { id: "effort", value: "high" } });
    expect(res.status).toBe(200);
    const changed = await res.json();
    expect(changed.settings.map((x: any) => x.currentValue)).toEqual(["smart", "high", "default"]);
    expect(changed.status).toBe("done");
    expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
  });

  test("resuming restores every setting, including ones the model's choices depend on", async () => {
    // "high" effort only exists on the "smart" model, and the mock loads sessions with "fast" / "low".
    const { id } = await (
      await call("/api/threads", {
        body: { agentId: "mock-load", directoryId: "tmp", prompt: "no-permission", settings: { model: "smart", effort: "high" } },
      })
    ).json();
    await waitFor(async () => (await (await call(`/api/threads/${id}`)).json()).status === "awaiting_reply" || undefined);
    await call(`/api/threads/${id}/done`, { method: "POST" }); // stops the agent
    const res = await call(`/api/threads/${id}/settings`, { body: { id: "mode", value: "plan" } });
    expect(res.status).toBe(200);
    expect((await res.json()).settings.map((x: any) => x.currentValue)).toEqual(["smart", "high", "plan"]);
    expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
  });

  test("a bridge restart keeps threads waiting on you; one cut off mid-turn says so", async () => {
    const path = join(home, "threads-restart.json");
    const until = async (m: SessionManager, id: string, status: string) => {
      for (let i = 0; i < 100; i++) {
        if (m.getThread(id).status === status) return;
        await sleep(50);
      }
      throw new Error(`thread never got to ${status} (is ${m.getThread(id).status})`);
    };
    const before = new SessionManager(config, new ChangeFeed(), () => {}, path);
    const waiting = await before.startThread("mock-load", "tmp", "no-permission");
    const busy = await before.startThread("mock-load", "tmp", "deploy"); // stops at a permission request
    await until(before, waiting.id, "awaiting_reply");
    await until(before, busy.id, "needs_input");
    before.shutdown();

    const after = new SessionManager(config, new ChangeFeed(), () => {}, path);
    expect(after.getThread(waiting.id).status).toBe("awaiting_reply");
    const cut = after.getThread(busy.id);
    expect(cut.status).toBe("disconnected");
    expect(cut.transcript.at(-1)?.text).toContain("restarted mid-turn");
    // Replying resumes the session as usual.
    await after.sendPrompt(waiting.id, "no-permission");
    await until(after, waiting.id, "awaiting_reply");
    after.shutdown();
  });

  test("agents that accept a system prompt are told replies are read on a watch", async () => {
    const t = await sessions.startThread("mock", "tmp", "show-system-prompt");
    for (let i = 0; i < 100 && sessions.getThread(t.id).status !== "awaiting_reply"; i++) await sleep(50);
    const reply = sessions
      .getThread(t.id)
      .transcript.filter((x: any) => x.kind === "agent")
      .at(-1)!.text;
    expect(reply).toContain("Apple Watch");
  });

  test("questions from the agent (form elicitation): tap an option, add a note, or skip", async () => {
    const { id } = await (await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "ask" } })).json();
    const q = await waitFor(async () => (await (await call("/api/overview")).json()).pending.find((p: any) => p.threadId === id));
    expect(q.title).toBe("Which cache should I use?");
    expect(q.questions.length).toBe(1);
    expect(q.questions[0].options.map((o: any) => o.label)).toEqual(["Redis", "SQLite"]);
    expect(q.questions[0].textField).toBe("question_0_custom");
    expect((await (await call(`/api/threads/${id}`)).json()).pendingInput.kind).toBe("question");

    // Only the form's fields and options, and not as a tool approval.
    expect((await call(`/api/inputs/${q.id}`, { body: { answers: { question_0: "Memcached" } } })).status).toBe(400);
    expect((await call(`/api/inputs/${q.id}`, { body: { answers: { evil: "x" } } })).status).toBe(400);
    expect((await call(`/api/inputs/${q.id}`, { body: { optionId: "approve" } })).status).toBe(400);
    expect(
      (await call(`/api/inputs/${q.id}`, { body: { answers: { question_0: "SQLite", question_0_custom: "in memory" } } })).status,
    ).toBe(200);
    const done = await waitFor(async () => {
      const t = await (await call(`/api/threads/${id}`)).json();
      return t.status === "awaiting_reply" ? t : undefined;
    });
    expect(done.transcript.some((i: any) => i.kind === "system" && i.text === "You answered: SQLite, in memory")).toBe(true);
    expect(done.transcript.filter((i: any) => i.kind === "agent").at(-1).text).toBe("answer: SQLite (in memory)");

    // Dismissing it declines: the agent hears you skipped it and carries on.
    expect((await call(`/api/threads/${id}/prompt`, { body: { text: "ask" } })).status).toBe(200);
    const q2 = await waitFor(async () => (await (await call("/api/overview")).json()).pending.find((p: any) => p.threadId === id));
    expect((await call(`/api/inputs/${q2.id}`, { body: { cancel: true } })).status).toBe(200);
    const skipped = await waitFor(async () => {
      const t = await (await call(`/api/threads/${id}`)).json();
      return t.status === "awaiting_reply" && t.transcript.at(-1).text === "answer: decline" ? t : undefined;
    });
    expect(skipped.pendingInput).toBeUndefined();
    expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
  });

  test("always allow: the exact command joins the approval rules and isn't asked again", async () => {
    try {
      const { id } = await (await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "deploy" } })).json();
      const perm = await waitFor(async () => (await (await call("/api/overview")).json()).pending.find((p: any) => p.threadId === id));
      expect(perm.alwaysAllowCommand).toBe("pnpm test");
      // Remembering a rejection isn't a thing.
      expect((await call(`/api/inputs/${perm.id}`, { body: { optionId: "reject", remember: true } })).status).toBe(400);
      expect((await call(`/api/inputs/${perm.id}`, { body: { optionId: "approve", remember: true } })).status).toBe(200);
      await waitFor(async () => ((await (await call(`/api/threads/${id}`)).json()).status === "awaiting_reply" ? true : undefined));
      expect(config.approvals?.autoAllow?.commands).toEqual(["pnpm test"]);
      expect(config.approvals?.autoAllow?.kinds).toEqual(["read", "search", "think"]);

      expect((await call(`/api/threads/${id}/prompt`, { body: { text: "deploy" } })).status).toBe(200);
      const t = await waitFor(async () => {
        const t = await (await call(`/api/threads/${id}`)).json();
        return t.status === "awaiting_reply" && t.transcript.some((i: any) => i.text === "Auto-approved: Run `pnpm test`") ? t : undefined;
      });
      expect(t.pendingInput).toBeUndefined();
      expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
    } finally {
      delete config.approvals;
    }
  });

  test("cancel answers pending permission with cancelled", async () => {
    const res = await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "deploy" } });
    const id = (await res.json()).id;
    await waitFor(async () => (await (await call(`/api/threads/${id}`)).json()).pendingInput);
    await call(`/api/threads/${id}/cancel`, { method: "POST" });
    const t = await waitFor(async () => {
      const t = await (await call(`/api/threads/${id}`)).json();
      return t.status === "awaiting_reply" ? t : undefined;
    });
    expect(t.stopReason).toBe("cancelled");
    expect(t.pendingInput).toBeUndefined();
    expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
  });

  test("mark done: leaves the inbox, survives the cancelled turn, and replying resumes", async () => {
    const { id } = await (await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "deploy" } })).json();
    await waitFor(async () => (await (await call(`/api/threads/${id}`)).json()).pendingInput);

    // Done while it's blocked on an approval: the request goes away and the late "cancelled" turn doesn't undo it.
    const done = await (await call(`/api/threads/${id}/done`, { method: "POST" })).json();
    expect(done.status).toBe("done");
    expect(done.canReply).toBe(true); // the mock can't resume, so it stays attached
    await sleep(200);
    const o = await (await call("/api/overview")).json();
    expect(o.pending.some((p: any) => p.threadId === id)).toBe(false);
    expect(o.threads.find((t: any) => t.id === id).status).toBe("done");

    expect((await call(`/api/threads/${id}/prompt`, { body: { text: "no-permission" } })).status).toBe(200);
    await waitFor(async () => {
      const t = await (await call(`/api/threads/${id}`)).json();
      return t.status === "awaiting_reply" ? t : undefined;
    });
    expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
  });

  test("reads are auto-approved and the turn gets a summary", async () => {
    const { id } = await (await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "edit-file" } })).json();
    const t = await waitFor(async () => {
      const t = await (await call(`/api/threads/${id}`)).json();
      return t.status === "awaiting_reply" ? t : undefined;
    });
    expect(t.transcript.some((i: any) => i.kind === "system" && i.text === "Auto-approved: Read app.ts")).toBe(true);
    const edit = t.transcript.find((i: any) => i.id === "tool:edit_1");
    expect(edit.text).toBe("app.ts +2 −1");
    expect(t.transcript.at(-1).kind).toBe("summary");
    expect(t.transcript.at(-1).text).toBe("Edited 1 file (+2 −1) · read 1 file");
    expect((await call(`/api/threads/${id}/close`, { method: "POST" })).status).toBe(200);
  });

  test("housekeeping prunes idle done threads", async () => {
    const { id } = await (await call("/api/threads", { body: { agentId: "mock", directoryId: "tmp", prompt: "no-permission" } })).json();
    await waitFor(async () => ((await (await call(`/api/threads/${id}`)).json()).status === "awaiting_reply" ? true : undefined));
    await call(`/api/threads/${id}/done`, { method: "POST" });
    expect(sessions.prune(Date.now() + 6 * 86_400_000)).toBe(0); // still within 7 days
    expect(sessions.prune(Date.now() + 8 * 86_400_000)).toBeGreaterThan(0);
    expect((await call(`/api/threads/${id}`)).status).toBe(404);
  });

  test("failed handshake errors the thread and kills the agent process", async () => {
    const before = sessions.liveAgentCount;
    const res = await call("/api/threads", { body: { agentId: "mock-v2", directoryId: "tmp", prompt: "hi" } });
    const id = (await res.json()).id;
    const t = await waitFor(async () => {
      const t = await (await call(`/api/threads/${id}`)).json();
      return t.status === "error" ? t : undefined;
    });
    expect(t.error).toContain("protocol v2");
    expect(sessions.liveAgentCount).toBe(before);
  });

  test("long-poll returns when something changes", async () => {
    const o = await (await call("/api/overview")).json();
    const started = Date.now();
    const poll = call(`/api/overview?since=${o.version}&wait=10`);
    setTimeout(() => feed.bump(), 100);
    const next = await (await poll).json();
    expect(next.version).toBeGreaterThan(o.version);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
