/**
 * Questions an agent asks you (ACP `elicitation/create`, form mode), e.g. Claude's
 * AskUserQuestion tool: "Which approach?" with a few options, each answered with
 * a tap on the watch, plus an optional typed answer.
 *
 * The form's JSON-Schema-ish fields become questions:
 *   - string with `oneOf` / `enum`        → pick one
 *   - array with `items.anyOf` / `enum`   → pick any
 *   - boolean                             → Yes / No
 *   - string / number / integer           → typed answer
 * A string field named `<select>_custom` (how claude-agent-acp sends the "Other"
 * box) becomes the typed answer of that select question instead of a question of its own.
 *
 * Answers are checked against the form before they go back: only its fields, only
 * its options, typed text capped.
 */
import type { CreateElicitationParams, CreateElicitationResult, ElicitationProperty, EnumOption } from "./acp/types.ts";

export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
}

export interface Question {
  /** The form field this answers. */
  id: string;
  /** Short label (the field's title), e.g. "Approach". */
  header?: string;
  text: string;
  /** Empty for a typed-only question. */
  options: QuestionOption[];
  multiSelect: boolean;
  /** The field that takes a typed answer ("Other"), if any. For a typed-only question, its own id. */
  textField?: string;
  kind: "string" | "boolean" | "number" | "integer" | "array";
}

const MAX_QUESTIONS = 8;
const MAX_OPTIONS = 12;
const MAX_TEXT = 2_000;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function options(list: EnumOption[] | string[] | undefined): QuestionOption[] {
  return (list ?? [])
    .filter((o) => typeof o === "string" || (o && typeof o.const === "string"))
    .slice(0, MAX_OPTIONS)
    .map((o) =>
      typeof o === "string"
        ? { value: o, label: clip(o, 120) }
        : { value: o.const, label: clip(o.title ?? o.const, 120), ...(o.description ? { description: clip(o.description, 300) } : {}) },
    );
}

/** The questions in a form elicitation, or [] if it isn't one we can show. */
export function questionsFrom(params: CreateElicitationParams): Question[] {
  if (params.mode !== "form") return [];
  const props = params.requestedSchema?.properties ?? {};
  const entries = Object.entries(props).filter(([, p]) => p && typeof p === "object") as Array<[string, ElicitationProperty]>;
  const single = entries.filter(([k]) => !k.endsWith("_custom") || !props[k.slice(0, -"_custom".length)]).length === 1;
  const out: Question[] = [];
  for (const [id, p] of entries) {
    const base = id.endsWith("_custom") ? id.slice(0, -"_custom".length) : undefined;
    if (base && props[base]) {
      const q = out.find((x) => x.id === base);
      if (q && q.options.length && p.type === "string") q.textField = id;
      continue;
    }
    const header = typeof p.title === "string" ? clip(p.title, 40) : undefined;
    const text = clip((typeof p.description === "string" && p.description) || (single ? params.message : "") || header || id, 500);
    if (p.type === "array") {
      const opts = options(p.items?.anyOf ?? p.items?.enum);
      if (opts.length) out.push({ id, header, text, options: opts, multiSelect: true, kind: "array" });
    } else if (p.type === "boolean") {
      out.push({
        id,
        header,
        text,
        options: [
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ],
        multiSelect: false,
        kind: "boolean",
      });
    } else if (p.type === "number" || p.type === "integer") {
      out.push({ id, header, text, options: [], multiSelect: false, textField: id, kind: p.type });
    } else if (p.type === "string" || p.type === undefined) {
      const opts = options(p.oneOf ?? p.enum);
      out.push({ id, header, text, options: opts, multiSelect: false, kind: "string", ...(opts.length ? {} : { textField: id }) });
    }
    if (out.length >= MAX_QUESTIONS) break;
  }
  return out;
}

export class AnswerError extends Error {}

/**
 * The response to send back for the watch's answers: `{ [field]: value | value[] }`,
 * where a select takes option values and `textField`s take text. Unknown fields,
 * unknown options and missing required fields are refused.
 */
export function answerFor(questions: Question[], answers: Record<string, unknown>, required: string[] = []): CreateElicitationResult {
  const content: Record<string, any> = {};
  const fields = new Map<string, { q: Question; text: boolean }>();
  for (const q of questions) {
    if (q.options.length) fields.set(q.id, { q, text: false });
    if (q.textField) fields.set(q.textField, { q, text: true });
  }
  for (const [key, raw] of Object.entries(answers)) {
    const f = fields.get(key);
    if (!f) throw new AnswerError(`"${key}" isn't a question here`);
    if (raw === null || raw === undefined || raw === "") continue;
    const { q } = f;
    if (f.text) {
      if (typeof raw !== "string") throw new AnswerError(`answer to "${key}" must be text`);
      const text = raw.trim().slice(0, MAX_TEXT);
      if (!text) continue;
      if (q.kind === "number" || q.kind === "integer") {
        const n = Number(text);
        if (!Number.isFinite(n) || (q.kind === "integer" && !Number.isInteger(n))) throw new AnswerError(`"${text}" isn't a number`);
        content[key] = n;
      } else content[key] = text;
      continue;
    }
    const picks = q.multiSelect ? raw : [raw];
    if (!Array.isArray(picks) || !picks.every((v) => typeof v === "string" && q.options.some((o) => o.value === v)))
      throw new AnswerError(`that isn't one of the options for "${q.header ?? q.text}"`);
    if (q.kind === "boolean") content[key] = picks[0] === "true";
    else content[key] = q.multiSelect ? [...new Set(picks as string[])] : picks[0];
  }
  for (const r of required) {
    if (fields.has(r) && content[r] === undefined) throw new AnswerError("answer every question first");
  }
  return { action: "accept", content };
}

/** One line per question for a notification: "Which approach? Redis / Postgres / Skip". */
export function describeQuestions(questions: Question[]): string {
  return questions.map((q) => (q.options.length ? `${q.text}\n${q.options.map((o) => o.label).join(" / ")}` : q.text)).join("\n");
}
