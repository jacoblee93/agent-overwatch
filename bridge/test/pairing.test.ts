/**
 * End-to-end pairing + mutual TLS over real sockets: a simulated watch pairs
 * with the bridge, then uses its client certificate + device token on the mTLS
 * listener.
 */
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { Config } from "../src/config.ts";
import { DeviceRegistry } from "../src/devices.ts";
import { ChangeFeed } from "../src/events.ts";
import { bridgeMacMessage, pairingHmac, watchMacMessage } from "../src/pairing.ts";
import { loadOrCreatePki } from "../src/pki.ts";
import { startServers } from "../src/servers.ts";
import { SessionManager } from "../src/sessions.ts";
import { fingerprint, issueCertificate, toPem } from "../src/x509.ts";
import { expect } from "./expect.ts";

const home = mkdtempSync(join(tmpdir(), "overwatch-pair-"));
process.env.OVERWATCH_HOME = home;
const { setPairingCode } = await import("../src/auth.ts");
const createPairingCode = () => setPairingCode(String(Math.floor(Math.random() * 1e12)).padStart(12, "0"));

const config: Config = {
  hostName: "pair-test",
  listen: { hostname: "127.0.0.1", port: 0 },
  secure: { hostname: "127.0.0.1", port: 0, pairPort: 0, publicURL: "https://bridge.example.ts.net" },
  token: "admin-token-0123456789abcdefghijkl",
  agents: [],
  directories: [{ id: "tmp", name: "Tmp", path: home }],
};

const pki = loadOrCreatePki(home, config.hostName, ["bridge.example.ts.net"]);
const devices = new DeviceRegistry(home);
const feed = new ChangeFeed();
const sessions = new SessionManager(config, feed, () => {}, null);
// The exact listeners the bridge runs in production.
const servers = await startServers({ config, pki, devices, api: { config, feed, sessions }, log: () => {} });

after(async () => {
  await servers.close();
  sessions.shutdown();
  rmSync(home, { recursive: true, force: true });
});

interface Res {
  status: number;
  json(): any;
}

function request(
  port: number,
  path: string,
  o: { method?: string; body?: unknown; headers?: Record<string, string>; tls: https.RequestOptions },
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: o.method ?? "GET",
        headers: { "content-type": "application/json", ...o.headers },
        agent: false,
        ...o.tls,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(data) }));
      },
    );
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

/** What the watch does: make a P-256 key, export X9.63, MAC the transcript with the code. */
function watchRequest(code: string, opts: { fpSeen?: string; name?: string; replaces?: string; macReplaces?: string } = {}) {
  const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = kp.publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const publicKey = x963.toString("base64");
  const nonce = randomBytes(32).toString("base64");
  const deviceName = opts.name ?? "Jacob's Watch";
  const fp = opts.fpSeen ?? pki.serverFingerprint;
  const mac = pairingHmac(code, watchMacMessage(fp, publicKey, nonce, deviceName, opts.macReplaces ?? opts.replaces)).toString("base64");
  return { kp, body: { deviceName, publicKey, nonce, mac, ...(opts.replaces ? { replaces: opts.replaces } : {}) }, nonce };
}

// The watch doesn't trust anything yet when pairing; it relies on the MACs instead.
const pair = (body: unknown) => request(servers.ports.pairing, "/pair", { method: "POST", body, tls: { rejectUnauthorized: false } });

const secureFetch = (path: string, o: { cert: string; key: string; token?: string }) =>
  request(servers.ports.secure, path, {
    headers: o.token ? { authorization: `Bearer ${o.token}` } : {},
    tls: { ca: pki.caPem, cert: o.cert, key: o.key, checkServerIdentity: () => undefined },
  });

/** Probe the mTLS listener with curl; report whether any HTTP response came back. */
let probeN = 0;
function probe(o: { cert?: string; key?: string }): Promise<"http-response" | "rejected"> {
  const args = ["-sk", "--max-time", "4", "-o", "/dev/null", "-w", "%{http_code}"];
  if (o.cert && o.key) {
    const n = probeN++;
    writeFileSync(join(home, `probe${n}.pem`), o.cert);
    writeFileSync(join(home, `probe${n}.key`), o.key, { mode: 0o600 });
    args.push("--cert", join(home, `probe${n}.pem`), "--key", join(home, `probe${n}.key`));
  }
  args.push(`https://127.0.0.1:${servers.ports.secure}/api/health`);
  return new Promise((resolve) =>
    execFile("curl", args, (_err, stdout) => resolve(stdout.trim() === "000" || !stdout.trim() ? "rejected" : "http-response")),
  );
}

