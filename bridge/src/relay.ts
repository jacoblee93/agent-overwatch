/**
 * The Agent Overwatch relay (relay/ in this repo, a Cloudflare Worker): Apple push
 * for bridges without an APNs key of their own (only the app's publisher can have one).
 *
 * The bridge has its own Ed25519 identity (relay-key.pem in the overwatch home, 0600);
 * its relay ID is derived from the public key, and every request it makes is signed.
 * The watch registers its push token with the relay for this bridge's ID and hands the
 * bridge an opaque handle; the bridge can only push to handles registered for it.
 *
 * Off with `"relay": false` in the config (e.g. if you run it all yourself over Tailscale
 * with your own APNs key, which takes precedence anyway).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";

/** The relay the published app uses (the watch only registers with this one). */
export const DEFAULT_RELAY_URL = "https://relay.agent-overwatch.workers.dev";
export const HANDLE_RE = /^[A-Za-z0-9_-]{22}$/;

export interface RelayIdentity {
  privateKey: KeyObject;
  /** Raw 32-byte Ed25519 public key. */
  publicKey: Buffer;
  /** First 128 bits of SHA-256 over the public key, base64url (22 characters). */
  bridgeId: string;
}

export function relayURL(config: Config): string | undefined {
  if (config.relay === false) return undefined;
  return (config.relay?.url ?? DEFAULT_RELAY_URL).replace(/\/+$/, "");
}

/** This bridge's relay identity, created on first use. */
export function loadRelayIdentity(home: string): RelayIdentity {
  const path = join(home, "relay-key.pem");
  if (!existsSync(path)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(path, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  const privateKey = createPrivateKey(readFileSync(path));
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  const bridgeId = createHash("sha256").update(publicKey).digest().subarray(0, 16).toString("base64url");
  return { privateKey, publicKey: Buffer.from(publicKey), bridgeId };
}

export interface RelayResult {
  status: number;
  reason?: string;
}

export class RelayClient {
  readonly url: string;
  readonly identity: RelayIdentity;
  private readonly fetchImpl: typeof fetch;

  constructor(url: string, identity: RelayIdentity, fetchImpl: typeof fetch = fetch) {
    this.url = url;
    this.identity = identity;
    this.fetchImpl = fetchImpl;
  }

  /** A request signed with the bridge's key: `${method}\n${path}\n${time}\n${hex(sha256(body))}`. */
  private async signed(method: string, path: string, body: string): Promise<RelayResult> {
    const time = String(Date.now());
    const digest = createHash("sha256").update(body).digest("hex");
    const sig = sign(null, Buffer.from(`${method}\n${path}\n${time}\n${digest}`), this.identity.privateKey);
    try {
      const res = await this.fetchImpl(`${this.url}${path}`, {
        method,
        body: body || undefined,
        headers: {
          "content-type": "application/json",
          "x-ow-key": this.identity.publicKey.toString("base64url"),
          "x-ow-time": time,
          "x-ow-sig": sig.toString("base64url"),
        },
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as { reason?: string; error?: string };
      return { status: res.status, reason: data.reason ?? data.error };
    } catch (e) {
      return { status: 0, reason: (e as Error).message };
    }
  }

  /** Confirm a handle this bridge's own watch gave it (pushes only go to claimed handles). */
  claim(handle: string): Promise<RelayResult> {
    return this.signed("POST", `/v1/push/handles/${handle}/claim`, "");
  }

  push(handle: string, payload: object, collapseId?: string): Promise<RelayResult> {
    return this.signed("POST", "/v1/push", JSON.stringify({ handle, payload, collapseId }));
  }

  removeHandle(handle: string): Promise<RelayResult> {
    return this.signed("DELETE", `/v1/push/handles/${handle}`, "");
  }
}
