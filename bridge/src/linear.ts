/**
 * Linear: the issues assigned to you that are still open, so you can start a
 * thread on one from the watch.
 *
 * Log in on the Mac with `overwatch linear login`: it stores a Linear personal
 * API key in the macOS Keychain (typed straight into macOS's `security` prompt;
 * this code never sees it then). LINEAR_API_KEY in the environment works too.
 * The key is never logged or returned by the bridge's API.
 */
import { execFileSync } from "node:child_process";

export interface LinearIssue {
  id: string;
  identifier: string; // "ENG-123"
  title: string;
  description: string;
  url: string;
  state: string;
  team: string;
  priority: number; // 0 none, 1 urgent … 4 low
  updatedAt: string;
  /** Linear's suggested git branch, e.g. "jacob/eng-123-fix-login". */
  branchName: string;
}

export const KEYCHAIN_SERVICE = "agent-overwatch";
export const KEYCHAIN_ACCOUNT = "linear";
const DEFAULT_ENDPOINT = "https://api.linear.app/graphql";

/**
 * Where to send Linear queries: Linear itself, or OVERWATCH_LINEAR_ENDPOINT (a stand-in for tests
 * and demos). The API key goes with every query, so only https, or plain http to this machine.
 */
export function linearEndpoint(env: string | undefined = process.env.OVERWATCH_LINEAR_ENDPOINT): string {
  if (!env) return DEFAULT_ENDPOINT;
  const url = new URL(env);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new Error("OVERWATCH_LINEAR_ENDPOINT must be https://, or http:// to localhost");
  return url.href;
}
const MAX_DESCRIPTION = 8000;

/** The Linear API key from LINEAR_API_KEY, or the macOS Keychain. */
export function readLinearKey(): string | undefined {
  if (process.env.LINEAR_API_KEY) return process.env.LINEAR_API_KEY;
  if (process.platform !== "darwin") return undefined;
  try {
    const key = execFileSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

const QUERY = `query AssignedIssues {
  viewer {
    assignedIssues(first: 40, orderBy: updatedAt, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
      nodes { id identifier title description url priority updatedAt branchName state { name } team { key } }
    }
  }
}`;

export class LinearError extends Error {}

export class LinearSource {
  private key: string | undefined;
  private keyCheckedAt = 0;
  private cache?: { at: number; issues: LinearIssue[] };
  private readonly readKey: () => string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(readKey: () => string | undefined = readLinearKey, fetchImpl: typeof fetch = fetch) {
    this.readKey = readKey;
    this.fetchImpl = fetchImpl;
  }

  /** Whether you're logged in (re-checks the Keychain at most once a minute, so `overwatch linear login` takes effect without a restart). */
  get enabled(): boolean {
    if (Date.now() - this.keyCheckedAt > 60_000) {
      this.key = this.readKey();
      this.keyCheckedAt = Date.now();
    }
    return !!this.key;
  }

  async query<T>(query: string): Promise<T> {
    if (!this.enabled) throw new LinearError("Linear isn't set up. Run `overwatch linear login` on the host.");
    let res: Response;
    try {
      res = await this.fetchImpl(linearEndpoint(), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: this.key! },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw new LinearError(`Couldn't reach Linear: ${(e as Error).message}`);
    }
    if (res.status === 401 || res.status === 403) {
      this.keyCheckedAt = 0; // re-read the key next time (maybe it was replaced)
      throw new LinearError("Linear rejected the API key. Run `overwatch linear login` again.");
    }
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: Array<{ message: string }> };
    if (!res.ok || body.errors?.length || !body.data) {
      throw new LinearError(`Linear error: ${body.errors?.[0]?.message ?? `HTTP ${res.status}`}`);
    }
    return body.data;
  }

  /** Your open assigned issues, most recently updated first (cached for a minute). */
  async issues(): Promise<LinearIssue[]> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.issues;
    type Node = {
      id: string;
      identifier: string;
      title: string;
      description?: string | null;
      url: string;
      priority?: number;
      updatedAt: string;
      branchName?: string | null;
      state?: { name: string };
      team?: { key: string };
    };
    const data = await this.query<{ viewer: { assignedIssues: { nodes: Node[] } } }>(QUERY);
    const issues = data.viewer.assignedIssues.nodes.map((n) => ({
      id: n.id,
      identifier: n.identifier,
      title: n.title,
      description: (n.description ?? "").slice(0, MAX_DESCRIPTION),
      url: n.url,
      state: n.state?.name ?? "",
      team: n.team?.key ?? "",
      priority: n.priority ?? 0,
      updatedAt: n.updatedAt,
      branchName: n.branchName ?? "",
    }));
    this.cache = { at: Date.now(), issues };
    return issues;
  }
}
