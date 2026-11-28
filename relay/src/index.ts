/**
 * Agent Overwatch relay (Cloudflare Worker + Durable Objects).
 *
 * Phase 1: Apple push for self-hosted bridges, so people using the published app
 * don't need an APNs key of their own (only the app's publisher can have one).
 *
 *   watch  ── GET  /v1/attest/challenge, then POST /v1/attest {keyId, challenge, attestation}
 *             (once: App Attest proves it's the genuine app, and the relay keeps its key)
 *   watch  ── POST /v1/push/handles {bridgeId, token, environment, keyId} + assertion ──▶ relay → {handle} (pending)
 *   watch  ── gives the handle to its bridge over their own encrypted connection
 *   bridge ── POST /v1/push/handles/:handle/claim  (signed) ──▶ relay          (claimed)
 *   bridge ── POST /v1/push {handle, payload}       (signed) ──▶ relay ──▶ APNs
 *
 * Bridges sign with their Ed25519 key; a bridge's ID is a hash of its public key, and
 * its handles live in its own Durable Object, so it can only reach its own watches.
 * Only claimed handles get pushes, and junk registrations can't displace them. A push
 * token can be claimed by at most MAX_BRIDGES_PER_TOKEN bridges (a per-token object).
 * Each signed request works once. Pending handles expire after 10 minutes, unused ones
 * after 90 days. Every request is rate-limited per IP and globally before any work;
 * signed requests also per bridge, pushes per day. Nothing logs tokens or contents.
 */
import { DurableObject } from "cloudflare:workers";
import { fromB64, verifyAssertion, verifyAttestation } from "./attest.ts";
import { b64url, fromB64url, HttpError, json, parse, readBody, sanitizePayload, str, verifyBridge } from "./lib.ts";

interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  BRIDGES: DurableObjectNamespace<BridgeObject>;
  TOKENS: DurableObjectNamespace<TokenObject>;
  /** One per App Attest key (named by its ID), and one per outstanding attestation challenge. */
  ATTEST_KEYS: DurableObjectNamespace<AttestKeyObject>;
  CHALLENGES: DurableObjectNamespace<ChallengeObject>;
  /** Every request, before any work: per IP, and a ceiling across everyone. */
  IP_LIMIT: RateLimit;
  GLOBAL_LIMIT: RateLimit;
  /** Per bridge (pushes, claims, removals) and per IP (registrations). */
  PUSH_LIMIT: RateLimit;
  REGISTER_LIMIT: RateLimit;
  /** The APNs auth key (.p8 contents), its key ID and the team ID: Worker secrets. */
  APNS_KEY: string;
  APNS_KEY_ID: string;
  APNS_TEAM_ID: string;
  /** The watch app's bundle ID. */
  APNS_TOPIC: string;
}

type Environment = "production" | "development";
interface Handle {
  token: string;
  environment: Environment;
  at: number;
  /** Confirmed by the bridge (it got the handle from its watch over their own connection). Only claimed handles get pushes. */
  claimed?: boolean;
  lastUsed?: number;
}
export type Result = { status: number; reason?: string };

const MAX_PENDING = 20;
const MAX_CLAIMED = 20;
/** One push token (one watch) can be claimed by at most this many bridges at once. */
const MAX_BRIDGES_PER_TOKEN = 5;
const DAILY_PUSH_CAP = 2000;
const PENDING_TTL_MS = 10 * 60_000;
const UNUSED_TTL_MS = 90 * 24 * 3600_000;
/** Seen signatures are kept a little longer than they're valid (60 s). */
const REPLAY_TTL_MS = 3 * 60_000;
const DAY_MS = 24 * 3600_000;

const CHALLENGE_TTL_MS = 5 * 60_000;
/** Attested keys are forgotten after a year unused; the app then attests a new one. */
const KEY_TTL_MS = 365 * DAY_MS;

const BRIDGE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const KEY_ID_RE = /^[A-Za-z0-9+/]{43}=$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const HANDLE_RE = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_RE = /^[0-9a-f]{64,200}$/;

