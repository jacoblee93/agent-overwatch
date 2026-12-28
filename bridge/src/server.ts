import { bearerFrom, tokenMatches } from "./auth.ts";
import { agentKind, type Config } from "./config.ts";
import type { RequestContext } from "./http.ts";
import type { ChangeFeed } from "./events.ts";
import { GitHubError, GitHubInputError, type GitHubSource } from "./github.ts";
import { HANDLE_RE } from "./relay.ts";
import { LinearError, type LinearSource } from "./linear.ts";
import { HOST_ID_RE, type PushRegistry, TOKEN_RE } from "./push.ts";
import { HttpError } from "./errors.ts";
import type { SessionManager } from "./sessions.ts";
import { isInGitRepo } from "./worktrees.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 20_000;
const MAX_WAIT_SECONDS = 25;

export interface ServerDeps {
  config: Config;
  feed: ChangeFeed;
  sessions: SessionManager;
  log?: (m: string) => void;
  /**
   * Extra credential check, e.g. per-device tokens on the mTLS listener. The
   * global admin token from the config is always accepted.
   */
  authorize?: (token: string | null, ctx: RequestContext) => boolean;
  /** The paired device making a request on the mTLS listener, if any. */
  deviceIdFor?: (ctx: RequestContext) => string | undefined;
  /** Linear (assigned issues) and GitHub (your open PRs); off unless logged in on the host. */
  linear?: LinearSource;
  github?: GitHubSource;
  /** Apple push: where watches register, and whether the bridge can send. */
  push?: { registry: PushRegistry; enabled: boolean };
  /** This bridge's relay ID, when push goes through the relay (the watch registers its token there). */
  relay?: { url: string; bridgeId: string };
  /** Claims a relay handle a watch registered (see relay.ts). */
  claimRelayHandle?: (handle: string) => Promise<{ status: number; reason?: string }>;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) throw new HttpError(413, "request body too large");
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "request body too large");
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "body must be a JSON object");
  }
}

