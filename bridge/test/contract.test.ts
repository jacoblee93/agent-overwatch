/**
 * The bridge ↔ app contract: real bridge output, written to ../../contract/*.json and
 * checked here. The watch app's tests (AgentOverwatchTests/ContractTests.swift) and the
 * relay's tests read the same files, so a change on one side that the other doesn't
 * understand fails a test instead of failing on someone's wrist.
 *
 * After a deliberate change, regenerate with `pnpm contract:update` and commit the diff.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../src/config.ts";
import { ChangeFeed } from "../src/events.ts";
import { bridgeMacMessage, pairingHmac, watchMacMessage } from "../src/pairing.ts";
import { payloadFor } from "../src/push.ts";
import { answerFor, type Question } from "../src/questions.ts";
import { createHandler } from "../src/server.ts";
import { type NeedsInputEvent, SessionManager } from "../src/sessions.ts";
import { expect } from "./expect.ts";

const CONTRACT = join(import.meta.dirname, "../../contract");
const UPDATE = process.env.UPDATE_CONTRACT === "1";

/** Compare with the committed file (or rewrite it with UPDATE_CONTRACT=1). */
function contract(name: string, actual: unknown) {
  const path = join(CONTRACT, name);
  const text = JSON.stringify(actual, null, 2) + "\n";
  if (UPDATE) {
    writeFileSync(path, text);
    return;
  }
  const committed = JSON.parse(readFileSync(path, "utf8"));
  try {
    expect(JSON.parse(text)).toEqual(committed);
  } catch (e) {
    throw new Error(
      `contract/${name} no longer matches what the bridge produces. If that's intended, run \`pnpm contract:update\` and update the app side too.\n${(e as Error).message}`,
    );
  }
}

