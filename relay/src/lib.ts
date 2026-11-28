/** Pure helpers for the relay (no Workers APIs), so they can be tested in Node. */

const SIGNATURE_WINDOW_MS = 60_000;
const MAX_BODY = 8 * 1024;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = (data: Uint8Array | string) =>
  crypto.subtle.digest("SHA-256", typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));

/** A bridge's ID: the first 128 bits of SHA-256 over its raw Ed25519 public key. */
export async function bridgeIdFor(publicKey: Uint8Array): Promise<string> {
  return b64url(new Uint8Array(await sha256(publicKey)).slice(0, 16));
}

export async function readBody(req: Request): Promise<Uint8Array<ArrayBuffer>> {
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > MAX_BODY) throw new HttpError(413, "too large");
  return buf;
}

export function parse(body: Uint8Array): Record<string, unknown> {
  try {
    const v = JSON.parse(new TextDecoder().decode(body));
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, "expected a JSON object");
}

/**
 * Checks a bridge's signature and returns its ID. Signed text:
 * `${method}\n${path}\n${time}\n${hex(sha256(body))}`, with x-ow-key (raw public key),
 * x-ow-time (unix ms, within a minute) and x-ow-sig (Ed25519 signature), all base64url.
 */
export async function verifyBridge(req: Request, path: string, body: Uint8Array, now = Date.now()): Promise<string> {
  const keyB64 = req.headers.get("x-ow-key") ?? "";
  const time = req.headers.get("x-ow-time") ?? "";
  const sigB64 = req.headers.get("x-ow-sig") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(keyB64) || !/^\d{13}$/.test(time) || !/^[A-Za-z0-9_-]{86}$/.test(sigB64))
    throw new HttpError(401, "unsigned");
  if (Math.abs(now - Number(time)) > SIGNATURE_WINDOW_MS) throw new HttpError(401, "stale signature");
  const raw = fromB64url(keyB64);
  const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  const message = new TextEncoder().encode(`${req.method}\n${path}\n${time}\n${hex(await sha256(body))}`);
  if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, fromB64url(sigB64), message))) throw new HttpError(401, "bad signature");
  return bridgeIdFor(raw);
}

// ---- notification payloads ----------------------------------------------------

export const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);

/**
 * Rebuilds a notification from an allowlist (the shape the bridge sends), so the
 * relay can't be used to send arbitrary payloads.
 */
export function sanitizePayload(input: unknown): Record<string, unknown> {
  const p = (input && typeof input === "object" ? input : {}) as Record<string, any>;
  const aps = (p.aps && typeof p.aps === "object" ? p.aps : {}) as Record<string, any>;
  const alert = (aps.alert && typeof aps.alert === "object" ? aps.alert : {}) as Record<string, any>;
  const out: Record<string, unknown> = {
    aps: {
      alert: {
        title: str(alert.title, 120) ?? "Agent Overwatch",
        ...(str(alert.subtitle, 80) ? { subtitle: str(alert.subtitle, 80) } : {}),
        body: str(alert.body, 400) ?? "",
      },
      sound: "default",
      ...(["APPROVAL", "QUESTION", "REPLY"].includes(aps.category) ? { category: aps.category } : {}),
      // Groups a thread's notifications into one stack.
      ...(str(aps["thread-id"], 64) ? { "thread-id": str(aps["thread-id"], 64) } : {}),
      ...(aps["interruption-level"] === "time-sensitive" ? { "interruption-level": "time-sensitive" } : {}),
      ...(aps["content-available"] === 1 ? { "content-available": 1 } : {}),
    },
  };
  for (const k of ["hostID", "threadID", "inputID", "allowOptionID", "rejectOptionID"]) {
    const v = str(p[k], 128);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
