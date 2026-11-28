import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bridgeIdFor, sanitizePayload, verifyBridge } from "../src/lib.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const b64url = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");

function signed(method: string, path: string, body: string, time = Date.now(), key = privateKey) {
  const digest = createHash("sha256").update(body).digest("hex");
  const sig = sign(null, Buffer.from(`${method}\n${path}\n${time}\n${digest}`), key);
  return new Request(`https://relay.test${path}`, {
    method,
    body,
    headers: { "x-ow-key": b64url(rawKey), "x-ow-time": String(time), "x-ow-sig": b64url(sig) },
  });
}

test("a bridge's signature checks out, and its ID comes from its key", async () => {
  const body = '{"handle":"x"}';
  const id = await verifyBridge(signed("POST", "/v1/push", body), "/v1/push", new TextEncoder().encode(body));
  assert.equal(id, await bridgeIdFor(rawKey));
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
});

test("rejects tampered, replayed, misrouted and foreign-key requests", async () => {
  const body = '{"handle":"x"}';
  const bytes = new TextEncoder().encode(body);
  const reject = (p: Promise<unknown>) => assert.rejects(p, (e: any) => e.status === 401);
  await reject(verifyBridge(signed("POST", "/v1/push", body), "/v1/push", new TextEncoder().encode('{"handle":"y"}')));
  await reject(verifyBridge(signed("POST", "/v1/push", body, Date.now() - 120_000), "/v1/push", bytes));
  await reject(verifyBridge(signed("POST", "/v1/push", body), "/v1/push/handles/abc", bytes));
  const other = generateKeyPairSync("ed25519").privateKey;
  await reject(verifyBridge(signed("POST", "/v1/push", body, Date.now(), other), "/v1/push", bytes));
  await reject(verifyBridge(new Request("https://relay.test/v1/push", { method: "POST", body }), "/v1/push", bytes));
});

test("payloads are rebuilt from an allowlist", () => {
  const out = sanitizePayload({
    aps: {
      alert: { title: "t".repeat(500), subtitle: "Needs approval", body: "b" },
      category: "APPROVAL",
      "thread-id": "x".repeat(100),
      "interruption-level": "critical",
      badge: 99,
      "mutable-content": 1,
    },
    hostID: "h",
    threadID: "t",
    inputID: "p",
    evil: "x",
  }) as any;
  assert.equal(out.aps.alert.title.length, 120);
  assert.equal(out.aps.category, "APPROVAL");
  assert.equal(out.aps["thread-id"].length, 64);
  assert.equal(out.aps["interruption-level"], undefined); // only time-sensitive passes
  assert.equal(out.aps.badge, undefined);
  assert.equal(out.aps["mutable-content"], undefined);
  assert.equal(out.evil, undefined);
  assert.deepEqual([out.hostID, out.threadID, out.inputID], ["h", "t", "p"]);
  assert.equal((sanitizePayload("nonsense") as any).aps.alert.title, "Agent Overwatch");
});

test("everything the bridge sends survives the allowlist unchanged (contract/push.json)", () => {
  const push = JSON.parse(readFileSync(new URL("../../contract/push.json", import.meta.url), "utf8")) as Record<
    string,
    { payload: unknown }
  >;
  for (const [kind, { payload }] of Object.entries(push)) {
    assert.deepEqual(sanitizePayload(payload), payload, `${kind} payload`);
  }
});
