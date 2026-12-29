import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../src/config.ts";
import { ChangeFeed } from "../src/events.ts";
import { createHandler } from "../src/server.ts";
import { SessionManager } from "../src/sessions.ts";
import { expect } from "./expect.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "ow-outside-")));
process.env.OVERWATCH_HOME = home;
const project = join(home, "project");
mkdirSync(join(project, "app"), { recursive: true });
mkdirSync(join(home, "project-secret"));

const TOKEN = "test-token-0123456789abcdefghijkl";
const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
const listed = [
  { sessionId: "in-app", cwd: join(project, "app"), title: "In a subdirectory", updatedAt: at(2) },
  { sessionId: "remote", cwd: "/", title: "Runs in the cloud", updatedAt: at(3) },
  { sessionId: "archived", cwd: "/", title: "Archived", updatedAt: at(4), archived: true },
  { sessionId: "elsewhere", cwd: home, title: "Not an allowed directory", updatedAt: at(5) },
  { sessionId: "sibling", cwd: join(home, "project-secret"), title: "Same prefix, not inside", updatedAt: at(5) },
  { sessionId: "climbs", cwd: join(project, "..") + "/project/../project-secret", title: "Climbs out", updatedAt: at(5) },
  { sessionId: "gone", cwd: join(project, "deleted"), title: "Directory is gone", updatedAt: at(5) },
];
/** What the session has beyond the mock's own history: written when it's "continued elsewhere". */
const history = join(home, "history.json");
const mock = { command: process.execPath, args: [join(import.meta.dirname, "../src/mock-agent.ts")] };
/** Notes each start of the agent, then runs it. */
const counted = [
  "--import",
  `data:text/javascript,import{appendFileSync}from"node:fs";appendFileSync(${encodeURIComponent(JSON.stringify(join(home, "started-cloud")))},"x")`,
  ...mock.args,
];
const config = {
  hostName: "t",
  token: TOKEN,
  agents: [
    {
      id: "cloud",
      name: "Cloud",
      ...mock,
      args: counted,
      env: { MOCK_LOAD_SESSION: "1", MOCK_SESSIONS: JSON.stringify(listed), MOCK_HISTORY: history },
    },
    { id: "plain", name: "Can't list", ...mock },
    {
      id: "broken",
      name: "Broken",
      command: process.execPath,
      args: ["-e", `fs.appendFileSync(${JSON.stringify(join(home, "started-broken"))}, "x"); process.exit(1)`],
    },
  ],
  directories: [{ id: "project", name: "project", path: project }],
} as unknown as Config;
const saved = join(home, "threads.json");
const sessions = new SessionManager(config, new ChangeFeed(), () => {}, saved);
const handle = createHandler({ config, feed: new ChangeFeed(), sessions });
const call = (path: string, body?: unknown, token = TOKEN) =>
  handle(
    new Request(`http://x${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
const get = async (path: string): Promise<any> => (await call(path)).json();
const ids = async () => (await get("/api/agents/cloud/sessions")).sessions.map((s: any) => s.sessionId);

after(() => {
  sessions.shutdown();
  rmSync(home, { recursive: true, force: true });
});

describe("threads started outside the bridge", () => {
  test("lists every page, newest first, only from allowed directories", async () => {
    expect((await call("/api/agents/cloud/sessions", undefined, "wrong")).status).toBe(401);
    const { sessions: found } = await get("/api/agents/cloud/sessions");
    expect(found.map((s: any) => [s.sessionId, s.directoryName, s.agentId])).toEqual([
      ["remote", "Cloud", "cloud"],
      ["in-app", "project", "cloud"],
    ]);
    expect(found[0].updatedAt).toBe(Date.parse(at(3)));
    expect(await get("/api/agents/plain/sessions")).toEqual({ sessions: [] });
    expect((await call("/api/agents/nope/sessions")).status).toBe(404);
  });

  test("asks an agent once for quick repeats, and only that agent; a failure is asked again", async () => {
    const starts = (id: string) => (existsSync(join(home, id)) ? readFileSync(join(home, id), "utf8").length : 0);
    const before = starts("started-cloud");
    await Promise.all([1, 2, 3].map(() => call("/api/agents/cloud/sessions")));
    expect(before).toBeGreaterThan(0);
    expect(starts("started-cloud")).toBe(before); // still fresh from the last test
    expect(starts("started-broken")).toBe(0);
    for (const n of [1, 2]) {
      const res = await Promise.all([call("/api/agents/broken/sessions"), call("/api/agents/broken/sessions")]);
      expect(res.map((r) => r.status)).toEqual([502, 502]);
      expect((await res[0]!.json()).error).toBe("couldn't ask Broken for its threads");
      expect(starts("started-broken")).toBe(n);
    }
  });

  test("won't open one that isn't offered", async () => {
    for (const sessionId of ["elsewhere", "climbs", "archived", "made-up"])
      expect((await call("/api/sessions/open", { agentId: "cloud", sessionId })).status).toBe(404);
    expect((await call("/api/sessions/open", { agentId: "plain", sessionId: "remote" })).status).toBe(404);
  });

  test("reading one shows its history but doesn't make it yours; replying does", async () => {
    const live = sessions.liveAgentCount;
    const opened = await (await call("/api/sessions/open", { agentId: "cloud", sessionId: "remote" })).json();
    expect(opened.status).toBe("opened");
    const t = await get(`/api/threads/${opened.id}`);
    expect(t.transcript.map((i: any) => i.kind)).toEqual(["user", "tool", "agent"]);
    expect(t.links.map((l: any) => l.id)).toEqual(["acme/app#7"]);
    expect(t.canReply).toBe(true);
    expect(t.cwd).toBe(project); // never "/"
    expect(sessions.liveAgentCount).toBe(live);
    expect((await get("/api/overview")).threads).toEqual([]);
    expect(await ids()).toContain("remote");

    // Again: the same thread, reloaded rather than doubled.
    const again = await (await call("/api/sessions/open", { agentId: "cloud", sessionId: "remote" })).json();
    expect(again.id).toBe(opened.id);
    expect((await get(`/api/threads/${opened.id}`)).transcript.length).toBe(3);

    expect((await call(`/api/threads/${opened.id}/prompt`, { text: "no-permission" })).status).toBe(200);
    let now: any;
    for (let i = 0; i < 100 && now?.status !== "awaiting_reply"; i++) {
      now = await get(`/api/threads/${opened.id}`);
      await sleep(25);
    }
    expect(now.status).toBe("awaiting_reply");
    expect(now.transcript[0].text).toBe("Earlier question"); // not replayed a second time
    expect(now.transcript.filter((i: any) => i.kind === "user").map((i: any) => i.text)).toEqual(["Earlier question", "no-permission"]);
    expect((await get("/api/overview")).threads.map((x: any) => x.id)).toEqual([opened.id]);
    expect(await ids()).toEqual(["in-app"]);
    // Opening it from a stale list goes to your thread.
    expect((await (await call("/api/sessions/open", { agentId: "cloud", sessionId: "remote" })).json()).status).toBe("awaiting_reply");
  });

  test("a thread of yours that was continued elsewhere catches up when you look at it", async (t) => {
    const id = (await get("/api/overview")).threads[0].id;
    const before = await get(`/api/threads/${id}`);
    const answer = before.transcript.filter((i: any) => i.kind === "agent").map((i: any) => i.text);
    const [start, end] = answer.slice(1);
    const texts = (d: any) => d.transcript.filter((i: any) => i.kind === "user" || i.kind === "agent").map((i: any) => i.text);
    expect(sessions.liveAgentCount).toBe(1); // still attached from the reply

    // Nothing new yet: it's left alone, agent and all.
    // (Replayed without the plan, so the answer comes in one piece.)
    writeFileSync(
      history,
      JSON.stringify([
        ["user", "no-permission"],
        ["agent", start + end],
      ]),
    );
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
    await sessions.refresh(id);
    expect(await get(`/api/threads/${id}`)).toEqual(before);
    expect(sessions.liveAgentCount).toBe(1);

    const mine = [
      ["user", "no-permission"],
      ["agent", start],
      ["thought", "Hm"],
      ["agent", end],
    ];
    writeFileSync(history, JSON.stringify([...mine, ["user", "Asked on the laptop"], ["agent", "Answered on the laptop"]]));
    await sessions.refresh(id); // just checked, so not again yet
    expect(texts(await get(`/api/threads/${id}`))).toEqual(texts(before));
    t.mock.timers.setTime(Date.now() + 60_000);
    // Looking at it answers right away, then catches up. A reply meanwhile waits for that.
    expect(texts(await get(`/api/threads/${id}`))).toEqual(texts(before));
    expect((await call(`/api/threads/${id}/prompt`, { text: "ask" })).status).toBe(200);
    const after = await get(`/api/threads/${id}`);
    expect(texts(after).slice(0, texts(before).length + 3)).toEqual([
      ...texts(before),
      "Asked on the laptop",
      "Answered on the laptop",
      "ask",
    ]);
    // Rows already on the watch keep their ids, and the bridge's own notes stay.
    const kept = new Set(after.transcript.map((i: any) => i.id));
    expect(before.transcript.filter((i: any) => i.kind !== "plan" && !kept.has(i.id))).toEqual([]);
    const until = async (status: string) => {
      for (let n = 0; n < 200 && (await get(`/api/threads/${id}`)).status !== status; n++) await sleep(25);
    };
    await until("needs_input");
    sessions.cancel(id);
    await until("awaiting_reply");

    // It went on for longer than the bridge keeps.
    const more = Array.from({ length: 300 }, (_, n) => [
      ["user", `More ${n}`],
      ["agent", `Done ${n}`],
    ]).flat();
    writeFileSync(
      history,
      JSON.stringify([
        ...mine,
        ["user", "Asked on the laptop"],
        ["agent", "Answered on the laptop"],
        ["user", "ask"],
        ["agent", "answer: cancel"],
        ...more,
      ]),
    );
    t.mock.timers.setTime(Date.now() + 60_000);
    await sessions.refresh(id);
    const caughtUp = texts(await get(`/api/threads/${id}?limit=400`));
    expect(caughtUp.length).toBe(400);
    expect(caughtUp.at(-1)).toBe("Done 299");
  });

  test("ones you only read aren't saved, and are forgotten after a day", async () => {
    const { id } = await (await call("/api/sessions/open", { agentId: "cloud", sessionId: "in-app" })).json();
    sessions.prune(Date.now() + 3_600_000);
    expect((await call(`/api/threads/${id}`)).status).toBe(200);
    sessions.shutdown();
    expect(JSON.parse(readFileSync(saved, "utf8")).some((t: any) => t.id === id)).toBe(false);
    sessions.prune(Date.now() + 25 * 3_600_000);
    expect((await call(`/api/threads/${id}`)).status).toBe(404);
  });
});
