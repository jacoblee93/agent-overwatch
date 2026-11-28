/**
 * Apple Push Notification service (APNs), straight from the bridge: when an
 * agent needs you, the watch buzzes within seconds instead of on its next
 * background refresh. Uses token-based auth with your own APNs key (.p8) and
 * node's http2 — no third-party service, no dependencies.
 *
 *   "push": { "keyPath": "~/.agent-overwatch/AuthKey_ABC123DEFG.p8", "keyId": "ABC123DEFG", "teamId": "XYZ987TEAM" }
 *
 * The key never leaves this machine and is never logged or returned by the API.
 * Pushes carry only the thread title, a short summary and IDs.
 */
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RelayClient } from "./relay.ts";
import { describeQuestions } from "./questions.ts";
import type { Config } from "./config.ts";
import type { NeedsInputEvent } from "./sessions.ts";

export type ApnsEnvironment = "development" | "production";

export interface PushConfig {
  /** Path to the APNs auth key (.p8) from developer.apple.com → Keys. Keep it 0600. */
  keyPath: string;
  keyId: string;
  teamId: string;
  /** The watch app's bundle ID (default dev.agentoverwatch.watchkitapp). */
  topic?: string;
}

export const DEFAULT_TOPIC = "dev.agentoverwatch.watchkitapp";
const ORIGINS: Record<ApnsEnvironment, string> = {
  development: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

export const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

// ---- registrations ------------------------------------------------------------

export interface PushRegistration {
  /** APNs device token (hex). */
  token: string;
  environment: ApnsEnvironment;
  /** The watch's own ID for this bridge, echoed back so notification actions know which host to answer. */
  hostId: string;
  /** The paired device that registered it (mTLS); unregistered when that device is revoked. */
  deviceId?: string;
  /** The relay's handle for this token, when pushes go through the relay. */
  relayHandle?: string;
  updatedAt: number;
}

export const TOKEN_RE = /^[0-9a-f]{64,200}$/i;
export const HOST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PushRegistry {
  private readonly path: string;

  constructor(home: string) {
    this.path = join(home, "push.json");
  }

  list(): PushRegistration[] {
    if (!existsSync(this.path)) return [];
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch (e) {
      console.error(`could not read ${this.path}, so no watch gets push: ${(e as Error).message}`);
      return [];
    }
  }

  private save(all: PushRegistration[]) {
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  register(r: Omit<PushRegistration, "updatedAt">) {
    const token = r.token.toLowerCase();
    // One registration per token; a device that re-registers replaces its old one.
    const rest = this.list().filter((x) => x.token !== token && !(r.deviceId && x.deviceId === r.deviceId && x.hostId === r.hostId));
    this.save([...rest, { ...r, token, updatedAt: Date.now() }]);
  }

  remove(token: string) {
    const all = this.list();
    const rest = all.filter((x) => x.token !== token.toLowerCase());
    if (rest.length !== all.length) this.save(rest);
  }
}

// ---- APNs client --------------------------------------------------------------

export interface PushResult {
  status: number;
  reason?: string;
}

export class ApnsClient {
  private readonly key: KeyObject;
  private readonly cfg: PushConfig;
  private readonly origins: Record<ApnsEnvironment, string>;
  private sessions = new Map<string, http2.ClientHttp2Session>();
  private jwt?: { token: string; at: number };

  constructor(cfg: PushConfig, opts: { origins?: Partial<Record<ApnsEnvironment, string>>; keyPem?: string } = {}) {
    this.cfg = cfg;
    this.origins = { ...ORIGINS, ...opts.origins };
    this.key = createPrivateKey(opts.keyPem ?? readFileSync(expandHome(cfg.keyPath), "utf8"));
    if (this.key.asymmetricKeyType !== "ec") throw new Error("push.keyPath must be an APNs auth key (.p8, P-256)");
  }

  get topic() {
    return this.cfg.topic ?? DEFAULT_TOPIC;
  }

  /** ES256 provider token; Apple wants it refreshed between 20 and 60 minutes. */
  private bearer(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && now - this.jwt.at < 45 * 60) return this.jwt.token;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${b64({ alg: "ES256", kid: this.cfg.keyId })}.${b64({ iss: this.cfg.teamId, iat: now })}`;
    const sig = sign("sha256", Buffer.from(input), { key: this.key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    this.jwt = { token: `${input}.${sig}`, at: now };
    return this.jwt.token;
  }

  private session(origin: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = http2.connect(origin);
    s.on("error", () => this.sessions.delete(origin));
    s.on("close", () => this.sessions.delete(origin));
    s.unref();
    this.sessions.set(origin, s);
    return s;
  }

  send(
    token: string,
    environment: ApnsEnvironment,
    payload: object,
    opts: { collapseId?: string; pushType?: "alert" | "background"; priority?: 5 | 10 } = {},
  ): Promise<PushResult> {
    return new Promise((resolve) => {
      let req: http2.ClientHttp2Stream;
      try {
        const headers: http2.OutgoingHttpHeaders = {
          ":method": "POST",
          ":path": `/3/device/${token}`,
          authorization: `bearer ${this.bearer()}`,
          "apns-topic": this.topic,
          "apns-push-type": opts.pushType ?? "alert",
          "apns-priority": String(opts.priority ?? 10),
        };
        if (opts.collapseId) headers["apns-collapse-id"] = opts.collapseId.slice(0, 64);
        req = this.session(this.origins[environment]).request(headers);
      } catch (e) {
        resolve({ status: 0, reason: (e as Error).message });
        return;
      }
      let status = 0;
      let body = "";
      req.setTimeout(10_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on("response", (h) => (status = Number(h[":status"] ?? 0)));
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        let reason: string | undefined;
        try {
          reason = body ? (JSON.parse(body) as { reason?: string }).reason : undefined;
        } catch {}
        resolve({ status, reason });
      });
      req.on("error", (e) => resolve({ status: 0, reason: e.message }));
      req.end(JSON.stringify(payload));
    });
  }

  close() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

// ---- notifications --------------------------------------------------------------

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** The APNs payload for an event, matching the watch's local notifications (same categories and keys). */
export function payloadFor(e: NeedsInputEvent, hostId: string): { payload: object; collapseId: string } {
  const base = { hostID: hostId, threadID: e.threadId };
  // One notification stack per thread.
  const group = { "thread-id": e.threadId.slice(0, 64) };
  const input = e.input;
  if (e.kind === "question" && input) {
    return {
      collapseId: `input-${input.id}`,
      payload: {
        aps: {
          alert: { title: clip(e.threadTitle, 80), subtitle: "Has a question", body: clip(describeQuestions(input.questions ?? []), 300) },
          sound: "default",
          category: "QUESTION",
          "interruption-level": "time-sensitive",
          "content-available": 1,
          ...group,
        },
        ...base,
        inputID: input.id,
      },
    };
  }
  if (e.kind === "approval" && input) {
    const allow = input.options.find((o) => o.kind === "allow_once") ?? input.options.find((o) => o.kind.startsWith("allow"));
    const reject = input.options.find((o) => o.kind === "reject_once") ?? input.options.find((o) => !o.kind.startsWith("allow"));
    return {
      collapseId: `input-${input.id}`,
      payload: {
        aps: {
          alert: {
            title: clip(e.threadTitle, 80),
            subtitle: "Needs approval",
            body: clip([input.title, input.detail].filter(Boolean).join("\n"), 300),
          },
          sound: "default",
          category: "APPROVAL",
          "interruption-level": "time-sensitive",
          "content-available": 1,
          ...group,
        },
        ...base,
        inputID: input.id,
        allowOptionID: allow?.optionId ?? "",
        rejectOptionID: reject?.optionId ?? "",
      },
    };
  }
  const reply = e.kind === "reply";
  return {
    collapseId: `${reply ? "reply" : "error"}-${e.threadId}`,
    payload: {
      aps: {
        alert: {
          title: clip(e.threadTitle, 80),
          subtitle: reply ? "Your turn" : "Error",
          body: clip([e.message, e.summary].filter(Boolean).join("\n"), 300),
        },
        sound: "default",
        category: reply ? "REPLY" : undefined,
        "content-available": 1,
        ...group,
      },
      ...base,
    },
  };
}

/**
 * Sends each needs-you event to every registered watch. Registrations whose
 * device was revoked, or that APNs reports as dead, are dropped.
 */
export function makePushNotifier(
  config: Config,
  registry: PushRegistry,
  isDevicePaired: (deviceId: string) => boolean,
  log: (m: string) => void,
  client?: ApnsClient,
  relay?: RelayClient,
) {
  const push = config.push;
  let apns: ApnsClient | undefined = client;
  if (push && !apns) {
    try {
      apns = new ApnsClient(push);
    } catch (e) {
      log(`push: your APNs key isn't usable (${(e as Error).message})${relay ? "; using the relay" : ""}`);
    }
  }
  if (!apns && !relay) return { enabled: false, via: "off" as const, notify: (_e: NeedsInputEvent) => {} };

  /** Without our own key: through the relay, for watches that registered a relay handle. */
  const viaRelay = (r: PushRegistration, payload: object, collapseId: string) => {
    if (!r.relayHandle) return; // registered before the relay (or with an app that doesn't use it)
    relay!.push(r.relayHandle, payload, collapseId).then((res) => {
      if (res.status === 200) return log(`push via relay to …${r.token.slice(-6)}: sent (${collapseId.split("-")[0]})`);
      // The relay dropped the handle (dead token, or it was never registered there): the watch registers again on its next launch.
      if (res.status === 404) registry.remove(r.token);
      log(`push via relay to …${r.token.slice(-6)} failed: ${res.status} ${res.reason ?? ""}`.trim());
    });
  };

  const notify = (e: NeedsInputEvent) => {
    for (const r of registry.list()) {
      if (r.deviceId && !isDevicePaired(r.deviceId)) {
        registry.remove(r.token);
        if (r.relayHandle) void relay?.removeHandle(r.relayHandle);
        continue;
      }
      const { payload, collapseId } = payloadFor(e, r.hostId);
      if (!apns) {
        viaRelay(r, payload, collapseId);
        continue;
      }
      apns.send(r.token, r.environment, payload, { collapseId }).then((res) => {
        if (res.status === 200) return;
        // 410 Unregistered, or a token that belongs to the other environment / app.
        if (res.status === 410 || res.reason === "BadDeviceToken" || res.reason === "DeviceTokenNotForTopic") registry.remove(r.token);
        log(`push to …${r.token.slice(-6)} failed: ${res.status} ${res.reason ?? ""}`.trim());
      });
    }
  };
  return { enabled: true, via: apns ? ("key" as const) : ("relay" as const), notify, client: apns };
}

/** Problems with the push setup, for `overwatch doctor`. */
export function checkPushConfig(push: PushConfig): string[] {
  const problems: string[] = [];
  if (!/^[A-Z0-9]{10}$/.test(push.keyId ?? "")) problems.push("push.keyId should be the 10-character key ID");
  if (!/^[A-Z0-9]{10}$/.test(push.teamId ?? "")) problems.push("push.teamId should be your 10-character team ID");
  const path = expandHome(push.keyPath ?? "");
  if (!push.keyPath || !existsSync(path)) problems.push(`push.keyPath not found: ${push.keyPath}`);
  else {
    if ((statSync(path).mode & 0o077) !== 0) problems.push(`${push.keyPath} is readable by others; run: chmod 600 ${push.keyPath}`);
    try {
      new ApnsClient(push);
    } catch (e) {
      problems.push(`push key: ${(e as Error).message}`);
    }
  }
  return problems;
}