describe("certificates", () => {
  test("server certificate chains to the bridge CA and carries the public hostname", () => {
    const ca = new X509Certificate(pki.caDer);
    const server = new X509Certificate(pki.serverPem);
    expect(ca.ca).toBe(true);
    expect(server.verify(ca.publicKey)).toBe(true);
    expect(server.subjectAltName).toContain("DNS:bridge.example.ts.net");
  });

  test("PKI is stable across restarts", () => {
    const again = loadOrCreatePki(home, config.hostName, ["bridge.example.ts.net"]);
    expect(again.serverFingerprint).toBe(pki.serverFingerprint);
    expect(fingerprint(again.caDer)).toBe(fingerprint(pki.caDer));
  });
});

describe("pairing", () => {
  let clientPem = "";
  let clientKeyPem = "";
  let token = "";
  let deviceId = "";

  test("before the code is typed on the host, /pair says 202 (waiting) without counting an attempt", async () => {
    const { body } = watchRequest("000000000000");
    for (let i = 0; i < 8; i++) expect((await pair(body)).status).toBe(202);
    setPairingCode("000000000000");
    expect((await pair(body)).status).toBe(200); // eight polls didn't lock it out
  });

  test("rejects malformed requests", async () => {
    const { code } = createPairingCode();
    const { body } = watchRequest(code);
    expect((await pair({ ...body, publicKey: Buffer.alloc(33).toString("base64") })).status).toBe(400);
    expect((await pair({ ...body, deviceName: "<script>" })).status).toBe(400);
    expect((await pair({ ...body, mac: "not base64!" })).status).toBe(400);
  });

  test("a man-in-the-middle certificate makes pairing fail", async () => {
    const { code } = createPairingCode();
    const { body } = watchRequest(code, { fpSeen: "ab".repeat(32) });
    const res = await pair(body);
    expect(res.status).toBe(401);
  });

  test("successful pairing returns a verifiable client cert, CA and token", async () => {
    const { code } = createPairingCode();
    const { kp, body, nonce } = watchRequest(code);
    const res = await pair(body);
    expect(res.status).toBe(200);
    const r = res.json();

    const clientCert = Buffer.from(r.clientCert, "base64");
    const caCert = Buffer.from(r.caCert, "base64");
    // The watch checks the bridge's MAC against the certificate it saw.
    const expected = pairingHmac(
      code,
      bridgeMacMessage({ fpS: pki.serverFingerprint, nonce, clientCert, caCert, token: r.token, deviceId: r.deviceId }),
    );
    expect(Buffer.from(r.mac, "base64").equals(expected)).toBe(true);
    expect(fingerprint(caCert)).toBe(fingerprint(pki.caDer));
    expect(new X509Certificate(pki.serverPem).verify(new X509Certificate(caCert).publicKey)).toBe(true);

    const cert = new X509Certificate(clientCert);
    expect(cert.verify(new X509Certificate(caCert).publicKey)).toBe(true);
    expect(cert.publicKey.equals(kp.publicKey)).toBe(true);
    expect(cert.subject).toContain("CN=Jacob's Watch");
    expect(r.url).toBe("https://bridge.example.ts.net");

    clientPem = toPem(clientCert);
    clientKeyPem = kp.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    token = r.token;
    deviceId = r.deviceId;

    // Single use: afterwards it's back to waiting for a new code.
    expect((await pair(watchRequest(code).body)).status).toBe(202);
  });

  test("a resumed TLS session (session ticket) still identifies the device", async () => {
    // Watches reconnect with TLS session tickets instead of a full handshake.
    // On resumption the client doesn't resend its certificate; the bridge must still know who it is.
    const tlsMod = await import("node:tls");
    const get = (session?: Buffer) =>
      new Promise<{ status: number; reused: boolean; ticket?: Buffer; raw: string }>((resolve) => {
        let ticket: Buffer | undefined;
        let raw = "";
        let reused = false;
        const sock = tlsMod.connect({
          host: "127.0.0.1",
          port: servers.ports.secure,
          ca: pki.caPem,
          cert: clientPem,
          key: clientKeyPem,
          checkServerIdentity: () => undefined,
          session,
        });
        sock.on("session", (t) => (ticket = t));
        sock.on("secureConnect", () => {
          reused = sock.isSessionReused();
          sock.write(`GET /api/overview HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
        });
        sock.on("data", (d) => (raw += d));
        const done = () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(raw)?.[1] ?? 0), reused, ticket, raw: raw.slice(0, 60) });
        sock.on("close", done);
        sock.on("error", () => {});
      });
    const first = await get();
    expect(first.status).toBe(200);
    expect(first.ticket !== undefined).toBe(true);
    const second = await get(first.ticket);
    console.log("resumed:", JSON.stringify({ status: second.status, reused: second.reused, raw: second.raw }));
    expect(second.reused).toBe(true);
    expect(second.status).toBe(200);
  });

  test("mTLS listener: cert + device token works", async () => {
    const res = await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem, token });
    expect(res.status).toBe(200);
    expect(res.json().host.name).toBe("pair-test");
  });

  test("mTLS listener: no client certificate gets no HTTP response", async () => {
    expect(await probe({ cert: clientPem, key: clientKeyPem })).toBe("http-response"); // control
    expect(await probe({})).toBe("rejected");
  });

  test("mTLS listener: certificates not issued by the bridge CA are rejected", async () => {
    // Bun 1.2.21's TLS server wrongly accepted several of these; node:tls must not.
    const k = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyPem = k.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const selfSigned = (role: "client" | "ca") =>
      toPem(
        issueCertificate({
          role,
          commonName: "rogue",
          subjectPublicKey: k.publicKey,
          issuerName: "rogue",
          issuerPublicKey: k.publicKey,
          issuerPrivateKey: k.privateKey,
          validDays: 1,
        }),
      );
    const otherCa = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const fromOtherCa = toPem(
      issueCertificate({
        role: "client",
        commonName: "rogue",
        subjectPublicKey: k.publicKey,
        issuerName: "Other CA",
        issuerPublicKey: otherCa.publicKey,
        issuerPrivateKey: otherCa.privateKey,
        validDays: 1,
      }),
    );
    // Same subject/issuer *names* as ours but signed by a different key.
    const ourName = new X509Certificate(pki.caDer).subject
      .split("\n")
      .find((l) => l.startsWith("CN="))!
      .slice(3);
    const forgedName = toPem(
      issueCertificate({
        role: "client",
        commonName: "rogue",
        subjectPublicKey: k.publicKey,
        issuerName: ourName,
        issuerPublicKey: otherCa.publicKey,
        issuerPrivateKey: otherCa.privateKey,
        validDays: 1,
      }),
    );

    for (const cert of [selfSigned("client"), selfSigned("ca"), fromOtherCa, forgedName]) {
      expect(await probe({ cert, key: keyPem })).toBe("rejected");
    }
  });

  test("mTLS listener: a valid cert needs a token, and only its own device's token", async () => {
    const noToken = await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem });
    expect(noToken.status).toBe(401);
    expect(noToken.json().code).toBe("unauthorized");

    // Pair a second device; its token must not work with the first device's certificate.
    const { code } = createPairingCode();
    const second = watchRequest(code, { name: "Second Watch" });
    const r2 = (await pair(second.body)).json();
    expect((await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem, token: r2.token })).status).toBe(401);
    const cert2 = toPem(Buffer.from(r2.clientCert, "base64"));
    const key2 = second.kp.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    expect((await secureFetch("/api/overview", { cert: cert2, key: key2, token: r2.token })).status).toBe(200);
    // The admin token is still accepted with a valid device certificate.
    expect((await secureFetch("/api/overview", { cert: cert2, key: key2, token: config.token })).status).toBe(200);
  });

  test("watch certificates last as long as the CA (nothing renews them; revocation is per request)", () => {
    const ca = new X509Certificate(pki.caDer);
    const cert = new X509Certificate(Buffer.from(clientPem.replace(/-----[^-]+-----|\s/g, ""), "base64"));
    expect(Math.abs(cert.validToDate.getTime() - ca.validToDate.getTime()) < 2 * 864e5).toBe(true);
  });

  test("a running bridge renews its server certificate in place, and paired watches keep working", async () => {
    const served = (port: number) =>
      new Promise<string>((resolve, reject) => {
        const s = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, cert: clientPem, key: clientKeyPem }, () => {
          resolve(fingerprint(s.getPeerCertificate().raw));
          s.end();
        });
        s.on("error", reject);
      });
    const before = pki.serverFingerprint;
    expect(servers.refreshCertificate()).toBe(false); // not due yet
    expect(await served(servers.ports.secure)).toBe(before);
    // 30 days before it expires (or later), it's re-issued and both listeners serve the new one.
    expect(servers.refreshCertificate(Date.now() + 701 * 864e5)).toBe(true);
    expect(pki.serverFingerprint === before).toBe(false);
    expect(await served(servers.ports.secure)).toBe(pki.serverFingerprint);
    expect(await served(servers.ports.pairing)).toBe(pki.serverFingerprint);
    expect(new X509Certificate(pki.serverPem).verify(new X509Certificate(pki.caDer).publicKey)).toBe(true);
    expect((await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem, token })).status).toBe(200);
    expect(servers.refreshCertificate()).toBe(false); // the new one isn't due
  });

  test("mTLS listener: a revoked device gets device_revoked and never reaches the API", async () => {
    expect((await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem, token })).status).toBe(200);
    expect(devices.revoke(deviceId.slice(0, 8))?.id).toBe(deviceId);
    const res = await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem, token });
    expect(res.status).toBe(403);
    expect(res.json().code).toBe("device_revoked");
    // Even the admin token doesn't get a revoked certificate in.
    expect((await secureFetch("/api/overview", { cert: clientPem, key: clientKeyPem, token: config.token })).status).toBe(403);
  });

  test("re-pairing revokes the device it replaces, which must be covered by the MAC", async () => {
    const first = (await pair(watchRequest(createPairingCode().code, { name: "Old Cert" }).body)).json();
    expect(devices.list().some((d) => d.id === first.deviceId)).toBe(true);

    // Someone without the code can't slip a `replaces` past the MAC.
    const tamperCode = createPairingCode().code;
    expect((await pair(watchRequest(tamperCode, { replaces: first.deviceId, macReplaces: "" }).body)).status).toBe(401);
    expect(devices.list().some((d) => d.id === first.deviceId)).toBe(true);

    // Only exact device ids: a prefix is refused outright.
    expect((await pair(watchRequest(tamperCode, { replaces: first.deviceId.slice(0, 8) }).body)).status).toBe(400);

    const before = new Set(devices.list().map((d) => d.id));
    expect(devices.added(before)).toBe(undefined);
    const again = (await pair(watchRequest(createPairingCode().code, { name: "Old Cert", replaces: first.deviceId }).body)).json();
    expect(again.deviceId === first.deviceId).toBe(false);
    expect(devices.list().some((d) => d.id === first.deviceId)).toBe(false);
    expect(devices.list().some((d) => d.id === again.deviceId)).toBe(true);
    // How `overwatch pair` knows it worked: there are as many devices as before.
    expect(devices.list().length).toBe(before.size);
    expect(devices.added(before)?.id).toBe(again.deviceId);
  });

  test("five failed attempts invalidate the code; expired codes are ignored", async () => {
    const { code } = createPairingCode();
    let last: Res | undefined;
    for (let i = 0; i < 5; i++) last = await pair(watchRequest(code, { fpSeen: "cd".repeat(32) }).body);
    expect(last!.status).toBe(410);
    expect((await pair(watchRequest(code).body)).status).toBe(202); // consumed: needs a new `overwatch pair`

    writeFileSync(join(home, "pairing.json"), JSON.stringify({ code: "123412341234", expiresAt: Date.now() - 1 }));
    expect((await pair(watchRequest("123412341234").body)).status).toBe(202);
  });
});
