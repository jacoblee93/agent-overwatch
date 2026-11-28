/**
 * Approval rules: tool calls the bridge answers "allow once" for on its own,
 * so the watch only buzzes for the ones that matter (writes, shell commands).
 *
 *   "approvals": { "autoAllow": { "kinds": ["read", "search", "think"], "commands": ["git status", "git diff*", "pnpm test"] } }
 *
 * - kinds: ACP tool kinds (read, edit, delete, move, search, execute, think, fetch, switch_mode, other).
 * - commands: shell commands for "execute" calls. Exact match, or a prefix when
 *   the pattern ends in "*". A command containing shell metacharacters
 *   (; | & $ ` < > newline, or parentheses) never matches, so `git status; rm -rf ~`
 *   can't ride on "git status*".
 *
 * Without an `approvals` section the bridge auto-allows read, search and think.
 * Set `"autoAllow": {}` to approve everything on the watch.
 */
import type { Config } from "./config.ts";

export const DEFAULT_AUTO_ALLOW = { kinds: ["read", "search", "think"], commands: [] as string[] };

const SHELL_META = /[;&|$`<>\n\r()\\]/;

const normalize = (s: string) => s.trim().replace(/\s+/g, " ");

export function commandMatches(command: string, patterns: readonly string[]): boolean {
  if (!command || SHELL_META.test(command)) return false;
  const cmd = normalize(command);
  return patterns.some((raw) => {
    const p = normalize(raw);
    if (!p) return false;
    if (p.endsWith("*")) {
      const prefix = p.slice(0, -1);
      // "git diff*" matches "git diff" and "git diff --stat", not "git difftool".
      return prefix.endsWith(" ") ? cmd.startsWith(prefix) : cmd === prefix || cmd.startsWith(prefix + " ");
    }
    return cmd === p;
  });
}

/** The shell command an execute tool call wants to run, if we can tell. */
export function commandOf(rawInput: unknown): string | undefined {
  const ri = rawInput as { command?: unknown; cmd?: unknown } | null | undefined;
  const c = ri?.command ?? ri?.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) {
    // ["bash", "-lc", "npm test"] → the script; otherwise the argv joined.
    if (c.length === 3 && /(^|\/)(ba|z)?sh$/.test(c[0]!) && /^-l?c$/.test(c[1]!)) return c[2];
    return c.join(" ");
  }
  return undefined;
}

/** Why a tool call is auto-approved, or undefined if it needs you. */
export function autoAllowReason(config: Config, kind: string | undefined, rawInput: unknown): string | undefined {
  const rules = config.approvals?.autoAllow ?? DEFAULT_AUTO_ALLOW;
  if (kind && (rules.kinds ?? []).includes(kind)) return `${kind} tools are auto-approved`;
  const command = commandOf(rawInput);
  if (command && (kind === "execute" || kind === undefined) && commandMatches(command, rules.commands ?? []))
    return "command is auto-approved";
  return undefined;
}

/**
 * The command "Always allow" on the watch would add to `autoAllow.commands`, if
 * this call can be remembered: a shell command (not an edit or fetch), short,
 * with no shell metacharacters (so it matches exactly that command and nothing
 * chained onto it), and not already allowed.
 */
export function rememberableCommand(config: Config, kind: string | undefined, rawInput: unknown): string | undefined {
  if (kind !== "execute" && kind !== undefined) return undefined;
  const command = commandOf(rawInput);
  if (!command || SHELL_META.test(command)) return undefined;
  const cmd = normalize(command);
  if (!cmd || cmd.length > 200 || cmd.includes("*")) return undefined;
  if (autoAllowReason(config, kind, rawInput)) return undefined;
  return cmd;
}

/** `autoAllow` with `command` added (the defaults stay when there was no `approvals` section yet). */
export function withRememberedCommand(config: Config, command: string): NonNullable<Config["approvals"]> {
  const current = config.approvals?.autoAllow ?? DEFAULT_AUTO_ALLOW;
  const commands = [...(current.commands ?? [])];
  if (!commands.includes(command)) commands.push(command);
  return { ...config.approvals, autoAllow: { ...current, kinds: [...(current.kinds ?? [])], commands } };
}
