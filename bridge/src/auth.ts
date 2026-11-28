import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { overwatchHome } from "./config.ts";

function digest(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

/** Constant-time comparison of a presented bearer token against the configured one. */
export function tokenMatches(presented: string | null | undefined, expected: string): boolean {
  if (!presented) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

export function bearerFrom(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1] ?? null;
}

// ---- Pairing codes -----------------------------------------------------------
// The watch makes up a 12-digit code and shows it; you type it into
// `overwatch pair`, which writes it, short-lived and single-use, to
// ~/.agent-overwatch/pairing.json (0600). The code never crosses the network:
// both sides prove they know it with HMACs bound to the TLS certificate the
// watch actually saw (see pairing.ts). 12 digits (~40 bits) keeps a
// man-in-the-middle from brute-forcing it within a pairing request's lifetime.

export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_CODE_DIGITS = 12;
export const MAX_PAIRING_ATTEMPTS = 5;

interface PairingFile {
  code: string;
  expiresAt: number;
}

function pairingPath() {
  return join(overwatchHome(), "pairing.json");
}

/** Normalize what was typed ("1234 5678-9012") to 12 digits, or undefined if it isn't a code. */
export function parsePairingCode(typed: string): string | undefined {
  const digits = typed.replace(/[\s-]/g, "");
  return new RegExp(`^\\d{${PAIRING_CODE_DIGITS}}$`).test(digits) ? digits : undefined;
}

/** Arm pairing with the code shown on the watch. */
export function setPairingCode(code: string): { code: string; expiresAt: Date } {
  if (!parsePairingCode(code)) throw new Error(`a pairing code is ${PAIRING_CODE_DIGITS} digits`);
  const file: PairingFile = { code, expiresAt: Date.now() + PAIRING_TTL_MS };
  writeFileSync(pairingPath(), JSON.stringify(file), { mode: 0o600 });
  return { code, expiresAt: new Date(file.expiresAt) };
}

export function formatPairingCode(code: string): string {
  return code.replace(/(\d{4})(?=\d)/g, "$1 ");
}

export type ActiveCode = { ok: true; code: string } | { ok: false; reason: "no_code" | "expired" };

export function activePairingCode(): ActiveCode {
  const path = pairingPath();
  if (!existsSync(path)) return { ok: false, reason: "no_code" };
  try {
    const file = JSON.parse(readFileSync(path, "utf8")) as PairingFile;
    if (Date.now() > file.expiresAt) {
      rmSync(path, { force: true });
      return { ok: false, reason: "expired" };
    }
    if (!/^\d+$/.test(file.code)) throw new Error("bad code");
    return { ok: true, code: file.code };
  } catch {
    rmSync(path, { force: true });
    return { ok: false, reason: "no_code" };
  }
}

export function consumePairingCode() {
  rmSync(pairingPath(), { force: true });
}
