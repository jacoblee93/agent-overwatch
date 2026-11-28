import { execFileSync } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { issueCertificate, oid, toPem } from "../src/x509.ts";
import { expect } from "./expect.ts";

const p256 = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const ca = p256();
const caDer = issueCertificate({
  role: "ca",
  commonName: "Test CA",
  subjectPublicKey: ca.publicKey,
  issuerName: "Test CA",
  issuerPublicKey: ca.publicKey,
  issuerPrivateKey: ca.privateKey,
  validDays: 3650,
});
const leaf = (role: "server" | "client", extra: Partial<Parameters<typeof issueCertificate>[0]> = {}) =>
  issueCertificate({
    role,
    commonName: role,
    subjectPublicKey: p256().publicKey,
    issuerName: "Test CA",
    issuerPublicKey: ca.publicKey,
    issuerPrivateKey: ca.privateKey,
    validDays: 730,
    ...(role === "server" ? { altNames: ["localhost", "127.0.0.1"] } : {}),
    ...extra,
  });

describe("x509", () => {
  test("OIDs: base-128 throughout, including the shared first two arcs", () => {
    expect(oid("1.2.840.10045.4.3.2").toString("hex")).toBe("06082a8648ce3d040302"); // ecdsa-with-SHA256
    expect(oid("2.999.3").toString("hex")).toBe("0603883703"); // X.690's example: 40×2+999 needs two bytes
    for (const bad of ["1", "1.40", "3.1", "1.2.-3", "1.2.x"]) assert.throws(() => oid(bad), /invalid OID/);
  });

  test("the CA can only sign leaf certificates; leaves chain to it with the right uses", () => {
    const caCert = new X509Certificate(caDer);
    expect(caCert.ca).toBe(true);
    const server = new X509Certificate(leaf("server"));
    expect(server.ca).toBe(false);
    expect(server.verify(caCert.publicKey)).toBe(true);
    expect(server.subjectAltName).toBe("DNS:localhost, IP Address:127.0.0.1");
    expect(server.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]); // serverAuth
    expect(new X509Certificate(leaf("client")).keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]); // clientAuth
  });

  test("IPv6 names are encoded, not dropped", () => {
    const cert = new X509Certificate(leaf("server", { altNames: ["::1", "2001:db8::1", "::ffff:1.2.3.4", "mac.local"] }));
    expect(cert.checkIP("2001:db8::1")).toBe("2001:db8::1");
    expect(cert.checkIP("::1")).toBe("::1");
    expect(cert.checkHost("mac.local")).toBe("mac.local");
  });

  test("refuses what it doesn't support instead of producing a bad certificate", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const other = p256();
    assert.throws(() => leaf("client", { subjectPublicKey: rsa.publicKey }), /P-256 public key/);
    assert.throws(() => leaf("client", { subjectPublicKey: generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey }), /P-256/);
    assert.throws(() => leaf("client", { issuerPrivateKey: other.privateKey }), /don't match/);
    assert.throws(() => leaf("client", { validDays: 0 }), /validDays/);
    assert.throws(() => leaf("client", { validDays: Number.NaN }), /validDays/);
    assert.throws(() => leaf("server", { altNames: ["not a host!"] }), /isn't a valid DNS name/);
    assert.throws(() => leaf("server", { altNames: ["fe80::1%en0"] }), /isn't a valid DNS name/);
    assert.throws(() => leaf("server", { altNames: [] }), /at least one name/);
  });
});

// An independent implementation agrees: OpenSSL verifies the chain and the purposes.
let openssl = true;
try {
  execFileSync("openssl", ["version"], { stdio: "ignore" });
} catch {
  openssl = false;
}

describe("x509 with OpenSSL", { skip: !openssl && "openssl isn't installed" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ow-x509-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, der: Buffer) => {
    writeFileSync(join(dir, name), toPem(der));
    return join(dir, name);
  };
  const verify = (purpose: string, cert: string) =>
    execFileSync("openssl", ["verify", "-CAfile", join(dir, "ca.pem"), "-purpose", purpose, cert], { encoding: "utf8", stdio: "pipe" });

  test("server and client certificates verify for their purpose, and only theirs", () => {
    file("ca.pem", caDer);
    const server = file("server.pem", leaf("server", { altNames: ["localhost", "127.0.0.1", "::1"] }));
    const client = file("client.pem", leaf("client"));
    expect(verify("sslserver", server).trim()).toBe(`${server}: OK`);
    expect(verify("sslclient", client).trim()).toBe(`${client}: OK`);
    assert.throws(() => verify("sslserver", client));
    assert.throws(() => verify("sslclient", server));
    // And it parses the whole thing without complaint.
    const text = execFileSync("openssl", ["x509", "-in", server, "-noout", "-text"], { encoding: "utf8" });
    expect(text).toContain("IP Address:0:0:0:0:0:0:0:1");
    expect(text).toContain("CA:FALSE");
  });
});
