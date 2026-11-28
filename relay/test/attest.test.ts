import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { APPLE_APP_ATTEST_ROOT, decodeCbor, parseCertificate, pemToDer, verifyAssertion, verifyAttestation } from "../src/attest.ts";

// A stand-in for Apple's chain (root → intermediate → per-key leaf), built the same way.

const sha256 = (...parts: Uint8Array[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}
const seq = (...p: Uint8Array[]) => der(0x30, ...p);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const octets = (b: Uint8Array) => der(0x04, b);
const name = (cn: string) => seq(der(0x31, seq(oid("550403"), der(0x0c, Buffer.from(cn)))));
const utc = (d: Date) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z"));

type Key = { publicKey: KeyObject; privateKey: KeyObject };
const p256 = (): Key => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const p384 = (): Key => generateKeyPairSync("ec", { namedCurve: "secp384r1" });

function certificate(o: {
  subject: string;
  issuer: string;
  key: Key;
  signer: Key;
  ca: boolean;
  nonce?: Uint8Array;
  notAfter?: Date;
}): Buffer {
  const hash = o.signer.privateKey.asymmetricKeyDetails?.namedCurve === "secp384r1" ? "sha384" : "sha256";
  const alg = seq(oid(hash === "sha384" ? "2a8648ce3d040303" : "2a8648ce3d040302"));
  const exts = [seq(oid("551d13"), der(0x01, Buffer.from([0xff])), octets(seq(...(o.ca ? [der(0x01, Buffer.from([0xff]))] : []))))];
  if (o.nonce) exts.push(seq(oid("2a864886f763640802"), octets(seq(der(0xa1, octets(o.nonce))))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    alg,
    name(o.issuer),
    seq(utc(new Date(Date.now() - 86_400_000)), utc(o.notAfter ?? new Date(Date.now() + 86_400_000))),
    name(o.subject),
    o.key.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...exts)),
  );
  const sig = sign(hash, tbs, { key: o.signer.privateKey, dsaEncoding: "der" });
  return seq(tbs, alg, der(0x03, Buffer.from([0]), sig));
}

function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) =>
    n < 24
      ? Buffer.from([(major << 5) | n])
      : n < 0x100
        ? Buffer.from([(major << 5) | 24, n])
        : Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  const entries = Object.entries(v as object);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

const APP_ID = "TEAM123456.com.example.agentoverwatch.watchkitapp";
const root = p384();
const intermediate = p384();
const rootCert = certificate({ subject: "Test Root", issuer: "Test Root", key: root, signer: root, ca: true });
const rootPem = `-----BEGIN CERTIFICATE-----\n${rootCert.toString("base64")}\n-----END CERTIFICATE-----`;
const intermediateCert = certificate({ subject: "Test Intermediate", issuer: "Test Root", key: intermediate, signer: root, ca: true });

const point = (k: Key) => k.publicKey.export({ type: "spki", format: "der" }).subarray(-65);

function attest(o: {
  appId?: string;
  challenge: Uint8Array;
  nonceChallenge?: Uint8Array;
  counter?: number;
  aaguid?: string;
  signer?: Key;
  ca?: boolean;
}) {
  const key = p256();
  const keyId = sha256(point(key));
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(o.counter ?? 0);
  const authData = Buffer.concat([
    sha256(Buffer.from(o.appId ?? APP_ID)),
    Buffer.from([0x40]),
    counter,
    Buffer.from((o.aaguid ?? "appattestdevelop").padEnd(16, "\0")),
    Buffer.from([0, keyId.length]),
    keyId,
  ]);
  const leaf = certificate({
    subject: keyId.toString("hex"),
    issuer: "Test Intermediate",
    key,
    signer: o.signer ?? intermediate,
    ca: o.ca ?? false,
    nonce: sha256(authData, sha256(o.nonceChallenge ?? o.challenge)),
  });
  const attestation = cbor({ fmt: "apple-appattest", attStmt: { x5c: [leaf, intermediateCert], receipt: Buffer.from("r") }, authData });
  return { key, keyId: keyId.toString("base64"), attestation };
}

