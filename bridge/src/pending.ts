/**
 * What agents are waiting on you for: tool approvals ("Run `pnpm test`?") and
 * questions ("Which cache should I use?"). Each holds the agent's request open
 * until you answer, and checks your answer against what was asked.
 */
import { randomUUID } from "node:crypto";
import type { CreateElicitationResult, PermissionOption } from "./acp/types.ts";
import type { AgentKind } from "./config.ts";
import { HttpError } from "./errors.ts";
import { AnswerError, answerFor, type Question } from "./questions.ts";

export type PendingKind = "approval" | "question";

/** As the watch sees it. */
export interface PendingInput {
  id: string;
  kind: PendingKind;
  threadId: string;
  threadTitle: string;
  agentName: string;
  agentKind: AgentKind;
  title: string;
  toolKind?: string;
  detail?: string;
  /** Approvals: the agent's choices (allow once, reject, …). */
  options: PermissionOption[];
  /** Questions: what it asks. */
  questions?: Question[];
  /** Approvals: the exact shell command "Always allow" would add to the approval rules (see approvals.ts). */
  alwaysAllowCommand?: string;
  createdAt: number;
}

type Entry =
  | { kind: "approval"; input: PendingInput; resolve: (optionId: string | null) => void }
  | { kind: "question"; input: PendingInput; resolve: (result: CreateElicitationResult) => void; required: string[] };

/** What answering did, for the thread's transcript. */
export interface Answered {
  input: PendingInput;
  /** e.g. "You chose: Allow", "You answered: SQLite" */
  said: string;
  /** Set when the answer was "Always allow": the command to add to the rules. */
  remember?: string;
}

type Fields = Omit<PendingInput, "id" | "kind" | "createdAt" | "options"> & { options?: PermissionOption[] };

export class PendingInputs {
  private entries = new Map<string, Entry>();

  /** Wait for you to approve or reject a tool call. Resolves with the option, or null if it's cancelled. */
  approval(fields: Fields): { input: PendingInput; done: Promise<string | null> } {
    const input = { ...fields, options: fields.options ?? [], id: randomUUID(), kind: "approval" as const, createdAt: Date.now() };
    const done = new Promise<string | null>((resolve) => this.entries.set(input.id, { kind: "approval", input, resolve }));
    return { input, done };
  }

  /** Wait for you to answer the agent's questions. A cancel (turn stopped, agent gone) aborts them. */
  question(fields: Fields, required: string[]): { input: PendingInput; done: Promise<CreateElicitationResult> } {
    const input = { ...fields, options: [], id: randomUUID(), kind: "question" as const, createdAt: Date.now() };
    const done = new Promise<CreateElicitationResult>((resolve) =>
      this.entries.set(input.id, { kind: "question", input, resolve, required }),
    );
    return { input, done };
  }

  list(): PendingInput[] {
    return [...this.entries.values()].map((e) => e.input).sort((a, b) => a.createdAt - b.createdAt);
  }

  forThread(threadId: string): PendingInput | undefined {
    for (const e of this.entries.values()) if (e.input.threadId === threadId) return e.input;
    return undefined;
  }

  /** The turn was cancelled or the agent went away: everything it was waiting for is cancelled (per the ACP spec). */
  cancelThread(threadId: string) {
    for (const [id, e] of this.entries) {
      if (e.input.threadId !== threadId) continue;
      this.entries.delete(id);
      if (e.kind === "approval") e.resolve(null);
      else e.resolve({ action: "cancel" });
    }
  }

  /**
   * Approve with one of the request's options, or null to dismiss it. With `remember`, an
   * allow also asks for its exact command to be added to the rules. For a question, null skips it.
   */
  approve(id: string, optionId: string | null, remember = false): Answered {
    const e = this.mustGet(id);
    if (e.kind === "question") {
      if (optionId !== null) throw new HttpError(400, "this is a question: send answers instead");
      this.entries.delete(id);
      e.resolve({ action: "decline" });
      return { input: e.input, said: "You skipped the question" };
    }
    const chosen = e.input.options.find((o) => o.optionId === optionId);
    if (optionId !== null && !chosen) throw new HttpError(400, "unknown optionId for this request");
    const command = e.input.alwaysAllowCommand;
    if (remember && (!command || !chosen?.kind.startsWith("allow"))) throw new HttpError(400, "this request can't be remembered");
    this.entries.delete(id);
    e.resolve(optionId);
    if (!chosen) return { input: e.input, said: "Approval dismissed" };
    return remember
      ? { input: e.input, said: `Always allowed: ${command}`, remember: command }
      : { input: e.input, said: `You chose: ${chosen.name}` };
  }

  /** Answer a question: `{ [questionId or its textField]: value | value[] }`, checked against the form. */
  answer(id: string, answers: Record<string, unknown>): Answered {
    const e = this.mustGet(id);
    if (e.kind !== "question") throw new HttpError(400, "this is a tool approval: send an optionId instead");
    const questions = e.input.questions ?? [];
    let result: CreateElicitationResult;
    try {
      result = answerFor(questions, answers, e.required);
    } catch (err) {
      if (err instanceof AnswerError) throw new HttpError(400, err.message);
      throw err;
    }
    this.entries.delete(id);
    e.resolve(result);
    const said = describeAnswers(questions, result.action === "accept" ? result.content : {});
    return { input: e.input, said: said ? `You answered: ${said}` : "You skipped the question" };
  }

  private mustGet(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new HttpError(404, "nothing is waiting for that (already answered?)");
    return e;
  }
}

/** "SQLite, in memory · Yes": the answers as you'd say them, option labels rather than values. */
function describeAnswers(questions: Question[], content: Record<string, unknown>): string {
  return questions
    .map((q) =>
      [...new Set([q.id, q.textField ?? q.id])]
        .flatMap((field) => [content[field]].flat())
        .filter((v) => v !== undefined)
        .map((v) => q.options.find((o) => o.value === String(v))?.label ?? String(v))
        .join(", "),
    )
    .filter(Boolean)
    .join(" · ");
}
