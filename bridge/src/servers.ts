import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import type { Config } from "./config.ts";
import type { DeviceRegistry } from "./devices.ts";
import { clientCertFingerprint, nodeListener } from "./http.ts";
import { createPairingHandler } from "./pairing.ts";
import type { Pki } from "./pki.ts";
import { createHandler, type ServerDeps } from "./server.ts";

export interface Servers {
  ports: { local: number; secure: number; pairing: number };
  /** Renew the server certificate if it's due, and load it into the TLS listeners. Runs twice a day. */
  refreshCertificate(now?: number): boolean;
  close(): Promise<void>;
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/**
 * The bridge's three listeners:
 *  - local:   plain HTTP for localhost tools / simulator / `tailscale serve` (admin token)
 *  - secure:  mutual TLS for paired devices (bridge-CA client cert + that device's token)
 *  - pairing: TLS (server auth only) exposing just /health and /pair
 */
export async function startServers(o: {
  config: Config;
  pki: Pki;
  devices: DeviceRegistry;
  api: ServerDeps;
  log: (m: string) => void;
}): Promise<Servers> {
  const { config, pki, devices, log } = o;

  const local = http.createServer(nodeListener(createHandler(o.api), log));

  const secureApi = nodeListener(
    createHandler({
      ...o.api,
      // A device token only works with that device's own certificate.
      authorize: (token, ctx) => {
        const device = devices.findByToken(token);
        return !!device && !!ctx.clientCertFingerprint && device.certFingerprint === ctx.clientCertFingerprint;
      },
      deviceIdFor: (ctx) => devices.list().find((d) => d.certFingerprint === ctx.clientCertFingerprint)?.id,
    }),
    log,
  );
  const isPaired = (fp: string | undefined) => !!fp && devices.list().some((d) => d.certFingerprint === fp);

  const secureTls = () => ({
    cert: pki.serverPem,
    key: pki.serverKeyPem,
    ca: pki.caPem,
    requestCert: true,
    rejectUnauthorized: true, // no client cert from our CA → handshake fails
    minVersion: "TLSv1.2" as const,
  });
  const pairingTls = () => ({ cert: pki.serverPem, key: pki.serverKeyPem, minVersion: "TLSv1.2" as const });

  const secure = https.createServer(secureTls(), (req, res) => {
    // OVERWATCH_LOG_REQUESTS=1: one line per request (device, path, status, time) to debug a watch's connection.
    if (process.env.OVERWATCH_LOG_REQUESTS === "1") {
      const started = Date.now();
      const fp = clientCertFingerprint(req.socket);
      const who = devices.list().find((d) => d.certFingerprint === fp);
      res.on("finish", () =>
        log(
          `mTLS ${who ? `${who.name} (${who.id.slice(0, 8)})` : "unknown device"} ${req.method} ${req.url?.split("?")[0]} → ${res.statusCode} in ${Date.now() - started}ms`,
        ),
      );
      res.on("close", () => {
        if (!res.writableFinished)
          log(
            `mTLS ${who?.id.slice(0, 8) ?? "?"} ${req.method} ${req.url?.split("?")[0]} → connection closed before responding (${Date.now() - started}ms)`,
          );
      });
    }
    // Certificates of revoked devices get a fixed answer (so the watch can tell
    // the user to re-pair) and never reach the API handlers.
    if (!isPaired(clientCertFingerprint(req.socket))) {
      res.writeHead(403, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "This device was revoked or the bridge was reset. Pair it again.", code: "device_revoked" }));
      return;
    }
    secureApi(req, res);
  });
  // Revocation takes effect immediately: the certificate is checked against the
  // paired devices on every request, including on already-open connections.
  secure.on("secureConnection", (socket: TLSSocket) => {
    if (!clientCertFingerprint(socket)) socket.destroy(); // belt and braces; the handshake already required a cert
  });
  // Rejected handshakes (no client certificate, or one from another CA). Logged,
  // rate-limited, so `overwatch start` output shows why a device can't connect.
  // How long the connection lasted and how much the client sent tell a watch that gave up
  // (a timeout on a slow network) from one that refused the bridge (milliseconds).
  const connectedAt = new WeakMap<object, number>();
  secure.on("connection", (socket: object) => connectedAt.set(socket, Date.now()));
  let lastTlsLog = 0;
  let suppressed = 0;
  secure.on("tlsClientError", (err: Error & { code?: string }, socket: TLSSocket) => {
    if (Date.now() - lastTlsLog < 10_000) return void suppressed++;
    lastTlsLog = Date.now();
    const raw = (socket as TLSSocket & { _parent?: object })._parent ?? socket;
    const started = connectedAt.get(raw) ?? connectedAt.get(socket);
    const detail = [
      started === undefined ? "" : `after ${Date.now() - started}ms`,
      `${socket.bytesRead} bytes in`,
      suppressed ? `${suppressed} more since last line` : "",
    ]
      .filter(Boolean)
      .join(", ");
    suppressed = 0;
    log(`mTLS handshake rejected from ${socket.remoteAddress ?? "?"} (${detail}): ${err.code ?? ""} ${err.message}`.trim());
  });

  const pairing = https.createServer(pairingTls(), nodeListener(createPairingHandler({ config, pki, devices, log }), log));

  const ports = {
    local: await listen(local, config.listen.port, config.listen.hostname),
    secure: await listen(secure, config.secure.port, config.secure.hostname),
    pairing: await listen(pairing, config.secure.pairPort, config.secure.hostname),
  };

  // A bridge that runs for months must not end up serving an expired certificate.
  const refreshCertificate = (now = Date.now()) => {
    if (!pki.renewServerIfNeeded(now)) return false;
    secure.setSecureContext(secureTls());
    pairing.setSecureContext(pairingTls());
    log(`renewed the server certificate (now ${pki.serverFingerprint.slice(0, 16)}…)`);
    return true;
  };
  const renewTimer = setInterval(() => {
    try {
      refreshCertificate();
    } catch (e) {
      log(`couldn't renew the server certificate: ${(e as Error).message}`);
    }
  }, 12 * 3_600_000);
  renewTimer.unref();

  return {
    ports,
    refreshCertificate,
    async close() {
      clearInterval(renewTimer);
      for (const s of [local, secure, pairing]) {
        s.closeAllConnections();
        await new Promise((r) => s.close(() => r(undefined)));
      }
    },
  };
}