function assertion(key: Key, body: Uint8Array, counter: number, appId = APP_ID) {
  const c = Buffer.alloc(4);
  c.writeUInt32BE(counter);
  const authenticatorData = Buffer.concat([sha256(Buffer.from(appId)), Buffer.from([0x40]), c]);
  const signature = sign("sha256", sha256(authenticatorData, sha256(body)), { key: key.privateKey, dsaEncoding: "der" });
  return cbor({ signature, authenticatorData });
}

const challenge = Buffer.from("a-challenge-from-the-relay");
const opts = { appId: APP_ID, rootPem };
const rejects = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: any) => e.status === 400 && re.test(e.message));

test("Apple's root certificate parses and is a CA", () => {
  const root = parseCertificate(pemToDer(APPLE_APP_ATTEST_ROOT));
  assert.equal(root.curve, "P-384");
  assert.equal(root.isCA, true);
});

test("a genuine attestation gives back the attested key", async () => {
  const a = attest({ challenge });
  assert.deepEqual(Buffer.from(await verifyAttestation(a.keyId, challenge, a.attestation, opts)), point(a.key));
  const prod = attest({ challenge, aaguid: "appattest" });
  await verifyAttestation(prod.keyId, challenge, prod.attestation, opts);
});

test("rejects attestations that don't hold up", async () => {
  const a = attest({ challenge });
  await rejects(verifyAttestation(a.keyId, Buffer.from("another challenge"), a.attestation, opts), /nonce/);
  await rejects(verifyAttestation(attest({ challenge }).keyId, challenge, a.attestation, opts), /key ID/);
  await rejects(verifyAttestation(a.keyId, challenge, a.attestation, { ...opts, rootPem: APPLE_APP_ATTEST_ROOT }), /issuer|signature/);
  await rejects(verifyAttestation(a.keyId, challenge, a.attestation, { ...opts, now: Date.now() + 3 * 86_400_000 }), /expired/);
  const wrongApp = attest({ challenge, appId: "OTHER.app" });
  await rejects(verifyAttestation(wrongApp.keyId, challenge, wrongApp.attestation, opts), /wrong app/);
  const used = attest({ challenge, counter: 1 });
  await rejects(verifyAttestation(used.keyId, challenge, used.attestation, opts), /counter/);
  const env = attest({ challenge, aaguid: "somethingelse" });
  await rejects(verifyAttestation(env.keyId, challenge, env.attestation, opts), /environment/);
  // A leaf signed by anything but the intermediate, or itself a CA.
  const forged = attest({ challenge, signer: p384() });
  await rejects(verifyAttestation(forged.keyId, challenge, forged.attestation, opts), /certificate signature/);
  const ca = attest({ challenge, ca: true });
  await rejects(verifyAttestation(ca.keyId, challenge, ca.attestation, opts), /leaf/);
});

test("rejects malformed input without throwing anything but a 400", async () => {
  const a = attest({ challenge });
  for (let cut = 1; cut < a.attestation.length; cut += 97)
    await assert.rejects(verifyAttestation(a.keyId, challenge, a.attestation.subarray(0, cut), opts), (e: any) => e.status === 400);
  assert.throws(
    () => decodeCbor(Buffer.from([0x9b, 0, 0, 0, 0, 0, 0, 0, 1])),
    (e: any) => e.status === 400,
  );
  assert.throws(
    () => decodeCbor(Buffer.concat([cbor({ a: 1 }), Buffer.from([0])])),
    (e: any) => e.status === 400,
  );
});

test("assertions: signed by the attested key, over the exact body, for this app", async () => {
  const a = attest({ challenge });
  const pub = await verifyAttestation(a.keyId, challenge, a.attestation, opts);
  const body = Buffer.from('{"bridgeId":"x","token":"ab"}');
  assert.equal(await verifyAssertion(pub, body, assertion(a.key, body, 7), APP_ID), 7);
  const fails = (p: Promise<unknown>) => assert.rejects(p, (e: any) => e.status === 401);
  await fails(verifyAssertion(pub, Buffer.from('{"bridgeId":"y","token":"ab"}'), assertion(a.key, body, 8), APP_ID));
  await fails(verifyAssertion(pub, body, assertion(p256(), body, 8), APP_ID));
  await fails(verifyAssertion(pub, body, assertion(a.key, body, 8, "OTHER.app"), APP_ID));
});
