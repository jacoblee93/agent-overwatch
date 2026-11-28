/**
 * Pairing protocol (v1), served on its own TLS listener that does NOT require a
 * client certificate (the watch doesn't have one yet).
 *
 *   watch → bridge  POST /pair
 *     { deviceName, publicKey: b64(X9.63 P-256), nonce: b64(16–64 bytes),
 *       replaces?: <deviceId>,
 *       mac: b64(HMAC-SHA256(code, "ow-pair-v1|w|<fpS>|<publicKey>|<nonce>|<deviceName>|<replaces or empty>")) }
 *
 *   bridge → watch  200
 *     { deviceId, hostName, token, clientCert: b64(DER), caCert: b64(DER), url,
 *       mac: b64(HMAC-SHA256(code, "ow-pair-v1|s|<fpS>|<nonce>|<sha256(clientCert)>|<sha256(caCert)>|<token>|<deviceId>")) }
 *
 * The code is made up by the watch and shown on its screen; you type it into
 * `overwatch pair` on the host. Until you have, /pair answers 202 (waiting)
 * without counting an attempt, so the watch just keeps asking.
 *
 * <fpS> is the hex SHA-256 of the TLS server certificate. The watch uses the
 * certificate it saw in the handshake; the bridge uses its real one. If anyone
 * sits in the middle with a different certificate, the MACs don't match and
 * pairing fails — and since the code itself is never sent, they can't learn it
 * except by brute force, which the 12-digit code, 5-attempt limit and 5-minute
 * expiry make impractical.
 *
 * `replaces` is set when a watch re-pairs a host it was already paired with (its
 * old certificate stopped working, or it re-scanned the QR code): the old device
 * is revoked once the new one is issued, so stale certificates don't pile up.
 * It's covered by the MAC, so only someone holding the code can ask for it, and
 * it must be an exact device id.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { activePairingCode, consumePairingCode, MAX_PAIRING_ATTEMPTS } from "./auth.ts";
import type { Config } from "./config.ts";
import type { DeviceRegistry } from "./devices.ts";
import type { Pki } from "./pki.ts";
import { fingerprint, p256PublicKeyFromX963 } from "./x509.ts";

const PROTOCOL = "ow-pair-v1";
const MAX_BODY = 8 * 1024;

const hmac = (code: string, msg: string) => createHmac("sha256", code).update(msg, "utf8").digest();
const sha256hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export function watchMacMessage(fpS: string, publicKey: string, nonce: string, deviceName: string, replaces = "") {
  return `${PROTOCOL}|w|${fpS}|${publicKey}|${nonce}|${deviceName}|${replaces}`;
}

const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The pairing address for the QR code / typing on the watch: just the host name when pairing is on
 * the standard port 8443 (the watch assumes it), otherwise host:port (including :443, which a URL
 * leaves implicit).
 */
export function pairingAddress(url: string): string {
  const u = new URL(url);
  const port = u.port || "443";
  return port === "8443" ? u.hostname : `${u.hostname}:${port}`;
}

export function bridgeMacMessage(o: { fpS: string; nonce: string; clientCert: Buffer; caCert: Buffer; token: string; deviceId: string }) {
  return `${PROTOCOL}|s|${o.fpS}|${o.nonce}|${sha256hex(o.clientCert)}|${sha256hex(o.caCert)}|${o.token}|${o.deviceId}`;
}

export { hmac as pairingHmac };

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function b64(v: unknown, field: string, min: number, max: number): Buffer {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) throw new Error(`${field} must be base64`);
  const buf = Buffer.from(v, "base64");
  if (buf.length < min || buf.length > max) throw new Error(`${field} has the wrong length`);
  return buf;
}

export function createPairingHandler(deps: { config: Config; pki: Pki; devices: DeviceRegistry; log?: (m: string) => void }) {
  const log = deps.log ?? (() => {});
  let failures = 0;
  let failuresForCode = "";

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health" && req.method === "GET") {
      return json({ ok: true, name: "agent-overwatch-pairing", protocol: PROTOCOL });
    }
    if (url.pathname !== "/pair" || req.method !== "POST") return json({ error: "not found" }, 404);

    const text = await req.text();
    if (text.length > MAX_BODY) return json({ error: "request body too large" }, 413);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    } catch {
      return json({ error: "body must be a JSON object" }, 400);
    }

    const active = activePairingCode();
    if (!active.ok) {
      // Not typed in on the host yet (or it expired): the watch keeps polling. No attempt is counted.
      return json({ waiting: true, error: "Waiting for you to type the code into `overwatch pair` on the host." }, 202);
    }
    if (failuresForCode !== active.code) {
      failuresForCode = active.code;
      failures = 0;
    }

    let deviceName: string;
    let publicKeyB64: string;
    let nonceB64: string;
    let presentedMac: Buffer;
    let replaces = "";
    let publicKey;
    try {
      const name = body.deviceName;
      if (typeof name !== "string" || !/^[\p{L}\p{M}\p{N} '’._-]{1,64}$/u.test(name)) throw new Error("deviceName is invalid");
      deviceName = name;
      publicKeyB64 = body.publicKey as string;
      nonceB64 = body.nonce as string;
      publicKey = p256PublicKeyFromX963(b64(body.publicKey, "publicKey", 65, 65));
      b64(body.nonce, "nonce", 16, 64);
      presentedMac = b64(body.mac, "mac", 32, 32);
      if (body.replaces !== undefined) {
        if (typeof body.replaces !== "string" || !DEVICE_ID_RE.test(body.replaces)) throw new Error("replaces is invalid");
        replaces = body.replaces;
      }
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }

    const expected = hmac(active.code, watchMacMessage(deps.pki.serverFingerprint, publicKeyB64, nonceB64, deviceName, replaces));
    if (!timingSafeEqual(expected, presentedMac)) {
      failures++;
      log(`pairing attempt failed (${failures}/${MAX_PAIRING_ATTEMPTS})`);
      if (failures >= MAX_PAIRING_ATTEMPTS) {
        consumePairingCode();
        return json({ error: "Too many failed attempts; that code is now invalid. Run `overwatch pair` again." }, 410);
      }
      // Wrong code, or someone in the middle presented a different certificate.
      return json({ error: "Pairing failed: wrong code, or the connection isn't reaching this bridge directly." }, 401);
    }

    consumePairingCode();
    const clientCert = deps.pki.issueClientCertificate(publicKey, deviceName);
    const { device, token } = deps.devices.add(deviceName, fingerprint(clientCert));
    const mac = hmac(
      active.code,
      bridgeMacMessage({
        fpS: deps.pki.serverFingerprint,
        nonce: nonceB64,
        clientCert,
        caCert: deps.pki.caDer,
        token,
        deviceId: device.id,
      }),
    );
    log(`paired device "${deviceName}" (${device.id.slice(0, 8)})`);
    // Exact id only: revoke() also takes prefixes, which a re-pair must never use.
    if (replaces && replaces !== device.id && deps.devices.list().some((d) => d.id === replaces)) {
      const old = deps.devices.revoke(replaces);
      if (old) log(`revoked "${old.name}" (${old.id.slice(0, 8)}), which it replaces`);
    }
    return json({
      deviceId: device.id,
      hostName: deps.config.hostName,
      token,
      clientCert: clientCert.toString("base64"),
      caCert: deps.pki.caDer.toString("base64"),
      url: deps.config.secure?.publicURL ?? null,
      mac: mac.toString("base64"),
    });
  };
}
