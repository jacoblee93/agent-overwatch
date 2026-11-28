/**
 * Short, watch-sized summaries of what an agent did: "+12 −3" per edit, and
 * per turn "Edited 2 files (+12 −3) · ran 3 commands · read 4 files".
 */

export interface DiffStats {
  added: number;
  removed: number;
}

/**
 * Lines added and removed between two versions of a file. A multiset
 * comparison rather than a real diff: exact for pure additions/removals and
 * close enough for edits, at O(n) cost.
 */
export function diffStats(oldText: string | null | undefined, newText: string): DiffStats {
  const oldLines = oldText ? oldText.split("\n") : [];
  const newLines = newText ? newText.split("\n") : [];
  const counts = new Map<string, number>();
  for (const l of oldLines) counts.set(l, (counts.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of newLines) {
    const n = counts.get(l) ?? 0;
    if (n > 0) counts.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of counts.values()) removed += n;
  return { added, removed };
}

export const formatStats = (s: DiffStats) => `+${s.added} −${s.removed}`;

/** A completed tool call as the turn summary sees it. */
export interface ToolOutcome {
  kind?: string;
  status?: string;
  paths: string[];
  stats?: DiffStats;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Edited 2 files (+12 −3) · ran 3 commands · read 4 files", or undefined if nothing happened. */
export function summarizeTurn(tools: ToolOutcome[]): string | undefined {
  const done = tools.filter((t) => t.status !== "failed" && t.status !== "cancelled");
  const edited = new Set<string>();
  const total: DiffStats = { added: 0, removed: 0 };
  let commands = 0;
  const read = new Set<string>();
  let searches = 0;
  for (const t of done) {
    if (t.kind === "edit" || t.kind === "delete" || t.kind === "move" || t.stats) {
      t.paths.forEach((p) => edited.add(p));
      if (t.stats) {
        total.added += t.stats.added;
        total.removed += t.stats.removed;
      }
    } else if (t.kind === "execute") commands++;
    else if (t.kind === "read") t.paths.forEach((p) => read.add(p));
    else if (t.kind === "search") searches++;
  }
  const failed = tools.length - done.length;
  const parts: string[] = [];
  if (edited.size) parts.push(`Edited ${plural(edited.size, "file")} (${formatStats(total)})`);
  if (commands) parts.push(`ran ${plural(commands, "command")}`);
  if (read.size) parts.push(`read ${plural(read.size, "file")}`);
  if (searches) parts.push(plural(searches, "search", "searches"));
  if (failed) parts.push(`${failed} failed`);
  if (!parts.length) return undefined;
  const s = parts.join(" · ");
  return s[0]!.toUpperCase() + s.slice(1);
}
