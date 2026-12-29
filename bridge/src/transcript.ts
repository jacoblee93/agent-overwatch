/**
 * A thread's transcript: what the watch shows, built from the agent's updates.
 * Plain functions over the persisted array, so threads.json stays plain data.
 */
import { randomUUID } from "node:crypto";
import { contentToText, type ToolCallFields } from "./acp/types.ts";
import { type DiffStats, diffStats, formatStats, summarizeTurn } from "./summaries.ts";

export type TranscriptKind = "user" | "agent" | "thought" | "tool" | "plan" | "system" | "summary";

export interface TranscriptItem {
  id: string;
  kind: TranscriptKind;
  text: string;
  title?: string;
  status?: string;
  toolKind?: string;
  /** Edits: lines added/removed, and the files touched. */
  stats?: DiffStats;
  paths?: string[];
  at: number;
}

/** What a transcript needs from its thread. */
export interface HasTranscript {
  transcript: TranscriptItem[];
  /** Tool calls made in the current turn, for its summary. */
  turnToolIds?: string[];
  /** How many of the latest items to keep, if not MAX_TRANSCRIPT_ITEMS. */
  maxItems?: number;
}

export const MAX_TRANSCRIPT_ITEMS = 400;
/** For a history being read: far more than a transcript, so that it overlaps with what's here however much was added elsewhere. */
export const MAX_HISTORY_ITEMS = 20_000;
const MAX_ITEM_TEXT = 20_000;

export function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function push(t: HasTranscript, item: Omit<TranscriptItem, "id" | "at">) {
  t.transcript.push({ ...item, text: clip(item.text, MAX_ITEM_TEXT), id: randomUUID(), at: Date.now() });
  trim(t);
}

function trim(t: HasTranscript) {
  const max = t.maxItems ?? MAX_TRANSCRIPT_ITEMS;
  if (t.transcript.length > max) t.transcript.splice(0, t.transcript.length - max);
}

/** Streamed text: extends the last item of the same kind, or starts a new one. */
export function appendChunk(t: HasTranscript, kind: TranscriptKind, text: string) {
  if (!text) return;
  const last = t.transcript.at(-1);
  if (last && last.kind === kind) {
    last.text = clip(last.text + text, MAX_ITEM_TEXT);
    last.at = Date.now();
  } else {
    push(t, { kind, text });
  }
}

/** The plan replaces the previous one if nothing came in between. */
export function setPlan(t: HasTranscript, entries: Array<{ content: string; status: string }>) {
  const text = entries.map((e) => `${e.status === "completed" ? "✓" : e.status === "in_progress" ? "▸" : "○"} ${e.content}`).join("\n");
  const last = t.transcript.at(-1);
  if (last?.kind === "plan") {
    last.text = text;
    last.at = Date.now();
  } else {
    push(t, { kind: "plan", text, title: "Plan" });
  }
}

/** A tool call or an update to one. Returns its transcript item. */
export function upsertTool(t: HasTranscript, tc: ToolCallFields): TranscriptItem {
  const id = `tool:${tc.toolCallId}`;
  let item = t.transcript.find((i) => i.id === id);
  if (!item) {
    item = { id, kind: "tool", text: "", title: tc.title ?? "Tool call", status: tc.status ?? "pending", at: Date.now() };
    t.transcript.push(item);
    trim(t);
  }
  if (t.turnToolIds && !t.turnToolIds.includes(id)) t.turnToolIds.push(id);
  const diffs = (tc.content ?? []).filter((c) => c.type === "diff");
  if (diffs.length) {
    const stats = { added: 0, removed: 0 };
    for (const d of diffs) {
      const s = diffStats(d.oldText, d.newText);
      stats.added += s.added;
      stats.removed += s.removed;
    }
    item.stats = stats;
    item.paths = [...new Set(diffs.map((d) => d.path))];
  } else if (tc.locations?.length) {
    item.paths = [...new Set(tc.locations.map((l) => l.path))];
  }
  if (tc.title) item.title = clip(tc.title, 200);
  if (tc.status) item.status = tc.status;
  if (tc.kind) item.toolKind = tc.kind;
  const detail = describeToolCall(tc);
  if (detail) item.text = clip(detail, 2000);
  item.at = Date.now();
  return item;
}