const sha256hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

// ---- APNs ---------------------------------------------------------------------

let jwtCache: { token: string; at: number; keyId: string } | undefined;

async function providerToken(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (jwtCache && jwtCache.keyId === env.APNS_KEY_ID && now - jwtCache.at < 45 * 60) return jwtCache.token;
  const der = fromB64url(
    env.APNS_KEY.replace(/-----[^-]+-----/g, "")
      .replace(/\s+/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, ""),
  );
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = (o: object) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${enc({ alg: "ES256", kid: env.APNS_KEY_ID })}.${enc({ iss: env.APNS_TEAM_ID, iat: now })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input));
  jwtCache = { token: `${input}.${b64url(sig)}`, at: now, keyId: env.APNS_KEY_ID };
  return jwtCache.token;
}

async function sendApns(env: Env, h: Handle, payload: object, collapseId?: string): Promise<{ status: number; reason?: string }> {
  const origin = h.environment === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
  const res = await fetch(`${origin}/3/device/${h.token}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${await providerToken(env)}`,
      "apns-topic": env.APNS_TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      ...(collapseId ? { "apns-collapse-id": collapseId } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (res.ok) return { status: res.status };
  const reason = ((await res.json().catch(() => ({}))) as { reason?: string }).reason;
  return { status: res.status, reason };
}

// ---- App Attest ---------------------------------------------------------------

/** One per attestation challenge (named by it): issued, then used at most once within 5 minutes. */
export class ChallengeObject extends DurableObject<Env> {
  async issue(): Promise<void> {
    await this.ctx.storage.put("at", Date.now());
    await this.ctx.storage.setAlarm(Date.now() + CHALLENGE_TTL_MS);
  }

  async use(): Promise<boolean> {
    const at = await this.ctx.storage.get<number>("at");
    await this.ctx.storage.deleteAll();
    return at !== undefined && Date.now() - at < CHALLENGE_TTL_MS;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

/** One per attested key (named by its key ID): its public key and the last assertion counter. */
export class AttestKeyObject extends DurableObject<Env> {
  /** Keeps a newly attested key. A key ID is only ever attested once. */
  async store(publicKey: Uint8Array): Promise<boolean> {
    if (await this.ctx.storage.get("key")) return false;
    await this.ctx.storage.put({ key: publicKey, counter: 0, used: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + KEY_TTL_MS);
    return true;
  }

  async publicKey(): Promise<Uint8Array | undefined> {
    return this.ctx.storage.get<Uint8Array>("key");
  }

  /** Accepts an assertion's counter if it's higher than any before it (so each assertion works once). */
  async advance(counter: number): Promise<boolean> {
    const last = await this.ctx.storage.get<number>("counter");
    if (last === undefined || counter <= last) return false;
    await this.ctx.storage.put({ counter, used: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + KEY_TTL_MS);
    return true;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

// ---- per-token state ------------------------------------------------------------

/** One per push token (named by its hash): which bridges hold it, so one watch can't be claimed by unlimited bridges. */
export class TokenObject extends DurableObject<Env> {
  async claim(bridgeId: string): Promise<boolean> {
    const now = Date.now();
    const held = ((await this.ctx.storage.get<Array<{ bridgeId: string; at: number }>>("b")) ?? []).filter(
      (b) => now - b.at < UNUSED_TTL_MS,
    );
    const mine = held.find((b) => b.bridgeId === bridgeId);
    if (mine) mine.at = now;
    else if (held.length >= MAX_BRIDGES_PER_TOKEN) return false;
    else held.push({ bridgeId, at: now });
    await this.ctx.storage.put("b", held);
    return true;
  }

  async release(bridgeId: string): Promise<void> {
    const held = ((await this.ctx.storage.get<Array<{ bridgeId: string; at: number }>>("b")) ?? []).filter((b) => b.bridgeId !== bridgeId);
    if (held.length) await this.ctx.storage.put("b", held);
    else await this.ctx.storage.deleteAll();
  }
}

// ---- per-bridge state -----------------------------------------------------------

/**
 * One per bridge: its push handles, daily push count and recently seen signatures.
 * Handles start pending (anyone can register one); the bridge claims the ones its own
 * watches gave it, and only claimed handles get pushes or count against its claimed slots.
 */
export class BridgeObject extends DurableObject<Env> {
  private tokens(h: Handle) {
    return sha256hex(`${h.environment}:${h.token}`).then((id) => this.env.TOKENS.get(this.env.TOKENS.idFromName(id)));
  }

  /** Each signed request works once (within its 60 s window). */
  private async replayed(sig: string): Promise<boolean> {
    const key = `s:${sig}`;
    if (await this.ctx.storage.get(key)) return true;
    await this.ctx.storage.put(key, Date.now());
    return false;
  }

  private async ensureCleanup() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
  }

  /** Drops expired pending handles, handles unused for 90 days, old signatures and day counters. */
  private async cleanUp(bridgeId?: string) {
    const now = Date.now();
    for (const [k, h] of await this.ctx.storage.list<Handle>({ prefix: "h:" })) {
      const expired = h.claimed ? now - (h.lastUsed ?? h.at) > UNUSED_TTL_MS : now - h.at > PENDING_TTL_MS;
      if (!expired) continue;
      await this.ctx.storage.delete(k);
      if (h.claimed && bridgeId) await (await this.tokens(h)).release(bridgeId);
    }
    for (const [k, at] of await this.ctx.storage.list<number>({ prefix: "s:" }))
      if (now - at > REPLAY_TTL_MS) await this.ctx.storage.delete(k);
    for (const k of (await this.ctx.storage.list({ prefix: "d:" })).keys())
      if (k < `d:${new Date(now - 2 * DAY_MS).toISOString().slice(0, 10)}`) await this.ctx.storage.delete(k);
  }

  async alarm() {
    const bridgeId = await this.ctx.storage.get<string>("id");
    await this.cleanUp(bridgeId);
    const left = await this.ctx.storage.list({ prefix: "h:", limit: 1 });
    if (left.size) await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    else await this.ctx.storage.deleteAll(); // nothing left: no state kept
  }

  /** A pending handle for a watch's token (the same one again if it's already here). Anyone can call this. */
  async registerHandle(bridgeId: string, token: string, environment: Environment): Promise<string> {
    await this.cleanUp(bridgeId);
    const all = [...(await this.ctx.storage.list<Handle>({ prefix: "h:" }))];
    const same = all.find(([, h]) => h.token === token && h.environment === environment);
    if (same) return same[0].slice(2);
    // Junk registrations can only push out other pending ones, never a claimed handle.
    const pending = all.filter(([, h]) => !h.claimed).sort((a, b) => a[1].at - b[1].at);
    for (const [k] of pending.slice(0, Math.max(0, pending.length - MAX_PENDING + 1))) await this.ctx.storage.delete(k);
    const handle = b64url(crypto.getRandomValues(new Uint8Array(16)));
    await this.ctx.storage.put(`h:${handle}`, { token, environment, at: Date.now() } satisfies Handle);
    await this.ctx.storage.put("id", bridgeId);
    await this.ensureCleanup();
    return handle;
  }

  /** The bridge confirms a handle its own watch gave it. */
  async claim(bridgeId: string, handle: string, sig: string): Promise<Result> {
    if (await this.replayed(sig)) return { status: 409, reason: "Replayed" };
    const key = `h:${handle}`;
    const h = await this.ctx.storage.get<Handle>(key);
    if (!h) return { status: 404, reason: "UnknownHandle" };
    if (!(await (await this.tokens(h)).claim(bridgeId))) return { status: 409, reason: "TooManyHosts" };
    if (!h.claimed) {
      const claimed = [...(await this.ctx.storage.list<Handle>({ prefix: "h:" }))]
        .filter(([, x]) => x.claimed)
        .sort((a, b) => (a[1].lastUsed ?? a[1].at) - (b[1].lastUsed ?? b[1].at));
      for (const [k, old] of claimed.slice(0, Math.max(0, claimed.length - MAX_CLAIMED + 1))) {
        await this.ctx.storage.delete(k);
        await (await this.tokens(old)).release(bridgeId);
      }
    }
    await this.ctx.storage.put(key, { ...h, claimed: true, lastUsed: Date.now() } satisfies Handle);
    await this.ctx.storage.put("id", bridgeId);
    await this.ensureCleanup();
    return { status: 200 };
  }

  async removeHandle(bridgeId: string, handle: string, sig: string): Promise<Result> {
    if (await this.replayed(sig)) return { status: 409, reason: "Replayed" };
    const h = await this.ctx.storage.get<Handle>(`h:${handle}`);
    if (h) {
      await this.ctx.storage.delete(`h:${handle}`);
      if (h.claimed) await (await this.tokens(h)).release(bridgeId);
    }
    return { status: 200 };
  }

  async push(bridgeId: string, handle: string, sig: string, payload: object, collapseId?: string): Promise<Result> {
    if (await this.replayed(sig)) return { status: 409, reason: "Replayed" };
    const key = `h:${handle}`;
    const h = await this.ctx.storage.get<Handle>(key);
    if (!h?.claimed) return { status: 404, reason: "UnknownHandle" };
    const day = `d:${new Date().toISOString().slice(0, 10)}`;
    const count = (await this.ctx.storage.get<number>(day)) ?? 0;
    if (count >= DAILY_PUSH_CAP) return { status: 429, reason: "DailyCap" };
    await this.ctx.storage.put(day, count + 1);
    const res = await sendApns(this.env, h, payload, collapseId);
    if (res.status === 410 || res.reason === "BadDeviceToken" || res.reason === "DeviceTokenNotForTopic") {
      // Dead or mismatched token: forget it, so the bridge's watch registers again.
      await this.ctx.storage.delete(key);
      await (await this.tokens(h)).release(bridgeId);
    } else {
      await this.ctx.storage.put(key, { ...h, lastUsed: Date.now() } satisfies Handle);
    }
    return res;
  }
}

// ---- routes -------------------------------------------------------------------

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  // Before anything else: per IP, and a ceiling for everyone (so floods, even of bad signatures, stay cheap).
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  if (!(await env.IP_LIMIT.limit({ key: `ip:${ip}` })).success) throw new HttpError(429, "slow down");
  if (!(await env.GLOBAL_LIMIT.limit({ key: "all" })).success) throw new HttpError(503, "busy");

  if (path === "/" && req.method === "GET") return json({ service: "agent-overwatch-relay", version: 2 });

  const bridge = (id: string) => env.BRIDGES.get(env.BRIDGES.idFromName(id));
  const reply = (r: Result) => json(r, r.status === 200 ? 200 : [404, 409, 429].includes(r.status) ? r.status : 502);

  const appId = `${env.APNS_TEAM_ID}.${env.APNS_TOPIC}`;
  const attestKey = (keyId: string) => env.ATTEST_KEYS.get(env.ATTEST_KEYS.idFromName(keyId));
  const challengeObject = (c: string) => env.CHALLENGES.get(env.CHALLENGES.idFromName(c));
  const registrationLimit = async () => {
    if (!(await env.REGISTER_LIMIT.limit({ key: `ip:${ip}` })).success) throw new HttpError(429, "slow down");
  };

  // App Attest, step 1: a one-time challenge for the app's attestation.
  if (path === "/v1/attest/challenge" && req.method === "GET") {
    await registrationLimit();
    const challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await challengeObject(challenge).issue();
    return json({ challenge });
  }

  // App Attest, step 2: Apple vouches for the app's key; the relay keeps it for checking assertions.
  if (path === "/v1/attest" && req.method === "POST") {
    await registrationLimit();
    const body = parse(await readBody(req));
    const keyId = String(body.keyId ?? "");
    const challenge = String(body.challenge ?? "");
    if (!KEY_ID_RE.test(keyId)) throw new HttpError(400, "bad keyId");
    if (!CHALLENGE_RE.test(challenge) || typeof body.attestation !== "string") throw new HttpError(400, "bad attestation");
    if (!(await challengeObject(challenge).use())) throw new HttpError(400, "unknown or expired challenge");
    const publicKey = await verifyAttestation(keyId, new TextEncoder().encode(challenge), fromB64(body.attestation), { appId });
    if (!(await attestKey(keyId).store(publicKey))) throw new HttpError(409, "key already attested");
    return json({ ok: true });
  }

  // The watch registers its push token for one bridge and gets back a (pending) handle to give that bridge.
  // It must come from the genuine app: an App Attest assertion over the exact body (x-ow-assertion).
  if (path === "/v1/push/handles" && req.method === "POST") {
    await registrationLimit();
    const raw = await readBody(req);
    const body = parse(raw);
    const bridgeId = String(body.bridgeId ?? "");
    const token = String(body.token ?? "").toLowerCase();
    const environment = body.environment;
    const keyId = String(body.keyId ?? "");
    if (!BRIDGE_ID_RE.test(bridgeId)) throw new HttpError(400, "bad bridgeId");
    if (!TOKEN_RE.test(token)) throw new HttpError(400, "bad token");
    if (environment !== "production" && environment !== "development") throw new HttpError(400, "bad environment");
    if (!KEY_ID_RE.test(keyId)) throw new HttpError(400, "bad keyId");
    const key = attestKey(keyId);
    const publicKey = await key.publicKey();
    // The app attests a new key when it sees this (its key is unknown here, or was forgotten).
    if (!publicKey) return json({ error: "unattested", reason: "Unattested" }, 401);
    const counter = await verifyAssertion(publicKey, raw, fromB64(req.headers.get("x-ow-assertion") ?? ""), appId);
    if (!(await key.advance(counter))) throw new HttpError(401, "replayed assertion");
    return json({ handle: await bridge(bridgeId).registerHandle(bridgeId, token, environment) });
  }

  // Everything else is a bridge, signed. Its rate limit applies once we know which bridge it is.
  const signedBy = async (raw: Uint8Array<ArrayBuffer>) => {
    const id = await verifyBridge(req, path, raw);
    if (!(await env.PUSH_LIMIT.limit({ key: `bridge:${id}` })).success) throw new HttpError(429, "slow down");
    return id;
  };
  const sig = () => req.headers.get("x-ow-sig") ?? "";

  // The bridge claims a handle its watch gave it.
  const claim = /^\/v1\/push\/handles\/([A-Za-z0-9_-]{22})\/claim$/.exec(path);
  if (claim && req.method === "POST") {
    const bridgeId = await signedBy(await readBody(req));
    return reply(await bridge(bridgeId).claim(bridgeId, claim[1]!, sig()));
  }

  // A bridge sends a notification to one of its claimed handles.
  if (path === "/v1/push" && req.method === "POST") {
    const raw = await readBody(req);
    const bridgeId = await signedBy(raw);
    const body = parse(raw);
    const handle = String(body.handle ?? "");
    if (!HANDLE_RE.test(handle)) throw new HttpError(400, "bad handle");
    return reply(await bridge(bridgeId).push(bridgeId, handle, sig(), sanitizePayload(body.payload), str(body.collapseId, 64)));
  }

  // A bridge forgets a handle (its watch was removed or revoked).
  const del = /^\/v1\/push\/handles\/([A-Za-z0-9_-]{22})$/.exec(path);
  if (del && req.method === "DELETE") {
    const bridgeId = await signedBy(await readBody(req));
    return reply(await bridge(bridgeId).removeHandle(bridgeId, del[1]!, sig()));
  }

  throw new HttpError(404, "not found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error("relay error", (e as Error).name); // no details: they could include request data
      return json({ error: "internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
