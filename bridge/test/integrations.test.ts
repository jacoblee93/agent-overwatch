import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../src/config.ts";
import { ChangeFeed } from "../src/events.ts";
import { cleanBody, GitHubSource, parseGitHubRemote, type Runner } from "../src/github.ts";
import { LinearSource } from "../src/linear.ts";
import { createHandler } from "../src/server.ts";
import { findLinks, SessionManager } from "../src/sessions.ts";
import { expect } from "./expect.ts";

const home = mkdtempSync(join(tmpdir(), "ow-int-"));
process.env.OVERWATCH_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

describe("linear", () => {
  test("lists open assigned issues with the key in the Authorization header", async () => {
    const calls: Array<{ auth: string | null; body: string }> = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      calls.push({ auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
      return Response.json({
        data: {
          viewer: {
            assignedIssues: {
              nodes: [
                {
                  id: "1",
                  identifier: "ENG-7",
                  title: "Fix login",
                  description: "Steps…",
                  url: "https://linear.app/acme/issue/ENG-7/fix-login",
                  priority: 2,
                  updatedAt: "2026-11-20T00:00:00Z",
                  branchName: "jacob/eng-7-fix-login",
                  state: { name: "In Progress" },
                  team: { key: "ENG" },
                },
              ],
            },
          },
        },
      });
    }) as unknown as typeof fetch;
    const linear = new LinearSource(() => "lin_api_test", fakeFetch);
    expect(linear.enabled).toBe(true);
    const issues = await linear.issues();
    expect(issues.map((i) => `${i.identifier} ${i.state} ${i.title}`)).toEqual(["ENG-7 In Progress Fix login"]);
    expect(issues[0]!.branchName).toBe("jacob/eng-7-fix-login");
    expect(calls[0]!.auth).toBe("lin_api_test");
    expect(calls[0]!.body).toContain("completed");
    await linear.issues(); // cached
    expect(calls.length).toBe(1);
  });

  test("not logged in / rejected key give clear errors", async () => {
    await new LinearSource(() => undefined).issues().then(
      () => {
        throw new Error("should fail");
      },
      (e) => expect(e.message).toContain("overwatch linear login"),
    );
    const rejected = new LinearSource(() => "bad", (async () => new Response("", { status: 401 })) as unknown as typeof fetch);
    await rejected.issues().then(
      () => {
        throw new Error("should fail");
      },
      (e) => expect(e.message).toContain("rejected"),
    );
  });
});

