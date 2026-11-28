import type { Config } from "./config.ts";
import type { NeedsInputEvent } from "./sessions.ts";

/**
 * Optional push via ntfy (https://ntfy.sh, or a self-hosted server). The ntfy
 * iOS app's notifications mirror to the paired watch, so you get a buzz even
 * when Agent Overwatch isn't running. Off unless `notify.ntfyUrl` is set.
 *
 * Only the agent name, thread title and a short summary are sent. Prefer a
 * self-hosted server or a long random topic name: anyone who knows a public
 * ntfy topic can read it.
 */
export function makeNotifier(config: Config, log: (m: string) => void) {
  const url = config.notify?.ntfyUrl;
  if (!url) return (_e: NeedsInputEvent) => {};
  return (e: NeedsInputEvent) => {
    const title = {
      approval: `${e.agentName} needs approval`,
      question: `${e.agentName} has a question`,
      error: `${e.agentName} hit an error`,
      reply: `${e.agentName} is waiting for you`,
    }[e.kind];
    const urgent = e.kind === "approval" || e.kind === "question";
    const headers: Record<string, string> = {
      Title: title,
      Tags: urgent ? "warning" : e.kind === "error" ? "x" : "speech_balloon",
      Priority: urgent ? "high" : "default",
    };
    if (config.notify?.ntfyToken) headers.Authorization = `Bearer ${config.notify.ntfyToken}`;
    const body = `${e.threadTitle}\n${e.message}`.slice(0, 400);
    fetch(url, { method: "POST", headers, body }).catch((err) => log(`ntfy push failed: ${String(err)}`));
  };
}
