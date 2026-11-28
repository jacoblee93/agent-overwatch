import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../src/config.ts";
import { ChangeFeed } from "../src/events.ts";
import { ApnsClient, makePushNotifier, payloadFor, PushRegistry } from "../src/push.ts";
import { createHandler } from "../src/server.ts";
import { type NeedsInputEvent, SessionManager } from "../src/sessions.ts";
import { expect } from "./expect.ts";

const home = mkdtempSync(join(tmpdir(), "ow-push-"));
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const GOOD = "a".repeat(64);
const DEAD = "b".repeat(64);
const HOST = "6f1c1a52-2f7e-4d4b-9a51-3f0e6c1b2a90";

// A fake APNs: records requests; answers 410 Unregistered for DEAD.
const received: Array<{ headers: http2.IncomingHttpHeaders; body: any }> = [];
const apns = http2.createServer();
apns.on("stream", (stream, headers) => {
  let body = "";
  stream.setEncoding("utf8");
  stream.on("data", (d) => (body += d));
  stream.on("end", () => {
    received.push({ headers, body: JSON.parse(body) });
    const dead = String(headers[":path"]).endsWith(DEAD);
    stream.respond({ ":status": dead ? 410 : 200 });
    stream.end(dead ? JSON.stringify({ reason: "Unregistered" }) : "");
  });
});
await new Promise<void>((r) => apns.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(apns.address() as AddressInfo).port}`;

const cfg = { keyPath: "unused", keyId: "ABC123DEFG", teamId: "TEAM123456" };
const client = new ApnsClient(cfg, { keyPem, origins: { development: origin, production: origin } });

after(() => {
  client.close();
  apns.close();
  rmSync(home, { recursive: true, force: true });
});

const approvalEvent: NeedsInputEvent = {
  kind: "approval",
  threadId: "t1",
  threadTitle: "Fix the flaky test",
  agentName: "Claude Code",
  message: "Run `pnpm test`",
  input: {
    id: "p1",
    kind: "approval",
    threadId: "t1",
    threadTitle: "Fix the flaky test",
    agentName: "Claude Code",
    agentKind: "claude",
    title: "Run `pnpm test`",
    detail: "pnpm test",
    options: [
      { optionId: "yes", name: "Allow", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ],
    createdAt: 0,
  },
};

describe("push", () => {
  test("payloads match the watch's notification categories and keys", () => {
    const { payload, collapseId } = payloadFor(approvalEvent, HOST) as { payload: any; collapseId: string };
    expect(collapseId).toBe("input-p1");
    expect(payload.aps.category).toBe("APPROVAL");
    expect(payload.aps.alert.title).toBe("Fix the flaky test");
    expect([payload.hostID, payload.inputID, payload.allowOptionID, payload.rejectOptionID]).toEqual([HOST, "p1", "yes", "no"]);
    const reply = payloadFor(
      { kind: "reply", threadId: "t1", threadTitle: "T", agentName: "A", message: "Done.", summary: "Edited 1 file (+2 −1)" },
      HOST,
    ) as { payload: any };
    expect(reply.payload.aps.category).toBe("REPLY");
    expect(reply.payload.aps.alert.body).toBe("Done.\nEdited 1 file (+2 −1)");
    // One notification stack per thread.
    expect(reply.payload.aps["thread-id"]).toBe("t1");
    expect(payload.aps["thread-id"]).toBe(approvalEvent.threadId);

    const question = payloadFor(
      {
        ...approvalEvent,
        kind: "question",
        input: {
          ...approvalEvent.input!,
          kind: "question",
          options: [],
          questions: [
            {
              id: "q",
              text: "Which cache?",
              options: [
                { value: "r", label: "Redis" },
                { value: "s", label: "SQLite" },
              ],
              multiSelect: false,
              kind: "string",
            },
          ],
        },
      },
      HOST,
    ) as { payload: any };
    expect(question.payload.aps.category).toBe("QUESTION");
    expect(question.payload.aps.alert.subtitle).toBe("Has a question");
    expect(question.payload.aps.alert.body).toBe("Which cache?\nRedis / SQLite");
    expect(question.payload.inputID).toBe("p1");
  });

  test("sends a signed request to APNs and drops tokens APNs rejects", async () => {
    const registry = new PushRegistry(home);
    registry.register({ token: GOOD, environment: "development", hostId: HOST, deviceId: "dev1" });
    registry.register({ token: DEAD, environment: "development", hostId: HOST, deviceId: "dev1-old" });
    registry.register({ token: "c".repeat(64), environment: "development", hostId: HOST, deviceId: "revoked" });
    const paired = new Set(["dev1", "dev1-old"]);
    const push = makePushNotifier(
      { push: cfg } as unknown as Config,
      registry,
      (id) => paired.has(id),
      () => {},
      client,
    );
    expect(push.enabled).toBe(true);
    push.notify(approvalEvent);
    await sleep(300);

    expect(received.length).toBe(2); // the revoked device's token was dropped without sending
    const r = received.find((x) => String(x.headers[":path"]).endsWith(GOOD))!;
    expect(r.headers["apns-topic"]).toBe("dev.agentoverwatch.watchkitapp");
    expect(r.headers["apns-push-type"]).toBe("alert");
    expect(r.headers["apns-collapse-id"]).toBe("input-p1");
    expect(r.body.inputID).toBe("p1");

    // The provider token is an ES256 JWT signed with our key.
    const jwt = String(r.headers.authorization).replace(/^bearer /, "");
    const [h, c, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString()).iss).toBe("TEAM123456");
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"))).toBe(
      true,
    );

    expect(registry.list().map((x) => x.token)).toEqual([GOOD]); // 410 and revoked removed
  });

  test("register route validates input and reports whether push is on", async () => {
    const registry = new PushRegistry(mkdtempSync(join(home, "r-")));
    const TOKEN = "admin-token-0123456789abcdefghijkl";
    const config = { hostName: "h", token: TOKEN, agents: [], directories: [] } as unknown as Config;
    const handle = createHandler({
      config,
      feed: new ChangeFeed(),
      sessions: new SessionManager(config, new ChangeFeed(), () => {}, null),
      push: { registry, enabled: false },
    });
    const post = (body: unknown, token = TOKEN) =>
      handle(
        new Request("http://x/api/push/register", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    expect((await post({ token: GOOD, environment: "development", hostId: HOST }, "wrong")).status).toBe(401);
    expect((await post({ token: "zz", environment: "development", hostId: HOST })).status).toBe(400);
    expect((await post({ token: GOOD, environment: "staging", hostId: HOST })).status).toBe(400);
    expect((await post({ token: GOOD, environment: "development", hostId: "not-a-uuid" })).status).toBe(400);
    const ok = await post({ token: GOOD.toUpperCase(), environment: "production", hostId: HOST });
    expect(ok.status).toBe(200);
    expect((await ok.json()).pushEnabled).toBe(false);
    expect(registry.list()).toEqual([{ ...registry.list()[0]!, token: GOOD, environment: "production", hostId: HOST }]);
  });
});

describe("push through the relay", () => {
  test("signed requests the relay accepts; dead handles are dropped; the overview gives the watch its relay ID", async () => {
    const { verifyBridge, bridgeIdFor } = await import("../../relay/src/lib.ts");
    const { loadRelayIdentity, RelayClient } = await import("../src/relay.ts");
    const identity = loadRelayIdentity(home);
    expect(loadRelayIdentity(home).bridgeId).toBe(identity.bridgeId); // stable across restarts
    expect(identity.bridgeId).toBe(await bridgeIdFor(identity.publicKey));

    // A stand-in relay that checks signatures with the relay's own code.
    const seen: Array<{ path: string; bridgeId: string; body: any }> = [];
    const fakeRelay = (async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      const path = new URL(url).pathname;
      const raw = new Uint8Array(await req.arrayBuffer());
      const bridgeId = await verifyBridge(new Request(url, init), path, raw);
      const body = raw.length ? JSON.parse(new TextDecoder().decode(raw)) : {};
      seen.push({ path, bridgeId, body });
      return body.handle === "D".repeat(22)
        ? Response.json({ status: 404, reason: "UnknownHandle" }, { status: 404 })
        : Response.json({ status: 200 });
    }) as unknown as typeof fetch;
    const relay = new RelayClient("https://relay.test", identity, fakeRelay);

    const registry = new PushRegistry(mkdtempSync(join(tmpdir(), "ow-relay-")));
    registry.register({ token: GOOD, environment: "production", hostId: HOST, relayHandle: "A".repeat(22) });
    registry.register({ token: DEAD, environment: "production", hostId: HOST, relayHandle: "D".repeat(22) });
    registry.register({ token: "c".repeat(64), environment: "production", hostId: HOST }); // no handle: skipped
    const push = makePushNotifier(
      {} as unknown as Config,
      registry,
      () => true,
      () => {},
      undefined,
      relay,
    );
    expect([push.enabled, push.via]).toEqual([true, "relay"]);
    push.notify({ kind: "reply", threadId: "t1", threadTitle: "T", agentName: "A", message: "Done." } as NeedsInputEvent);
    for (let i = 0; i < 50 && registry.list().length === 3; i++) await sleep(20);
    // The pushes go out in parallel, so they can arrive in either order.
    expect(seen.map((s) => [s.path, s.bridgeId, s.body.handle]).sort((x, y) => x[2]!.localeCompare(y[2]!))).toEqual([
      ["/v1/push", identity.bridgeId, "A".repeat(22)],
      ["/v1/push", identity.bridgeId, "D".repeat(22)],
    ]);
    expect(seen[0]!.body.payload.aps.alert.subtitle).toBe("Your turn");
    expect(
      registry
        .list()
        .map((r) => r.token)
        .sort(),
    ).toEqual([GOOD, "c".repeat(64)]);

    // Registering through the relay: the bridge claims the handle, and only keeps it if the relay accepts.
    const TOKEN = "admin-token-0123456789abcdefghijkl";
    const config = { hostName: "t", token: TOKEN, agents: [], directories: [] } as unknown as Config;
    const claims: string[] = [];
    const reg2 = new PushRegistry(mkdtempSync(join(tmpdir(), "ow-claim-")));
    const api = createHandler({
      config,
      feed: new ChangeFeed(),
      sessions: new SessionManager(config, new ChangeFeed(), () => {}, null),
      push: { registry: reg2, enabled: true },
      relay: { url: "https://relay.test", bridgeId: identity.bridgeId },
      claimRelayHandle: async (h) => (claims.push(h), h === "F".repeat(22) ? { status: 409, reason: "TooManyHosts" } : { status: 200 }),
    });
    const register = async (relayHandle: string) =>
      (
        await api(
          new Request("http://x/api/push/register", {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ token: GOOD, environment: "production", hostId: HOST, relayHandle }),
          }),
        )
      ).json();
    expect((await register("A".repeat(22))).pushEnabled).toBe(true);
    expect(reg2.list()[0]!.relayHandle).toBe("A".repeat(22));
    expect((await register("F".repeat(22))).pushEnabled).toBe(false);
    expect(reg2.list()[0]!.relayHandle).toBeUndefined();
    expect(claims).toEqual(["A".repeat(22), "F".repeat(22)]);
    expect(
      (await (await api(new Request("http://x/api/overview", { headers: { authorization: `Bearer ${TOKEN}` } }))).json()).relay.bridgeId,
    ).toBe(identity.bridgeId);

    // Own key wins over the relay.
    expect(
      makePushNotifier(
        {} as unknown as Config,
        registry,
        () => true,
        () => {},
        new ApnsClient({ keyPath: "", keyId: "ABCDEFGHIJ", teamId: "ABCDEFGHIJ" }, { keyPem }),
        relay,
      ).via,
    ).toBe("key");
  });
});
