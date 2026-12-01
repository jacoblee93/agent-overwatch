import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const home = realpathSync(mkdtempSync(join(tmpdir(), "ow-wt-")));
process.env.OVERWATCH_HOME = join(home, "overwatch");

const { ChangeFeed } = await import("../src/events.ts");
const { createHandler } = await import("../src/server.ts");
const { SessionManager } = await import("../src/sessions.ts");
const { removeWorktree, slugFor, worktreeRoot } = await import("../src/worktrees.ts");
const { expect } = await import("./expect.ts");
type Config = import("../src/config.ts").Config;

// A real repo with one commit on main, and a subdirectory the watch is allowed to use.
const repo = join(home, "repo");
mkdirSync(join(repo, "app"), { recursive: true });
const g = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
g(["init", "-q", "-b", "main"]);
g(["config", "user.email", "test@example.com"]);
g(["config", "user.name", "Test"]);
writeFileSync(join(repo, "app", "index.ts"), "export {};\n");
g(["add", "."]);
g(["commit", "-qm", "init"]);
const plain = join(home, "not-a-repo");
mkdirSync(plain);

const TOKEN = "test-token-0123456789abcdefghijkl";
const config = {
  hostName: "t",
  token: TOKEN,
  agents: [{ id: "mock", name: "Mock", command: process.execPath, args: [join(import.meta.dirname, "../src/mock-agent.ts")] }],
  directories: [
    { id: "app", name: "app", path: join(repo, "app") },
    { id: "plain", name: "plain", path: plain },
  ],
} as unknown as Config;
const sessions = new SessionManager(config, new ChangeFeed(), () => {}, null);
const handle = createHandler({ config, feed: new ChangeFeed(), sessions });
const call = async (path: string, body?: unknown) =>
  handle(
    new Request(`http://x${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

async function startInWorktree(prompt: string) {
  const res = await call("/api/threads", { agentId: "mock", directoryId: "app", prompt, worktree: true });
  expect(res.status).toBe(201);
  const { id } = await res.json();
  for (let i = 0; i < 100; i++) {
    const t = await (await call(`/api/threads/${id}`)).json();
    if (t.status === "awaiting_reply") return t;
    await sleep(50);
  }
  throw new Error("thread didn't finish");
}

after(() => {
  sessions.shutdown();
  rmSync(home, { recursive: true, force: true });
});

describe("worktree per thread", () => {
  test("slugs are branch-safe", () => {
    expect(/^fix-the-flaky-login-test-[0-9a-f]{4}$/.test(slugFor("Fix the flaky *login* test!"))).toBe(true);
    expect(/^thread-[0-9a-f]{4}$/.test(slugFor("¿¿??"))).toBe(true);
  });

  test("overview says which directories can branch", async () => {
    const o = await (await call("/api/overview")).json();
    expect(o.directories.map((d: any) => d.git)).toEqual([true, false]);
  });

  test("runs the agent in its own worktree and removes it when deleted", async () => {
    const t = await startInWorktree("no-permission");
    expect(t.branch.startsWith("overwatch/no-permission-")).toBe(true);
    expect(t.cwd.startsWith(worktreeRoot())).toBe(true);
    expect(t.cwd.endsWith("/app")).toBe(true); // same subdirectory as the configured directory
    expect(g(["branch", "--list", t.branch])).toContain(t.branch);

    const del = await (await call(`/api/threads/${t.id}/close`, {})).json();
    expect(del.keptWorktree).toBeUndefined();
    expect(existsSync(t.cwd)).toBe(false);
    expect(g(["branch", "--list", t.branch])).toBe("");
  });

  test("keeps a worktree with uncommitted changes or unmerged commits", async () => {
    const t = await startInWorktree("no-permission");
    const wtPath = t.cwd.replace(/\/app$/, "");
    writeFileSync(join(t.cwd, "new.ts"), "export const x = 1;\n");

    const del = await (await call(`/api/threads/${t.id}/close`, {})).json();
    expect(del.keptWorktree).toContain("1 uncommitted change");
    expect(existsSync(join(t.cwd, "new.ts"))).toBe(true);

    g(["add", "."], wtPath);
    g(["commit", "-qm", "work"], wtPath);
    const r = await removeWorktree({ repo, path: wtPath, branch: t.branch });
    expect(r.removed).toBe(false);
    expect(r.kept).toContain("1 commit not on another branch");

    // Once main has the commit, there's nothing to lose.
    g(["merge", "-q", "--ff-only", t.branch]);
    expect((await removeWorktree({ repo, path: wtPath, branch: t.branch })).removed).toBe(true);
    expect(existsSync(wtPath)).toBe(false);
  });

  test("a named branch (e.g. Linear's): created, or reused if it exists, and never deleted on cleanup", async () => {
    const res = await call("/api/threads", {
      agentId: "mock",
      directoryId: "app",
      prompt: "no-permission",
      worktree: true,
      branch: "jacob/eng-7-fix-login",
    });
    expect(res.status).toBe(201);
    const { id } = await res.json();
    let t: any;
    for (let i = 0; i < 100 && t?.status !== "awaiting_reply"; i++) {
      t = await (await call(`/api/threads/${id}`)).json();
      await sleep(50);
    }
    expect(t.branch).toBe("jacob/eng-7-fix-login");
    expect(g(["branch", "--show-current"], t.cwd)).toBe("jacob/eng-7-fix-login");
    await call(`/api/threads/${id}/close`, {});
    // Fresh branch with nothing on it: removed along with the worktree.
    expect(g(["branch", "--list", "jacob/eng-7-fix-login"])).toBe("");

    // An existing branch is checked out as-is, and left alone afterwards.
    g(["branch", "jacob/eng-8-existing"]);
    const t2 = await (
      await call("/api/threads", {
        agentId: "mock",
        directoryId: "app",
        prompt: "no-permission",
        worktree: true,
        branch: "jacob/eng-8-existing",
      })
    ).json();
    await sleep(300);
    expect((await (await call(`/api/threads/${t2.id}`)).json()).branch).toBe("jacob/eng-8-existing");
    await call(`/api/threads/${t2.id}/close`, {});
    expect(g(["branch", "--list", "jacob/eng-8-existing"])).toContain("jacob/eng-8-existing");

    // A branch already checked out (here, main in the repo itself): a new branch from it instead.
    const { id: id3 } = await (
      await call("/api/threads", { agentId: "mock", directoryId: "app", prompt: "no-permission", worktree: true, branch: "main" })
    ).json();
    let t3: any;
    for (let i = 0; i < 100 && t3?.status !== "awaiting_reply"; i++) {
      t3 = await (await call(`/api/threads/${id3}`)).json();
      await sleep(50);
    }
    expect(/^main-[0-9a-f]{4}$/.test(t3.branch)).toBe(true);
    expect(g(["branch", "--show-current"], t3.cwd)).toBe(t3.branch);
    expect(g(["rev-parse", "HEAD"], t3.cwd)).toBe(g(["rev-parse", "main"]));
    await call(`/api/threads/${id3}/close`, {});
    expect(g(["branch", "--list", t3.branch])).toBe("");

    for (const bad of ["-rf", "a..b", "x.lock", "../up", "a b"]) {
      const r = await call("/api/threads", { agentId: "mock", directoryId: "app", prompt: "hi", worktree: true, branch: bad });
      expect(r.status).toBe(400);
    }
  });

  test("refuses a branch outside a git repo", async () => {
    const res = await call("/api/threads", { agentId: "mock", directoryId: "plain", prompt: "hi", worktree: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("isn't in a git repository");
  });
});
