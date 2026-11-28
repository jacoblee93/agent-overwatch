/**
 * Apple App Attest, checked without Workers APIs (so it can be tested in Node): proof that a
 * request comes from a genuine, unmodified copy of the app on a real Apple device.
 *
 *   1. The app makes a key in the Secure Enclave and has Apple attest it, over a challenge
 *      from the relay. verifyAttestation checks Apple's certificate chain and returns the key.
 *   2. Each later request carries an assertion: the key's signature over the request body,
 *      with a counter that only goes up. verifyAssertion checks it.
 *
 * https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server
 */
import { HttpError } from "./lib.ts";

/** Apple App Attestation Root CA (https://www.apple.com/certificateauthority/private/), valid until 2045. */
export const APPLE_APP_ATTEST_ROOT = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`;

const bad = (what: string): never => {
  throw new HttpError(400, `bad attestation: ${what}`);
};

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) out.set(p, (i += p.length) - p.length);
  return out;
};
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const sha256 = async (...parts: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest("SHA-256", concat(...parts)));
const ascii = (s: string) => new TextEncoder().encode(s);

export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) bad("base64");
  const t = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  return Uint8Array.from(atob(t + "=".repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

export function pemToDer(pem: string): Uint8Array {
  return fromB64(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
}

// ---- CBOR (the subset App Attest uses) ----------------------------------------------

export type Cbor = number | string | Uint8Array | Cbor[] | Map<string | number, Cbor>;

export function decodeCbor(bytes: Uint8Array): Cbor {
  let pos = 0;
  const need = (n: number) => {
    if (n < 0 || pos + n > bytes.length) bad("truncated CBOR");
  };
  const item = (depth: number): Cbor => {
    if (depth > 8) bad("CBOR too deep");
    need(1);
    const first = bytes[pos++]!;
    const major = first >> 5;
    const info = first & 0x1f;
    let n: number;
    if (info < 24) n = info;
    else if (info === 24 || info === 25 || info === 26) {
      const size = 1 << (info - 24);
      need(size);
      n = 0;
      for (let i = 0; i < size; i++) n = n * 256 + bytes[pos++]!;
    } else return bad("unsupported CBOR");
    switch (major) {
      case 0:
        return n;
      case 2:
      case 3: {
        need(n);
        const v = bytes.slice(pos, (pos += n));
        return major === 2 ? v : new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(v);
      }
      case 4: {
        if (n > 16) bad("CBOR array too long");
        return Array.from({ length: n }, () => item(depth + 1));
      }
      case 5: {
        if (n > 16) bad("CBOR map too long");
        const m = new Map<string | number, Cbor>();
        for (let i = 0; i < n; i++) {
          const k = item(depth + 1);
          if (typeof k !== "string" && typeof k !== "number") bad("CBOR map key");
          m.set(k as string | number, item(depth + 1));
        }
        return m;
      }
      default:
        return bad("unsupported CBOR");
    }
  };
  const v = item(0);
  if (pos !== bytes.length) bad("trailing CBOR");
  return v;
}

const field = (m: Cbor, key: string): Cbor | undefined => (m instanceof Map ? m.get(key) : undefined);
const bytesField = (m: Cbor, key: string): Uint8Array => {
  const v = field(m, key);
  return v instanceof Uint8Array ? v : bad(key);
};

// ---- DER / X.509 (just what checking Apple's chain needs) ---------------------------

interface Tlv {
  tag: number;
  /** The whole element, header included. */
  raw: Uint8Array;
  value: Uint8Array;
}

function tlv(bytes: Uint8Array, at = 0): Tlv {
  if (at + 2 > bytes.length) bad("truncated DER");
  const tag = bytes[at]!;
  let len = bytes[at + 1]!;
  let p = at + 2;
  if (len & 0x80) {
    const size = len & 0x7f;
    if (size < 1 || size > 3 || p + size > bytes.length) bad("DER length");
    len = 0;
    for (let i = 0; i < size; i++) len = len * 256 + bytes[p++]!;
  }
  if (p + len > bytes.length) bad("truncated DER");
  return { tag, raw: bytes.subarray(at, p + len), value: bytes.subarray(p, p + len) };
}

function children(t: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let at = 0; at < t.value.length;) {
    const c = tlv(t.value, at);
    out.push(c);
    at += c.raw.length;
  }
  return out;
}

function expect(t: Tlv | undefined, tag: number, what: string): Tlv {
  return t && t.tag === tag ? t : bad(what);
}

const OID = {
  ecdsaSha256: "2a8648ce3d040302",
  ecdsaSha384: "2a8648ce3d040303",
  ecPublicKey: "2a8648ce3d0201",
  p256: "2a8648ce3d030107",
  p384: "2b81040022",
  basicConstraints: "551d13",
  appAttestNonce: "2a864886f763640802", // 1.2.840.113635.100.8.2
};
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export interface Certificate {
  tbs: Uint8Array;
  sigHash: "SHA-256" | "SHA-384";
  signature: Uint8Array;
  issuer: Uint8Array;
  subject: Uint8Array;
  notBefore: number;
  notAfter: number;
  spki: Uint8Array;
  curve: "P-256" | "P-384";
  /** The uncompressed public key point. */
  point: Uint8Array;
  isCA: boolean;
  extensions: Map<string, Uint8Array>;
}

function time(t: Tlv): number {
  const s = new TextDecoder().decode(t.value);
  const m =
    t.tag === 0x17
      ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s)
      : t.tag === 0x18
        ? /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s)
        : null;
  if (!m) return bad("certificate time");
  let year = Number(m[1]);
  if (t.tag === 0x17) year += year < 50 ? 2000 : 1900;
  return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

export function parseCertificate(der: Uint8Array): Certificate {
  const cert = tlv(der);
  if (cert.raw.length !== der.length) bad("trailing certificate data");
  const [tbs, sigAlg, sig] = children(expect(cert, 0x30, "certificate"));
  const fields = children(expect(tbs, 0x30, "tbsCertificate"));
  let i = fields[0]?.tag === 0xa0 ? 1 : 0; // version
  expect(fields[i++], 0x02, "serial");
  i++; // signature algorithm (again)
  const issuer = expect(fields[i++], 0x30, "issuer");
  const [notBefore, notAfter] = children(expect(fields[i++], 0x30, "validity"));
  const subject = expect(fields[i++], 0x30, "subject");
  const spki = expect(fields[i++], 0x30, "public key");
  const [keyAlg, keyBits] = children(spki);
  const [algOid, curveOid] = children(expect(keyAlg, 0x30, "key algorithm"));
  if (hex(expect(algOid, 0x06, "key algorithm").value) !== OID.ecPublicKey) bad("not an EC key");
  const curveHex = hex(expect(curveOid, 0x06, "curve").value);
  const curve = curveHex === OID.p256 ? "P-256" : curveHex === OID.p384 ? "P-384" : bad("curve");
  const bits = expect(keyBits, 0x03, "public key bits").value;
  if (bits[0] !== 0) bad("public key bits");

  const extensions = new Map<string, Uint8Array>();
  for (const f of fields.slice(i)) {
    if (f.tag !== 0xa3) continue;
    for (const ext of children(expect(children(f)[0], 0x30, "extensions"))) {
      const parts = children(expect(ext, 0x30, "extension"));
      const id = hex(expect(parts[0], 0x06, "extension id").value);
      if (extensions.has(id)) bad("duplicate extension");
      extensions.set(id, expect(parts[parts.length - 1], 0x04, "extension value").value);
    }
  }
  let isCA = false;
  const bc = extensions.get(OID.basicConstraints);
  if (bc) {
    const first = children(expect(tlv(bc), 0x30, "basic constraints"))[0];
    isCA = first?.tag === 0x01 && first.value[0] === 0xff;
  }

  const sigOid = hex(expect(children(expect(sigAlg, 0x30, "signature algorithm"))[0], 0x06, "signature algorithm").value);
  const sigHash = sigOid === OID.ecdsaSha256 ? "SHA-256" : sigOid === OID.ecdsaSha384 ? "SHA-384" : bad("signature algorithm");
  const sigBits = expect(sig, 0x03, "signature").value;
  if (sigBits[0] !== 0) bad("signature");

  return {
    tbs: tbs!.raw,
    sigHash,
    signature: sigBits.subarray(1),
    issuer: issuer.raw,
    subject: subject.raw,
    notBefore: time(notBefore ?? bad("validity")),
    notAfter: time(notAfter ?? bad("validity")),
    spki: spki.raw,
    curve,
    point: bits.subarray(1),
    isCA,
    extensions,
  };
}

/** An ECDSA signature from DER (SEQUENCE of two INTEGERs) to the r‖s form WebCrypto takes. */
export function derToRaw(der: Uint8Array, size: number): Uint8Array {
  const [r, s] = children(expect(tlv(der), 0x30, "ECDSA signature"));
  const fixed = (t: Tlv | undefined) => {
    let v = expect(t, 0x02, "ECDSA signature").value;
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    if (v.length > size) bad("ECDSA signature");
    return concat(new Uint8Array(size - v.length), v);
  };
  return concat(fixed(r), fixed(s));
}

async function verifySignedBy(child: Certificate, parent: Certificate, now: number) {
  if (!equal(child.issuer, parent.subject)) bad("issuer doesn't match");
  if (!parent.isCA) bad("issuer isn't a CA");
  if (now < child.notBefore || now > child.notAfter) bad("certificate expired or not yet valid");
  const key = await crypto.subtle.importKey("spki", parent.spki, { name: "ECDSA", namedCurve: parent.curve }, false, ["verify"]);
  const raw = derToRaw(child.signature, parent.curve === "P-256" ? 32 : 48);
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: child.sigHash }, key, raw, child.tbs))) bad("certificate signature");
}

// ---- authenticator data ------------------------------------------------------------

interface AuthData {
  rpIdHash: Uint8Array;
  counter: number;
  aaguid?: Uint8Array;
  credentialId?: Uint8Array;
}

function parseAuthData(a: Uint8Array, attested: boolean): AuthData {
  if (a.length < 37) bad("authenticator data");
  const counter = new DataView(a.buffer, a.byteOffset + 33, 4).getUint32(0);
  const out: AuthData = { rpIdHash: a.subarray(0, 32), counter };
  if (attested) {
    if (a.length < 55) bad("authenticator data");
    const len = (a[53]! << 8) | a[54]!;
    if (a.length < 55 + len) bad("authenticator data");
    out.aaguid = a.subarray(37, 53);
    out.credentialId = a.subarray(55, 55 + len);
  }
  return out;
}

const AAGUIDS = [ascii("appattestdevelop"), concat(ascii("appattest"), new Uint8Array(7))];

// ---- the two checks ------------------------------------------------------------------

export interface AttestOptions {
  /** `<team ID>.<bundle ID>` of the app. */
  appId: string;
  /** The root to chain to: Apple's, except in tests. */
  rootPem?: string;
  now?: number;
}

/**
 * Checks an attestation of `keyId` made over `challenge`, and returns the attested public key
 * (uncompressed P-256 point) to keep for checking that key's assertions.
 */
export async function verifyAttestation(
  keyId: string,
  challenge: Uint8Array,
  attestation: Uint8Array,
  opts: AttestOptions,
): Promise<Uint8Array> {
  const now = opts.now ?? Date.now();
  const obj = decodeCbor(attestation);
  if (field(obj, "fmt") !== "apple-appattest") bad("format");
  const x5c = field(field(obj, "attStmt") ?? 0, "x5c");
  if (!Array.isArray(x5c) || x5c.length !== 2 || !x5c.every((c) => c instanceof Uint8Array)) bad("certificate chain");
  const [leaf, intermediate] = (x5c as Uint8Array[]).map(parseCertificate) as [Certificate, Certificate];
  const root = parseCertificate(pemToDer(opts.rootPem ?? APPLE_APP_ATTEST_ROOT));
  await verifySignedBy(intermediate, root, now);
  await verifySignedBy(leaf, intermediate, now);
  if (leaf.isCA || leaf.curve !== "P-256") bad("leaf certificate");

  // The leaf vouches for this challenge and this authenticator data.
  const authData = bytesField(obj, "authData");
  const nonce = await sha256(authData, await sha256(challenge));
  const ext = leaf.extensions.get(OID.appAttestNonce) ?? bad("no nonce");
  const tagged = children(expect(tlv(ext), 0x30, "nonce")).find((t) => t.tag === 0xa1) ?? bad("nonce");
  if (!equal(expect(children(tagged)[0], 0x04, "nonce").value, nonce)) bad("nonce doesn't match");

  // It's the key the app named, for this app, fresh.
  const keyIdBytes = fromB64(keyId);
  if (!equal(await sha256(leaf.point), keyIdBytes)) bad("key ID doesn't match");
  const auth = parseAuthData(authData, true);
  if (!equal(auth.rpIdHash, await sha256(ascii(opts.appId)))) bad("wrong app");
  if (auth.counter !== 0) bad("counter");
  if (!AAGUIDS.some((g) => equal(g, auth.aaguid!))) bad("environment");
  if (!equal(auth.credentialId!, keyIdBytes)) bad("credential ID doesn't match");
  return leaf.point;
}

/**
 * Checks an assertion over `clientData` (the request body) with a key attested earlier.
 * Returns its counter, which must be higher than the last one seen for that key.
 */
export async function verifyAssertion(
  publicKey: Uint8Array,
  clientData: Uint8Array,
  assertion: Uint8Array,
  appId: string,
): Promise<number> {
  const obj = decodeCbor(assertion);
  const signature = bytesField(obj, "signature");
  const authData = bytesField(obj, "authenticatorData");
  const nonce = await sha256(authData, await sha256(clientData));
  const key = await crypto.subtle.importKey("raw", publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(signature, 32), nonce)))
    throw new HttpError(401, "bad assertion");
  const auth = parseAuthData(authData, false);
  if (!equal(auth.rpIdHash, await sha256(ascii(appId)))) throw new HttpError(401, "bad assertion");
  return auth.counter;
}
