import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Paired devices. Each gets its own bearer token (stored only as a SHA-256
 * hash) alongside its client certificate, so a lost watch can be revoked
 * without re-pairing the others.
 */
export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  certFingerprint: string;
  createdAt: number;
  lastSeenAt?: number;
}

const hash = (s: string) => createHash("sha256").update(s, "utf8").digest();

export class DeviceRegistry {
  private cache: Device[] = [];
  private mtime = -1;
  /** Per device: when we last wrote its lastSeenAt (writes are throttled to one a minute). */
  private lastTouchWrite = new Map<string, number>();

  private readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  private get path() {
    return join(this.home, "devices.json");
  }

  list(): Device[] {
    const path = this.path;
    if (!existsSync(path)) return (this.cache = []);
    const m = statSync(path).mtimeMs;
    if (m !== this.mtime) {
      try {
        this.cache = JSON.parse(readFileSync(path, "utf8"));
      } catch (e) {
        // Every paired watch is locked out until it's fixed: say so loudly.
        console.error(`could not read ${path}, so no watch can connect: ${(e as Error).message}`);
        this.cache = [];
      }
      this.mtime = m;
    }
    return this.cache;
  }

  /** The device paired since `before` was taken. Not a matter of counting: a re-pair replaces one. */
  added(before: ReadonlySet<string>): Device | undefined {
    return this.list().findLast((d) => !before.has(d.id));
  }

  private save(devices: Device[]) {
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(devices, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
    this.cache = devices;
    this.mtime = statSync(this.path).mtimeMs;
  }

  /** Register a device and return its new bearer token (shown exactly once). */
  add(name: string, certFingerprint: string): { device: Device; token: string } {
    const token = randomBytes(32).toString("base64url");
    const device: Device = {
      id: randomUUID(),
      name,
      tokenHash: hash(token).toString("hex"),
      certFingerprint,
      createdAt: Date.now(),
    };
    this.save([...this.list(), device]);
    return { device, token };
  }

  /** Constant-time lookup of the device that owns `token`. */
  findByToken(token: string | null | undefined): Device | undefined {
    if (!token) return undefined;
    const presented = hash(token);
    let match: Device | undefined;
    for (const d of this.list()) {
      const stored = Buffer.from(d.tokenHash, "hex");
      if (stored.length === presented.length && timingSafeEqual(stored, presented)) match = d;
    }
    if (match && Date.now() - (this.lastTouchWrite.get(match.id) ?? 0) > 60_000) {
      this.lastTouchWrite.set(match.id, Date.now());
      match.lastSeenAt = Date.now();
      this.save(this.list().map((d) => (d.id === match!.id ? { ...d, lastSeenAt: match!.lastSeenAt } : d)));
    }
    return match;
  }

  /** Revoke by full id or a unique id prefix. Returns the removed device. */
  revoke(idOrPrefix: string): Device | undefined {
    const all = this.list();
    const hits = all.filter((d) => d.id === idOrPrefix || d.id.startsWith(idOrPrefix));
    if (hits.length !== 1) return undefined;
    this.save(all.filter((d) => d.id !== hits[0]!.id));
    return hits[0];
  }
}
