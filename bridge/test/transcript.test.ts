import { describe, test } from "node:test";
import { mergeReplay, type TranscriptItem, type TranscriptKind } from "../src/transcript.ts";
import { expect } from "./expect.ts";

let n = 0;
const item = (kind: TranscriptKind, text: string, extra: Partial<TranscriptItem> = {}): TranscriptItem => ({
  id: `i${n++}`,
  kind,
  text,
  at: n,
  ...extra,
});
/** "u:hello" and so on, as a transcript. */
const items = (...all: string[]) =>
  all.map((s) => {
    const kind = ({ u: "user", a: "agent", s: "system", h: "thought", x: "summary" } as const)[s[0] as "u"];
    return item(kind, s.slice(2));
  });
const show = (all: TranscriptItem[] | undefined) =>
  all?.map((i) => `${{ user: "u", agent: "a", system: "s", thought: "h", summary: "x", tool: "t", plan: "p" }[i.kind]}:${i.text}`);

describe("catching up with a replayed history", () => {
  test("nothing new, or only thoughts differ: left alone", () => {
    expect(mergeReplay(items("u:1", "h:hm", "a:1", "x:ran"), items("u:1", "a:1"))).toBe(undefined);
    expect(mergeReplay(items("u:1", "a:1"), items("u:1", "h:hm", "a:1"))).toBe(undefined);
    expect(mergeReplay(items("u:1", "a:one ", "h:hm", "a:two"), items("u:1", "a:one two"))).toBe(undefined);
    expect(mergeReplay(items("u:1"), [])).toBe(undefined);
  });

  test("adds newer turns, keeping notes in place and ids", () => {
    const local = items("u:1", "a:1", "x:ran", "s:Marked done");
    const merged = mergeReplay(local, items("u:1", "a:1", "u:2", "a:2"));
    expect(show(merged)).toEqual(["u:1", "a:1", "x:ran", "s:Marked done", "u:2", "a:2"]);
    expect(merged!.slice(0, 4).map((i) => i.id)).toEqual(local.map((i) => i.id));
  });

  test("fills in a turn that went on after the bridge stopped hearing", () => {
    const tool = (status: string) => item("tool", "", { id: "tool:1", status });
    const merged = mergeReplay([...items("u:1"), tool("in_progress")], [...items("u:1"), tool("completed"), ...items("a:end")]);
    expect(merged!.map((i) => i.status ?? i.text)).toEqual(["1", "completed", "end"]);
  });

  test("a replay that starts later keeps the older part, once", () => {
    expect(show(mergeReplay(items("u:1", "a:1", "u:2", "a:2"), items("a:rest of 1", "u:2", "a:2", "u:3")))).toEqual([
      "u:1",
      "a:1",
      "u:2",
      "a:2",
      "u:3",
    ]);
  });

  test("waits for a replay that's behind, unless your last message may not have arrived", () => {
    const local = items("u:1", "a:1", "u:2", "s:Error: busy");
    const replay = items("u:1", "a:1", "u:other", "a:other");
    expect(mergeReplay(local, replay)).toBe(undefined);
    const merged = mergeReplay(local, replay, true);
    expect(show(merged)).toEqual(["u:1", "a:1", "u:2", "s:Error: busy", "u:other", "a:other"]);
    // Doing it again finds nothing more.
    expect(mergeReplay(merged!, replay, true)).toBe(undefined);
  });

  test("a long thread that moved on a lot elsewhere, with messages that repeat", () => {
    const tools = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, n) => item("tool", "", { id: `tool:${from + n}`, status: "completed" }));
    const history = [...items("u:Continue"), ...tools(0, 500), ...items("u:Continue"), ...tools(500, 800)];
    const local = history.slice(-400);
    // Nothing new: the older part isn't news, even when the oldest row here also appears earlier.
    expect(mergeReplay(local, history)).toBe(undefined);
    const fromRepeat = [...items("u:Continue"), ...tools(500, 899)];
    expect(mergeReplay(fromRepeat, [...items("u:Continue"), ...tools(0, 500), ...fromRepeat])).toBe(undefined);
    // More than a whole transcript's worth of news.
    const more = [...history, ...items("u:Continue"), ...tools(800, 1300), ...items("a:end")];
    const merged = mergeReplay(local, more)!;
    expect(merged.map((i) => i.id)).toEqual(more.slice(-400).map((i) => i.id));
    expect(mergeReplay(merged, more)).toBe(undefined);
  });

  test("a short thread where you said the same thing again", () => {
    expect(show(mergeReplay(items("u:hi", "a:hello"), items("u:hi", "a:hello", "u:hi", "a:hello")))).toEqual([
      "u:hi",
      "a:hello",
      "u:hi",
      "a:hello",
    ]);
  });

  test("an unrelated history changes nothing", () => {
    expect(mergeReplay(items("u:1", "a:1"), items("u:9", "a:9"), true)).toBe(undefined);
  });
});
