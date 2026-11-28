import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fingerprint, issueCertificate, toPem } from "./x509.ts";

/**
 * A private certificate authority that belongs to this one bridge. It signs the
 * bridge's own TLS server certificate and one client certificate per paired
 * device. The watch pins this CA, so no public CA (or Tailscale cert) is needed.
 */
export interface Pki {
  caDer: Buffer;
  caPem: string;
  /** The current server certificate and key (they change when it's renewed). */
  serverPem: string;
  serverKeyPem: string;
  /** SHA-256 (hex) of the server certificate DER — bound into the pairing MACs. */
  serverFingerprint: string;
  issueClientCertificate(publicKey: KeyObject, deviceName: string): Buffer;
  /**
   * Re-issue the server certificate if it's within RENEW_BEFORE_DAYS of expiring (as of `now`).
   * Returns true when it did; the listeners then load the new one (see servers.ts).
   */
  renewServerIfNeeded(now?: number): boolean;
}

const CA_DAYS = 3650;
const SERVER_DAYS = 730;
const RENEW_BEFORE_DAYS = 30;
const DAY_MS = 864e5;

function writeSecret(path: string, data: string) {
  writeFileSync(path, data, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function loadOrCreatePki(home: string, bridgeName: string, extraHostnames: string[] = []): Pki {
  const dir = join(home, "pki");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const p = (n: string) => join(dir, n);
  const caName = `${bridgeName} Overwatch CA`;

  // ---- CA (created once; rotating it un-pairs every device) ----
  let caKey: KeyObject;
  let caDer: Buffer;
  if (existsSync(p("ca.key")) && existsSync(p("ca.crt"))) {
    caKey = createPrivateKey(readFileSync(p("ca.key")));
    caDer = new X509Certificate(readFileSync(p("ca.crt"))).raw;
  } else {
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    caKey = kp.privateKey;
    caDer = issueCertificate({
      role: "ca",
      commonName: caName,
      subjectPublicKey: kp.publicKey,
      issuerName: caName,
      issuerPublicKey: kp.publicKey,
      issuerPrivateKey: kp.privateKey,
      validDays: CA_DAYS,
    });
    writeSecret(p("ca.key"), caKey.export({ format: "pem", type: "pkcs8" }) as string);
    writeFileSync(p("ca.crt"), toPem(caDer));
  }
  const caCert = new X509Certificate(caDer);
  const caPub = createPublicKey(caKey);
  const issuerName =
    caCert.subject
      .split("\n")
      .find((l) => l.startsWith("CN="))
      ?.slice(3) ?? caName;

  // ---- Server certificate (re-issued when names change or it nears expiry) ----
  const altNames = [...new Set(["localhost", "127.0.0.1", hostname(), ...extraHostnames].filter(Boolean))];
  // The names it was issued for, kept next to it: reuse it only for the same list.
  const names = JSON.stringify(altNames);
  const issueServer = () => {
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const der = issueCertificate({
      role: "server",
      commonName: bridgeName,
      subjectPublicKey: kp.publicKey,
      issuerName,
      issuerPublicKey: caPub,
      issuerPrivateKey: caKey,
      validDays: SERVER_DAYS,
      altNames,
    });
    const keyPem = kp.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    writeSecret(p("server.key"), keyPem);
    writeFileSync(p("server.crt"), toPem(der));
    writeFileSync(p("server.names.json"), names);
    return { der, keyPem };
  };
  let server: { der: Buffer; keyPem: string } | undefined;
  if (existsSync(p("server.key")) && existsSync(p("server.crt"))) {
    const cert = new X509Certificate(readFileSync(p("server.crt")));
    const fresh = cert.validToDate.getTime() - Date.now() > RENEW_BEFORE_DAYS * DAY_MS;
    const sameNames = existsSync(p("server.names.json")) && readFileSync(p("server.names.json"), "utf8") === names;
    if (fresh && sameNames && cert.verify(caPub)) server = { der: cert.raw, keyPem: readFileSync(p("server.key"), "utf8") };
  }
  server ??= issueServer();
  let serverExpires = new X509Certificate(server.der).validToDate.getTime();

  // Watch certificates last as long as the CA: revocation is checked on every request
  // (servers.ts), and nothing renews them, so a shorter life would only lock watches out.
  const caExpires = caCert.validToDate.getTime();

  const pki: Pki = {
    caDer,
    caPem: toPem(caDer),
    serverPem: toPem(server.der),
    serverKeyPem: server.keyPem,
    serverFingerprint: fingerprint(server.der),
    issueClientCertificate(publicKey, deviceName) {
      return issueCertificate({
        role: "client",
        commonName: deviceName,
        subjectPublicKey: publicKey,
        issuerName,
        issuerPublicKey: caPub,
        issuerPrivateKey: caKey,
        validDays: Math.max(1, Math.floor((caExpires - Date.now()) / DAY_MS)),
      });
    },
    renewServerIfNeeded(now = Date.now()) {
      if (serverExpires - now > RENEW_BEFORE_DAYS * DAY_MS) return false;
      const next = issueServer();
      serverExpires = new X509Certificate(next.der).validToDate.getTime();
      pki.serverPem = toPem(next.der);
      pki.serverKeyPem = next.keyPem;
      pki.serverFingerprint = fingerprint(next.der);
      return true;
    },
  };
  return pki;
}