/** Ids and times vary per run: replace them with stable placeholders, in order of appearance. */
function normalize(value: unknown): unknown {
  const ids = new Map<string, string>();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string" && UUID.test(v)) {
      if (!ids.has(v)) ids.set(v, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`);
      return ids.get(v);
    }
    if (typeof v === "number" && key && ["at", "createdAt", "updatedAt", "version"].includes(key)) return 1_700_000_000_000;
    if (typeof v === "string" && key === "cwd") return "/Users/you/project";
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(value);
}

const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);

describe("contract", () => {
  const home = mkdtempSync(join(tmpdir(), "overwatch-contract-"));
  process.env.OVERWATCH_HOME = home;
  const TOKEN = "contract-token-0123456789abcdefghij";
  const config: Config = {
    hostName: "my-mac",
    listen: { hostname: "127.0.0.1", port: 0 },
    secure: { hostname: "127.0.0.1", port: 1, pairPort: 2 },
    token: TOKEN,
    agents: [{ id: "mock", name: "Mock Agent", command: process.execPath, args: [join(import.meta.dirname, "../src/mock-agent.ts")] }],
    directories: [{ id: "project", name: "project", path: home }],
  };
  const sessions = new SessionManager(config, new ChangeFeed(), () => {}, null);
  const handle = createHandler({ config, feed: new ChangeFeed(), sessions });
  const get = async (path: string) =>
    (await handle(new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }))).json() as Promise<any>;

  after(() => {
    sessions.shutdown();
    rmSync(home, { recursive: true, force: true });
  });

  test("overview and thread: an approval, a question and a finished turn", async () => {
    const approval = await sessions.startThread("mock", "project", "deploy", {}, { title: "Deploy" });
    const question = await sessions.startThread("mock", "project", "ask", {}, { title: "Pick a cache" });
    const reply = await sessions.startThread("mock", "project", "no-permission", {}, { title: "Say hi" });
    for (let i = 0; i < 200; i++) {
      const ov = await get("/api/overview");
      const status = (id: string) => ov.threads.find((t: any) => t.id === id)?.status;
      if (status(approval.id) === "needs_input" && status(question.id) === "needs_input" && status(reply.id) === "awaiting_reply") break;
      await sleep(25);
    }
    const ov = await get("/api/overview");
    ov.threads.sort(byTitle);
    ov.pending.sort(byTitle);
    expect(ov.pending.map((p: any) => p.kind)).toEqual(["approval", "question"]);
    contract("overview.json", normalize(ov));
    contract("thread-question.json", normalize(await get(`/api/threads/${question.id}`)));
  });

  test("threads from elsewhere: the list, and one opened", async () => {
    const listed = [{ sessionId: "s1", cwd: "/", title: "Triage the backlog", updatedAt: "2026-12-01T10:00:00Z" }];
    const cloud = {
      ...config,
      agents: [{ ...config.agents[0]!, env: { MOCK_LOAD_SESSION: "1", MOCK_SESSIONS: JSON.stringify(listed) } }],
    };
    const outside = new SessionManager(cloud, new ChangeFeed(), () => {}, null);
    contract(
      "outside-threads.json",
      normalize({ list: { sessions: await outside.outsideSessions("mock") }, opened: await outside.openOutside("mock", "s1") }),
    );
    outside.shutdown();
  });

  test("push payloads", () => {
    const base = { threadId: "t1", threadTitle: "Fix the flaky test", agentName: "Claude Code" };
    const input = { threadId: "t1", threadTitle: base.threadTitle, agentName: base.agentName, agentKind: "claude" as const, createdAt: 0 };
    const events: Record<string, NeedsInputEvent> = {
      approval: {
        ...base,
        kind: "approval",
        message: "Run `pnpm test`",
        input: {
          ...input,
          id: "i1",
          kind: "approval",
          title: "Run `pnpm test`",
          detail: "pnpm test",
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        },
      },
      question: {
        ...base,
        kind: "question",
        message: "Which cache?",
        input: {
          ...input,
          id: "i2",
          kind: "question",
          title: "Which cache?",
          options: [],
          questions: [
            {
              id: "question_0",
              text: "Which cache?",
              options: [
                { value: "Redis", label: "Redis" },
                { value: "SQLite", label: "SQLite" },
              ],
              multiSelect: false,
              kind: "string",
            },
          ],
        },
      },
      reply: { ...base, kind: "reply", message: "Done. Tests pass.", summary: "Edited 1 file (+2 −1)" },
      error: { ...base, kind: "error", message: "agent exited" },
    };
    contract(
      "push.json",
      Object.fromEntries(Object.entries(events).map(([k, e]) => [k, payloadFor(e, "6f1c1a52-2f7e-4d4b-9a51-3f0e6c1b2a90")])),
    );
  });

  test("pairing MACs", () => {
    // A test-only code: these are fixed vectors, never a real pairing.
    const v = {
      code: "123412341234",
      fingerprint: "ab".repeat(32),
      publicKey: Buffer.alloc(65, 4).toString("base64"),
      nonce: Buffer.alloc(32, 7).toString("base64"),
      deviceName: "Jacob’s Watch",
      replaces: "00000000-0000-4000-8000-000000000001",
      clientCert: Buffer.from("client certificate DER").toString("base64"),
      caCert: Buffer.from("CA certificate DER").toString("base64"),
      token: "device-token",
      deviceId: "00000000-0000-4000-8000-000000000002",
    };
    const watchMessage = watchMacMessage(v.fingerprint, v.publicKey, v.nonce, v.deviceName, v.replaces);
    const bridgeMessage = bridgeMacMessage({
      fpS: v.fingerprint,
      nonce: v.nonce,
      clientCert: Buffer.from(v.clientCert, "base64"),
      caCert: Buffer.from(v.caCert, "base64"),
      token: v.token,
      deviceId: v.deviceId,
    });
    contract("pairing.json", {
      ...v,
      watchMessage,
      watchMac: pairingHmac(v.code, watchMessage).toString("base64"),
      bridgeMessage,
      bridgeMac: pairingHmac(v.code, bridgeMessage).toString("base64"),
    });
  });

  test("question answers: what the watch sends is what the bridge accepts", () => {
    const pickOne: Question = {
      id: "question_0",
      header: "Cache",
      text: "Which cache?",
      options: [
        { value: "Redis", label: "Redis" },
        { value: "SQLite", label: "SQLite" },
      ],
      multiSelect: false,
      textField: "question_0_custom",
      kind: "string",
    };
    const pickAny: Question = {
      id: "question_1",
      text: "Which checks?",
      options: [
        { value: "lint", label: "Lint" },
        { value: "test", label: "Test" },
        { value: "build", label: "Build" },
      ],
      multiSelect: true,
      kind: "array",
    };
    const yesNo: Question = {
      id: "confirm",
      text: "Push it?",
      options: [
        { value: "true", label: "Yes" },
        { value: "false", label: "No" },
      ],
      multiSelect: false,
      kind: "boolean",
    };
    const cases = [
      // picks/typed: the watch's state; answers: what it sends (AgentQuestion.answers); content: what the agent gets.
      { name: "one pick", questions: [pickOne], picks: { question_0: ["SQLite"] }, typed: {}, answers: { question_0: "SQLite" } },
      {
        name: "pick and a note",
        questions: [pickOne],
        picks: { question_0: ["Redis"] },
        typed: { question_0_custom: "  on the same box " },
        answers: { question_0: "Redis", question_0_custom: "on the same box" },
      },
      {
        name: "typed only",
        questions: [pickOne],
        picks: {},
        typed: { question_0_custom: "Memcached" },
        answers: { question_0_custom: "Memcached" },
      },
      {
        name: "pick any, in option order",
        questions: [pickOne, pickAny],
        picks: { question_0: ["Redis"], question_1: ["build", "lint"] },
        typed: {},
        answers: { question_0: "Redis", question_1: ["lint", "build"] },
      },
      { name: "yes/no", questions: [yesNo], picks: { confirm: ["false"] }, typed: {}, answers: { confirm: "false" } },
    ].map((c) => ({ ...c, content: (answerFor(c.questions, c.answers) as { content: unknown }).content }));
    contract("answers.json", cases);
  });
});