/** What was said and done, however it's split up: agents may leave thoughts and plans out of a replay, which joins the text around them. */
function said(items: TranscriptItem[]): string {
  return items
    .map((i) => {
      if (i.kind === "tool") return `[${i.id} ${i.status}]`;
      if (i.kind === "user") return `[user ${i.text}]`;
      return i.kind === "agent" ? i.text : "";
    })
    .join("")
    .replace(/\s+/g, "");
}

const key = (i: TranscriptItem) => (i.kind === "tool" ? i.id : `${i.kind} ${i.text.trim()}`);

/** Whether two transcripts have anything in common, so that they can be lined up. */
export function overlaps(a: TranscriptItem[], b: TranscriptItem[]): boolean {
  const keys = new Set(a.map(key));
  return b.some((i) => keys.has(key(i)));
}

/**
 * Which local item each replayed one is (-1: none), as the longest run of matches in order: a long
 * history repeats itself ("Continue"), so the first item that looks the same may not be the one.
 */
function lineUp(local: TranscriptItem[], replay: TranscriptItem[]): number[] {
  const a = local.map(key);
  const b = replay.map(key);
  const width = b.length + 1;
  // best[i * width + j]: the most matches between local from i on and the replay from j on.
  const best = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const at = i * width + j;
      best[at] = a[i] === b[j] ? best[at + width + 1]! + 1 : Math.max(best[at + width]!, best[at + 1]!);
    }
  }
  const out = b.map(() => -1);
  let i = 0;
  let j = 0;
  // Only the end of a long thread is kept, so it starts as late in the replay as it can.
  if (a.length >= MAX_TRANSCRIPT_ITEMS) while (j < b.length && best[j + 1] === best[0]) j++;
  while (i < a.length && j < b.length) {
    const at = i * width + j;
    if (a[i] === b[j]) out[j++] = i++;
    else if (best[at + width]! >= best[at + 1]!) i++;
    else j++;
  }
  return out;
}

/**
 * The transcript brought up to date with the history the agent replays (all of it, so that they
 * overlap), for a session that may have been continued elsewhere. The replay wins, but what it
 * doesn't have stays: notes and summaries, anything older than where they first match, and the
 * ids of rows already on the watch. Undefined if there's nothing new, or the replay hasn't caught
 * up with your last message (unless `lastMayBeMissing`: that message may never have reached the agent).
 */
export function mergeReplay(local: TranscriptItem[], replay: TranscriptItem[], lastMayBeMissing = false): TranscriptItem[] | undefined {
  const matches = lineUp(local, replay);
  const first = matches.findIndex((at) => at >= 0);
  if (first < 0) return undefined;
  const out = local.slice(0, matches[first]);
  let next = out.length; // the first local item not dealt with yet
  let lastUser = -1;
  const keepOwn = (end: number) => {
    out.push(...local.slice(next, end).filter((i) => i.kind === "system" || i.kind === "summary" || i.kind === "user"));
    next = Math.max(next, end);
  };
  for (let r = first; r < replay.length; r++) {
    const item = replay[r]!;
    const at = matches[r]!;
    if (at < 0) {
      // A new message comes after everything here that isn't matched further on.
      if (item.kind === "user") keepOwn(matches.slice(r).find((m) => m >= 0) ?? local.length);
      out.push(item);
      continue;
    }
    keepOwn(at);
    const mine = local[at]!;
    if (item.kind === "user") lastUser = at;
    out.push({ ...item, id: mine.id, at: mine.at });
    next = at + 1;
    // Notes right after it stay right after it.
    let end = next;
    while (local[end]?.kind === "system" || local[end]?.kind === "summary") end++;
    keepOwn(end);
  }
  keepOwn(local.length);
  if (said(out) === said(local)) return undefined;
  if (!lastMayBeMissing && lastUser !== local.findLastIndex((i) => i.kind === "user")) return undefined;
  return out.slice(-MAX_TRANSCRIPT_ITEMS);
}

export function toolItem(t: HasTranscript, toolCallId: string): TranscriptItem | undefined {
  return t.transcript.find((i) => i.id === `tool:${toolCallId}`);
}