describe("github", () => {
  const prNode = {
    number: 42,
    title: "Speed up search",
    body: "Does things.\n<!-- bot marker -->",
    url: "https://github.com/acme/app/pull/42",
    isDraft: false,
    updatedAt: "2026-11-24T00:00:00Z",
    repository: { nameWithOwner: "acme/app" },
    headRefName: "overwatch/speed-up-1a2b",
    baseRefName: "main",
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    reviewDecision: "CHANGES_REQUESTED",
    mergeable: "CONFLICTING",
    reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
  };
  const ran: string[][] = [];
  const fake: Runner = async (args) => {
    ran.push(args);
    if (args[0] === "auth") return { ok: true, out: "" };
    if (args[0] === "api" && args[1] === "graphql" && args[3]?.includes("search("))
      return { ok: true, out: JSON.stringify({ data: { search: { nodes: [prNode, {}] } } }) };
    if (args[0] === "api" && args[1] === "graphql") {
      return {
        ok: true,
        out: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
                              { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "CANCELLED" },
                              { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
                              { __typename: "StatusContext", context: "deploy", state: "PENDING" },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      };
    }
    if (args[1]?.endsWith("/issues/42/comments?per_page=100"))
      return { ok: true, out: JSON.stringify([{ id: 1, user: { login: "ann" }, body: "LGTM?", created_at: "2026-11-24T01:00:00Z" }]) };
    if (args[1]?.endsWith("/pulls/42/reviews?per_page=100"))
      return {
        ok: true,
        out: JSON.stringify([
          { id: 2, user: { login: "bob" }, body: "", state: "CHANGES_REQUESTED", submitted_at: "2026-11-24T02:00:00Z" },
          { id: 3, user: { login: "cy" }, body: "", state: "COMMENTED", submitted_at: "2026-11-24T02:30:00Z" },
        ]),
      };
    if (args[1]?.endsWith("/pulls/42/comments?per_page=100"))
      return {
        ok: true,
        out: JSON.stringify([
          { id: 4, user: { login: "bob" }, body: "<!-- x -->Rename this", created_at: "2026-11-24T03:00:00Z", path: "src/a.ts", line: 7 },
        ]),
      };
    return { ok: false, out: `unexpected: ${args.join(" ")}` };
  };

  test("open PRs carry CI, review, conflicts and unresolved threads", async () => {
    const gh = new GitHubSource(() => [], fake);
    const [pr] = await gh.pullRequests();
    expect([pr!.id, pr!.ci, pr!.review, pr!.conflicts, pr!.unresolvedThreads, pr!.branch]).toEqual([
      "acme/app#42",
      "FAILURE",
      "CHANGES_REQUESTED",
      true,
      1,
      "overwatch/speed-up-1a2b",
    ]);
    expect(pr!.body).toBe("Does things.");
  });

  test("checks (failures first) and comments of all three kinds, oldest first", async () => {
    const gh = new GitHubSource(() => [], fake);
    expect((await gh.checks("acme", "app", 42)).map((c) => `${c.name}:${c.state}`)).toEqual([
      "test:FAILURE",
      "deploy:PENDING",
      "lint:SUCCESS",
    ]);
    const comments = await gh.comments("acme", "app", 42);
    expect(comments.map((c) => `${c.kind}:${c.author}`)).toEqual(["comment:ann", "review:bob", "inline:bob"]); // empty COMMENTED review dropped
    expect(comments[2]!.body).toBe("Rename this");
    expect(comments[2]!.path).toBe("src/a.ts");
  });

  test("retries a GitHub timeout once, then falls back to the last list", async () => {
    let calls = 0;
    let failNext = 1;
    const flaky: Runner = async (args) => {
      if (args[0] === "api" && args[1] === "graphql") {
        calls++;
        if (failNext > 0) {
          failNext--;
          return { ok: false, out: "unexpected end of JSON input" };
        }
      }
      return fake(args);
    };
    const gh = new GitHubSource(() => [], flaky);
    expect((await gh.pullRequests()).length).toBe(1);
    expect(calls).toBe(2);
    (gh as any).prCache.get("").at = 0; // expire the cache
    failNext = 2;
    expect((await gh.pullRequests()).length).toBe(1); // both attempts failed: stale list
    expect(calls).toBe(4);
  });

  test("PRs for one directory search only its GitHub repo", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "ow-repo-"));
    const plainDir = mkdtempSync(join(tmpdir(), "ow-plain-"));
    execFileSync("git", ["init", "-q", repoDir]);
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", "git@github.com:Acme/App.git"]);
    const before = ran.length;
    const gh = new GitHubSource(
      () => [
        { id: "app", name: "app", path: repoDir },
        { id: "notes", name: "notes", path: plainDir },
      ],
      fake,
    );
    const [pr] = await gh.pullRequests("app");
    expect(pr!.directoryId).toBe("app");
    const search = ran.slice(before).find((a) => a[1] === "graphql")!;
    expect(search.at(-1)).toBe("q=is:pr is:open author:@me sort:updated-desc repo:acme/app");
    await gh.pullRequests("notes").then(
      () => {
        throw new Error("should fail");
      },
      (e) => expect(e.message).toContain("isn't a GitHub checkout"),
    );
    await gh.pullRequests("nope").then(
      () => {
        throw new Error("should fail");
      },
      (e) => expect(e.message).toContain("unknown directory"),
    );
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(plainDir, { recursive: true, force: true });
  });

  test("rejects bad repo names before running gh", async () => {
    const before = ran.length;
    const gh = new GitHubSource(() => [], fake);
    await gh.comments("acme", "app;rm -rf ~", 1).then(
      () => {
        throw new Error("should fail");
      },
      () => {},
    );
    await gh.checks("-acme", "app", 1).then(
      () => {
        throw new Error("should fail");
      },
      () => {},
    );
    expect(ran.length).toBe(before);
  });

  test("helpers", () => {
    expect(parseGitHubRemote("git@github.com:acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGitHubRemote("https://github.com/acme/app")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGitHubRemote("https://gitlab.com/acme/app.git")).toBeUndefined();
    expect(cleanBody("a\n\n\n\nb<!-- hidden\nmarker -->")).toBe("a\n\nb");
    expect(
      findLinks("opened https://github.com/acme/app/pull/42 for https://linear.app/acme/issue/ENG-7/fix-login").map((l) => l.id),
    ).toEqual(["acme/app#42", "ENG-7"]);
  });

  test("a thread started from a PR is linked to it, both ways", async () => {
    const TOKEN = "test-token-0123456789abcdefghijkl";
    const config = {
      hostName: "t",
      token: TOKEN,
      agents: [{ id: "mock", name: "Mock", command: process.execPath, args: [join(import.meta.dirname, "../src/mock-agent.ts")] }],
      directories: [{ id: "tmp", name: "tmp", path: home }],
    } as unknown as Config;
    const sessions = new SessionManager(config, new ChangeFeed(), () => {}, null);
    const github = new GitHubSource(() => config.directories, fake);
    const handle = createHandler({ config, feed: new ChangeFeed(), sessions, github });
    const call = async (path: string, body?: unknown) =>
      (
        await handle(
          new Request(`http://x${path}`, {
            method: body ? "POST" : "GET",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
          }),
        )
      ).json();

    const t = await call("/api/threads", {
      agentId: "mock",
      directoryId: "tmp",
      prompt: "no-permission\nContinue https://github.com/acme/app/pull/42",
    });
    for (let i = 0; i < 50 && (await call(`/api/threads/${t.id}`)).status !== "awaiting_reply"; i++) await sleep(50);
    const prs = await call("/api/github/prs");
    expect(prs.pullRequests[0].threadIds).toEqual([t.id]);
    const detail = await call(`/api/threads/${t.id}`);
    expect(detail.links.map((l: any) => l.id)).toEqual(["acme/app#42"]);
    expect(detail.pullRequests.map((p: any) => `${p.id} ${p.ci}`)).toEqual(["acme/app#42 FAILURE"]);
    const pr = await call("/api/github/prs/acme/app/42");
    expect(pr.threadIds).toEqual([t.id]);
    expect(pr.checks.length).toBe(3);
    sessions.shutdown();
  });
});

describe("linear endpoint override", () => {
  test("Linear by default; a stand-in only over https or to localhost (the API key goes with it)", async () => {
    const { linearEndpoint } = await import("../src/linear.ts");
    expect(linearEndpoint(undefined)).toBe("https://api.linear.app/graphql");
    expect(linearEndpoint("http://127.0.0.1:4000/graphql")).toBe("http://127.0.0.1:4000/graphql");
    expect(linearEndpoint("https://linear.example.com/graphql")).toBe("https://linear.example.com/graphql");
    let threw = false;
    try {
      linearEndpoint("http://evil.example.com/graphql");
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
