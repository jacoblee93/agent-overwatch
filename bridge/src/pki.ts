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
  serverPem: string;
  serverKeyPem: string;
  /** SHA-256 (hex) of the server certificate DER — bound into the pairing MACs. */
  serverFingerprint: string;
  issueClientCertificate(publicKey: KeyObject, deviceName: string): Buffer;
}

const CA_DAYS = 3650;
const LEAF_DAYS = 730;
const RENEW_BEFORE_DAYS = 30;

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
  let serverDer: Buffer | null = null;
  let serverKeyPem = "";
  if (existsSync(p("server.key")) && existsSync(p("server.crt"))) {
    const cert = new X509Certificate(readFileSync(p("server.crt")));
    const fresh = cert.validToDate.getTime() - Date.now() > RENEW_BEFORE_DAYS * 864e5;
    const sameNames = existsSync(p("server.names.json")) && readFileSync(p("server.names.json"), "utf8") === names;
    if (fresh && sameNames && cert.verify(caPub)) {
      serverDer = cert.raw;
      serverKeyPem = readFileSync(p("server.key"), "utf8");
    }
  }
  if (!serverDer) {
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    serverDer = issueCertificate({
      role: "server",
      commonName: bridgeName,
      subjectPublicKey: kp.publicKey,
      issuerName,
      issuerPublicKey: caPub,
      issuerPrivateKey: caKey,
      validDays: LEAF_DAYS,
      altNames,
    });
    serverKeyPem = kp.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    writeSecret(p("server.key"), serverKeyPem);
    writeFileSync(p("server.crt"), toPem(serverDer));
    writeFileSync(p("server.names.json"), names);
  }

  return {
    caDer,
    caPem: toPem(caDer),
    serverPem: toPem(serverDer),
    serverKeyPem,
    serverFingerprint: fingerprint(serverDer),
    issueClientCertificate(publicKey, deviceName) {
      return issueCertificate({
        role: "client",
        commonName: deviceName,
        subjectPublicKey: publicKey,
        issuerName,
        issuerPublicKey: caPub,
        issuerPrivateKey: caKey,
        validDays: LEAF_DAYS,
      });
    },
  };
}