/** Tool calls still running are marked cancelled (the turn was stopped). */
export function cancelRunningTools(t: HasTranscript) {
  for (const item of t.transcript) {
    if (item.kind === "tool" && (item.status === "pending" || item.status === "in_progress")) item.status = "cancelled";
  }
}

/** "Edited 2 files (+12 −3) · ran 3 commands" for the turn that just ended; starts the next one empty. */
export function endTurn(t: HasTranscript): string | undefined {
  const ids = new Set(t.turnToolIds ?? []);
  t.turnToolIds = [];
  const tools = t.transcript.filter((i) => i.kind === "tool" && ids.has(i.id));
  return summarizeTurn(tools.map((i) => ({ kind: i.toolKind, status: i.status, paths: i.paths ?? [], stats: i.stats })));
}

export function lastAgentText(t: HasTranscript): string {
  for (let i = t.transcript.length - 1; i >= 0; i--) {
    const item = t.transcript[i]!;
    if (item.kind === "agent" && item.text.trim()) return item.text.trim();
  }
  return "";
}

/** The last turn's summary, if no newer message from you has started another turn. */
export function latestTurnSummary(t: HasTranscript): string | undefined {
  for (let i = t.transcript.length - 1; i >= 0; i--) {
    const item = t.transcript[i]!;
    if (item.kind === "summary") return item.text;
    if (item.kind === "user") return undefined;
  }
  return undefined;
}

/** The one-line preview in thread lists: the last message, or the last tool call. */
export function preview(t: HasTranscript): string {
  const last = [...t.transcript].reverse().find((i) => i.kind === "agent" || i.kind === "user" || i.kind === "tool");
  const text = last ? (last.kind === "tool" ? `⚙︎ ${last.title ?? ""}` : last.text) : "";
  return clip(text.replace(/\s+/g, " ").trim(), 160);
}

/** The transcript as text (no thoughts), e.g. for finding links. */
export function plainText(t: HasTranscript): string {
  return t.transcript
    .filter((i) => i.kind !== "thought")
    .map((i) => i.text)
    .join("\n");
}

/** Human-readable one-liner for what a tool call is about to do / did. */
export function describeToolCall(tc: ToolCallFields): string | undefined {
  const parts: string[] = [];
  for (const c of tc.content ?? []) {
    if (c.type === "diff") {
      parts.push(`${c.path.split("/").pop()} ${formatStats(diffStats(c.oldText, c.newText))}`);
    } else if (c.type === "content") {
      const text = contentToText(c.content).trim();
      if (text) parts.push(text);
    } else if (c.type === "terminal") {
      parts.push("[terminal output]");
    }
  }
  if (!parts.length && tc.rawInput !== undefined && tc.rawInput !== null) {
    const ri = tc.rawInput as Record<string, unknown>;
    const cmd = typeof ri?.command === "string" ? ri.command : undefined;
    parts.push(cmd ?? clip(JSON.stringify(tc.rawInput), 600));
  }
  if (!parts.length && tc.locations?.length) parts.push(tc.locations.map((l) => l.path).join(", "));
  return parts.length ? clip(parts.join("\n"), 2000) : undefined;
}

/** A GitHub PR or Linear issue a thread is about (from its prompt) or produced (mentioned in its transcript). */
export interface ThreadLink {
  kind: "github_pr" | "linear_issue";
  /** "owner/repo#123" or "ENG-123" */
  id: string;
  url: string;
}

const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,9})/g;
const LINEAR_URL = /https:\/\/linear\.app\/[A-Za-z0-9_-]{1,64}\/issue\/([A-Z][A-Z0-9]{0,9}-\d{1,7})(?:\/[A-Za-z0-9-]*)?/g;

/** GitHub PR and Linear issue links mentioned in some text. */
export function findLinks(text: string): ThreadLink[] {
  const out: ThreadLink[] = [];
  for (const m of text.matchAll(PR_URL))
    out.push({ kind: "github_pr", id: `${m[1]}/${m[2]}#${m[3]}`, url: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` });
  for (const m of text.matchAll(LINEAR_URL)) out.push({ kind: "linear_issue", id: m[1]!, url: m[0] });
  return out;
}
