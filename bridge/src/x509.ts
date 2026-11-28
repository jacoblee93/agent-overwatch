/**
 * Just enough X.509 to run a private, per-bridge certificate authority with
 * ECDSA P-256 — no OpenSSL or third-party dependencies. Certificates are built
 * as DER by hand and signed with node:crypto.
 */
import { createHash, createPublicKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { isIP } from "node:net";

// ---- DER primitives --------------------------------------------------------

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const octet = (b: Buffer) => tlv(0x04, b);
const bitString = (b: Buffer, unusedBits = 0) => tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), b]));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));
const explicit = (n: number, body: Buffer) => tlv(0xa0 + n, body);

function uint(b: Buffer): Buffer {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  let v = b.subarray(i);
  if (v[0]! & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}

function oid(dotted: string): Buffer {
  const parts = dotted.split(".").map(Number);
  const out: number[] = [40 * parts[0]! + parts[1]!];
  for (const p of parts.slice(2)) {
    const stack: number[] = [p & 0x7f];
    let v = p >>> 7;
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d: Date): Buffer {
  const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  const compact = iso.slice(0, 19).replace(/[-:T]/g, "") + "Z"; // YYYYMMDDHHMMSSZ
  // RFC 5280: UTCTime through 2049, GeneralizedTime after.
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(compact.slice(2))) : tlv(0x18, Buffer.from(compact));
}

// ---- X.509 pieces ------------------------------------------------------------

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const OID = {
  cn: "2.5.4.3",
  org: "2.5.4.10",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  subjectKeyId: "2.5.29.14",
  authorityKeyId: "2.5.29.35",
  serverAuth: "1.3.6.1.5.5.7.3.1",
  clientAuth: "1.3.6.1.5.5.7.3.2",
};

function name(cn: string): Buffer {
  return seq(set(seq(oid(OID.org), utf8("Agent Overwatch"))), set(seq(oid(OID.cn), utf8(cn))));
}

function ext(id: string, critical: boolean, value: Buffer): Buffer {
  return critical ? seq(oid(id), bool(true), octet(value)) : seq(oid(id), octet(value));
}

/** The subjectPublicKey BIT STRING contents, hashed for key identifiers (RFC 5280 method 1). */
function keyId(spki: Buffer): Buffer {
  const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
  const raw = pub.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(raw.x!, "base64url"), Buffer.from(raw.y!, "base64url")]);
  return createHash("sha1").update(point).digest();
}

export type CertRole = "ca" | "server" | "client";

export interface IssueOptions {
  role: CertRole;
  commonName: string;
  subjectPublicKey: KeyObject;
  issuerName: string;
  /** The issuer's SPKI, for the authority key identifier. Same as subject for a self-signed CA. */
  issuerPublicKey: KeyObject;
  issuerPrivateKey: KeyObject;
  validDays: number;
  /** DNS names / IP addresses for server certificates. */
  altNames?: string[];
}

export function issueCertificate(o: IssueOptions): Buffer {
  const spki = o.subjectPublicKey.export({ format: "der", type: "spki" }) as Buffer;
  const issuerSpki = o.issuerPublicKey.export({ format: "der", type: "spki" }) as Buffer;
  const serial = randomBytes(16);
  serial[0]! &= 0x7f; // positive
  const notBefore = new Date(Date.now() - 5 * 60 * 1000); // tolerate small clock skew
  const notAfter = new Date(Date.now() + o.validDays * 24 * 60 * 60 * 1000);

  const exts: Buffer[] = [];
  if (o.role === "ca") {
    exts.push(ext(OID.basicConstraints, true, seq(bool(true), uint(Buffer.from([0])))));
    // keyCertSign (bit 5) + cRLSign (bit 6) → 0b0000_0110, 1 unused bit
    exts.push(ext(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1)));
  } else {
    exts.push(ext(OID.basicConstraints, true, seq()));
    // digitalSignature (bit 0) → 0b1000_0000, 7 unused bits
    exts.push(ext(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7)));
    exts.push(ext(OID.extKeyUsage, false, seq(oid(o.role === "server" ? OID.serverAuth : OID.clientAuth))));
  }
  if (o.role === "server") {
    const valid: Buffer[] = [];
    for (const n of o.altNames ?? []) {
      if (isIP(n) === 4) valid.push(tlv(0x87, Buffer.from(n.split(".").map(Number))));
      else if (isIP(n) === 0) valid.push(tlv(0x82, Buffer.from(n, "ascii")));
      // IPv6 literals are skipped; they aren't needed here.
    }
    if (valid.length) exts.push(ext(OID.subjectAltName, false, seq(...valid)));
  }
  exts.push(ext(OID.subjectKeyId, false, octet(keyId(spki))));
  exts.push(ext(OID.authorityKeyId, false, seq(tlv(0x80, keyId(issuerSpki)))));

  const tbs = seq(
    explicit(0, uint(Buffer.from([2]))), // v3
    uint(serial),
    ECDSA_SHA256,
    name(o.issuerName),
    seq(time(notBefore), time(notAfter)),
    name(o.commonName),
    spki,
    explicit(3, seq(...exts)),
  );
  const signature = sign("sha256", tbs, { key: o.issuerPrivateKey, dsaEncoding: "der" });
  return seq(tbs, ECDSA_SHA256, bitString(signature));
}

export function toPem(der: Buffer, label = "CERTIFICATE"): string {
  const b64 = der
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")
    .trimEnd();
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

export function fingerprint(der: Buffer): string {
  return createHash("sha256").update(der).digest("hex");
}

/** DER prefix of a P-256 SubjectPublicKeyInfo; append the 65-byte uncompressed point. */
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

/**
 * Parse a P-256 public key sent by the watch: the X9.63 uncompressed point
 * (0x04 || X || Y) that Apple's SecKeyCopyExternalRepresentation produces.
 */
export function p256PublicKeyFromX963(raw: Buffer): KeyObject {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error("public key must be a 65-byte uncompressed P-256 point");
  const key = createPublicKey({ key: Buffer.concat([P256_SPKI_PREFIX, raw]), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new Error("public key must be on P-256");
  return key;
}