function str(body: Record<string, unknown>, key: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) {
    if (opts.required) throw new HttpError(400, `${key} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new HttpError(400, `${key} must be a string`);
  if (v.length > (opts.max ?? 256)) throw new HttpError(400, `${key} is too long`);
  return v;
}

/** Optional `settings: {settingId: value}` for a new thread (model, effort, mode). */
function settingsFrom(body: Record<string, unknown>): Record<string, string> {
  const v = body.settings;
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "settings must be an object");
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v).slice(0, 16)) {
    if (typeof val !== "string" || k.length > 128 || val.length > 256) throw new HttpError(400, "settings values must be short strings");
    out[k] = val;
  }
  return out;
}

export function createHandler(deps: ServerDeps) {
  const { config, feed, sessions } = deps;
  const log = deps.log ?? (() => {});

  function overview(ctx: RequestContext) {
    const deviceId = deps.deviceIdFor?.(ctx);
    return {
      version: feed.current,
      // The paired device asking: lets it name itself when it re-pairs (see pairing.ts, `replaces`).
      ...(deviceId ? { deviceId } : {}),
      host: { name: config.hostName },
      agents: config.agents.map((a) => ({ id: a.id, name: a.name, kind: agentKind(a) })),
      directories: config.directories.map((w) => ({ id: w.id, name: w.name, git: isInGitRepo(w.path) })),
      threads: sessions.listThreads(),
      // Approvals and questions agents are waiting on you for.
      pending: sessions.listPending(),
      integrations: { linear: deps.linear?.enabled ?? false, github: deps.github?.enabled ?? false },
      ...(deps.relay ? { relay: deps.relay } : {}),
    };
  }

  async function route(req: Request, url: URL, ctx: RequestContext): Promise<Response> {
    const { pathname } = url;
    const method = req.method;

    if (pathname === "/api/health" && method === "GET") {
      // publicURL: where this running bridge tells watches to reach it (read from Funnel at startup).
      return json({ ok: true, name: "agent-overwatch", host: config.hostName, publicURL: config.secure?.publicURL ?? null });
    }

    // Everything below requires the bearer token.
    const presented = bearerFrom(req);
    if (!tokenMatches(presented, config.token) && !(deps.authorize?.(presented, ctx) ?? false))
      return json({ error: "Not authorized. Pair this device again.", code: "unauthorized" }, 401);

    if (pathname === "/api/overview" && method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const wait = Math.min(MAX_WAIT_SECONDS, Math.max(0, Number(url.searchParams.get("wait") ?? "0") || 0));
      if (Number.isFinite(since) && since > 0 && wait > 0) {
        await feed.waitForChange(since, wait * 1000);
      }
      return json(overview(ctx));
    }

    if (pathname === "/api/threads" && method === "POST") {
      const body = await readBody(req);
      const thread = await sessions.startThread(
        str(body, "agentId", { required: true })!,
        str(body, "directoryId", { required: true })!,
        str(body, "prompt", { required: true, max: MAX_TEXT_CHARS })!,
        settingsFrom(body),
        { worktree: body.worktree === true, title: str(body, "title", { max: 200 }), branch: str(body, "branch", { max: 100 }) },
      );
      return json(thread, 201);
    }

    if (pathname === "/api/linear/issues" && method === "GET") {
      if (!deps.linear) throw new HttpError(404, "Linear isn't available on this bridge");
      try {
        return json({ issues: await deps.linear.issues() });
      } catch (e) {
        if (e instanceof LinearError) throw new HttpError(502, e.message);
        throw e;
      }
    }
    if (pathname === "/api/github/prs" && method === "GET") {
      if (!deps.github) throw new HttpError(404, "GitHub isn't available on this bridge");
      try {
        const prs = await deps.github.pullRequests(url.searchParams.get("directory") ?? undefined);
        return json({ pullRequests: prs.map((p) => ({ ...p, threadIds: sessions.threadsLinkedTo("github_pr", p.id, p) })) });
      } catch (e) {
        if (e instanceof GitHubInputError) throw new HttpError(400, e.message);
        if (e instanceof GitHubError) throw new HttpError(502, e.message);
        throw e;
      }
    }
    const prDetail = /^\/api\/github\/prs\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})\/(\d{1,9})$/.exec(pathname);
    if (prDetail && method === "GET") {
      if (!deps.github) throw new HttpError(404, "GitHub isn't available on this bridge");
      const [owner, repo, number] = [prDetail[1]!, prDetail[2]!, Number(prDetail[3])];
      try {
        const [checks, comments] = await Promise.all([deps.github.checks(owner, repo, number), deps.github.comments(owner, repo, number)]);
        return json({ checks, comments, threadIds: sessions.threadsLinkedTo("github_pr", `${owner}/${repo}#${number}`) });
      } catch (e) {
        if (e instanceof GitHubError) throw new HttpError(502, e.message);
        throw e;
      }
    }

    if (pathname === "/api/push/register" && method === "POST") {
      if (!deps.push) throw new HttpError(404, "push isn't available on this bridge");
      const body = await readBody(req);
      const token = str(body, "token", { required: true })!;
      const environment = str(body, "environment", { required: true })!;
      const hostId = str(body, "hostId", { required: true })!;
      if (!TOKEN_RE.test(token)) throw new HttpError(400, "token must be the APNs device token in hex");
      if (environment !== "development" && environment !== "production")
        throw new HttpError(400, "environment must be development or production");
      if (!HOST_ID_RE.test(hostId)) throw new HttpError(400, "hostId must be a UUID");
      const relayHandle = str(body, "relayHandle");
      if (relayHandle !== undefined && !HANDLE_RE.test(relayHandle)) throw new HttpError(400, "relayHandle isn't a relay handle");
      // Through the relay: claim the handle first, so the relay only pushes to watches we vouch for.
      let pushEnabled = deps.push.enabled;
      if (relayHandle && deps.claimRelayHandle) {
        const claimed = await deps.claimRelayHandle(relayHandle);
        if (claimed.status !== 200) {
          log(`push: the relay didn't accept this watch's registration (${claimed.status} ${claimed.reason ?? ""})`.trim());
          pushEnabled = false;
        }
      }
      deps.push.registry.register({
        token,
        environment,
        hostId,
        deviceId: deps.deviceIdFor?.(ctx),
        ...(relayHandle && pushEnabled ? { relayHandle } : {}),
      });
      log(`push: registered a watch${pushEnabled ? "" : " (push isn't available, so nothing will be sent)"}`);
      return json({ ok: true, pushEnabled });
    }
    if (pathname === "/api/push/unregister" && method === "POST") {
      const body = await readBody(req);
      deps.push?.registry.remove(str(body, "token", { required: true })!);
      return json({ ok: true });
    }

    const agentSettings = /^\/api\/agents\/([A-Za-z0-9_.-]{1,64})\/settings$/.exec(pathname);
    if (agentSettings && method === "GET") {
      return json({ settings: await sessions.agentSettings(agentSettings[1]!) });
    }

    // An agent's threads started outside the bridge, and opening one to read or reply to.
    const agentSessions = /^\/api\/agents\/([A-Za-z0-9_.-]{1,64})\/sessions$/.exec(pathname);
    if (agentSessions && method === "GET") return json({ sessions: await sessions.outsideSessions(agentSessions[1]!) });
    if (pathname === "/api/sessions/open" && method === "POST") {
      const body = await readBody(req);
      return json(await sessions.openOutside(str(body, "agentId", { required: true })!, str(body, "sessionId", { required: true })!));
    }

    const threadMatch = /^\/api\/threads\/([0-9a-f-]{36})(?:\/(prompt|cancel|close|settings|done))?$/.exec(pathname);
    if (threadMatch) {
      const [, id, action] = threadMatch as unknown as [string, string, string | undefined];
      if (!action && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "120") || 120;
        const detail = sessions.getThread(id, limit);
        // Answers with what it has; anything newer arrives as a change.
        void sessions.refresh(id);
        // Linked PRs with their latest known CI/review status (from the PR list cache; no extra GitHub calls).
        const prs = deps.github?.cachedPullRequests() ?? [];
        const pullRequests = prs.filter(
          (p) => detail.links.some((l) => l.kind === "github_pr" && l.id === p.id) || (detail.branch && p.branch === detail.branch),
        );
        return json({ ...detail, pullRequests });
      }
      if (method === "POST" && action === "prompt") {
        const body = await readBody(req);
        await sessions.sendPrompt(id, str(body, "text", { required: true, max: MAX_TEXT_CHARS })!);
        return json(sessions.getThread(id));
      }
      if (method === "POST" && action === "settings") {
        const body = await readBody(req);
        await sessions.setSetting(id, str(body, "id", { required: true })!, str(body, "value", { required: true })!);
        return json(sessions.getThread(id));
      }
      if (method === "POST" && action === "cancel") {
        sessions.cancel(id);
        return json(sessions.getThread(id));
      }
      if (method === "POST" && action === "done") {
        sessions.markDone(id);
        return json(sessions.getThread(id));
      }
      if (method === "POST" && action === "close") {
        const { keptWorktree } = await sessions.close(id);
        return json({ ok: true, keptWorktree });
      }
    }

    // Answer what an agent is waiting on: an approval ({optionId, remember?}), a question
    // ({answers: {field: value | [values]}}), or dismiss / skip it ({cancel: true}).
    const inputMatch = /^\/api\/inputs\/([0-9a-f-]{36})$/.exec(pathname);
    if (inputMatch && method === "POST") {
      const body = await readBody(req);
      if (body.answers !== undefined) {
        if (!body.answers || typeof body.answers !== "object" || Array.isArray(body.answers))
          throw new HttpError(400, "answers must be an object");
        sessions.answer(inputMatch[1]!, body.answers as Record<string, unknown>);
        return json({ ok: true });
      }
      const optionId = body.cancel === true ? null : str(body, "optionId", { required: true });
      sessions.approve(inputMatch[1]!, optionId ?? null, body.remember === true);
      return json({ ok: true });
    }

    return json({ error: "not found" }, 404);
  }

  return async function handle(req: Request, ctx: RequestContext = {}): Promise<Response> {
    const url = new URL(req.url);
    try {
      return await route(req, url, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      log(`unhandled error on ${req.method} ${url.pathname}: ${String((e as Error)?.stack ?? e)}`);
      return json({ error: "internal error" }, 500);
    }
  };
}
