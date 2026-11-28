/**
 * GitHub: your open pull requests and their comments, so you can pick one up
 * from the watch ("continue working on this PR").
 *
 * Uses the GitHub CLI (`gh`) and whatever account it's logged in to
 * (`gh auth login` on the Mac). The bridge never sees or stores a GitHub token.
 * `gh` runs with argument lists (no shell); repo names and PR numbers from the
 * watch are validated before they get anywhere near it.
 */
import { execFile } from "node:child_process";
import type { DirectoryConfig } from "./config.ts";
import { git } from "./worktrees.ts";

export interface PullRequest {
  id: string; // "owner/repo#123"
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  draft: boolean;
  updatedAt: string;
  branch: string;
  baseBranch: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Combined CI status of the latest commit: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or none. */
  ci?: string;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or none. */
  review?: string;
  /** True when GitHub has confirmed merge conflicts. */
  conflicts: boolean;
  /** Review threads nobody has resolved yet. */
  unresolvedThreads: number;
  /** A configured directory that's a checkout of this repo, if any (to start the thread there). */
  directoryId?: string;
  /** Agent Overwatch threads linked to this PR. */
  threadIds?: string[];
}

export interface CheckRun {
  name: string;
  /** SUCCESS, FAILURE, CANCELLED, SKIPPED, NEUTRAL, TIMED_OUT, ACTION_REQUIRED, PENDING, IN_PROGRESS, QUEUED… */
  state: string;
}

export interface PullRequestComment {
  id: string;
  kind: "comment" | "review" | "inline";
  author: string;
  body: string;
  createdAt: string;
  /** Reviews: APPROVED, CHANGES_REQUESTED, COMMENTED. */
  state?: string;
  /** Inline comments: the file and line. */
  path?: string;
  line?: number;
}

export type Runner = (args: string[]) => Promise<{ ok: boolean; out: string }>;

const runGh: Runner = (args) =>
  new Promise((resolve) =>
    execFile(
      "gh",
      args,
      { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" } },
      (err, stdout, stderr) => resolve({ ok: !err, out: err ? `${stderr || err.message}`.trim() : stdout }),
    ),
  );

export const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_BODY = 8000;

export class GitHubError extends Error {}
export class GitHubAuthError extends GitHubError {}
/** The request itself can't work (e.g. the directory isn't a GitHub checkout). */
export class GitHubInputError extends GitHubError {}

/** Bot comments often carry hidden HTML markers; drop them and tidy whitespace. */
export function cleanBody(s: string | null | undefined, max = 4000): string {
  return (s ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

const PR_FIELDS = `number title body url isDraft updatedAt repository { nameWithOwner }
  headRefName baseRefName additions deletions changedFiles reviewDecision mergeable
  reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

// The search string is a GraphQL variable ($q), never spliced into the query text.
const SEARCH_QUERY = `query($q: String!) { search(query: $q, type: ISSUE, first: 25) {
  nodes { ... on PullRequest { ${PR_FIELDS} } } } }`;

const CHECKS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } } } } }`;

type PRNode = {
  number: number;
  title: string;
  body?: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  repository: { nameWithOwner: string };
  headRefName: string;
  baseRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision?: string | null;
  mergeable?: string;
  reviewThreads?: { nodes: Array<{ isResolved: boolean }> };
  commits?: { nodes: Array<{ commit: { statusCheckRollup?: { state: string } | null } }> };
};

/** owner/repo from a git remote URL (https or ssh), if it's GitHub. */
export function parseGitHubRemote(url: string): { owner: string; repo: string } | undefined {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m && OWNER_RE.test(m[1]!) && REPO_RE.test(m[2]!) ? { owner: m[1]!, repo: m[2]! } : undefined;
}

export class GitHubSource {
  private readonly run: Runner;
  private readonly directories: () => DirectoryConfig[];
  private authed?: { at: number; ok: boolean };
  /** PR lists by search ("" = all your PRs, else "owner/repo"). */
  private prCache = new Map<string, { at: number; prs: PullRequest[] }>();
  private commentCache = new Map<string, { at: number; comments: PullRequestComment[] }>();
  private remotes = new Map<string, string | null>(); // directory path → "owner/repo" (lowercase)

  constructor(directories: () => DirectoryConfig[], run: Runner = runGh) {
    this.directories = directories;
    this.run = run;
  }

  /** Whether `gh` is installed and logged in (checked in the background, refreshed every 5 minutes). */
  get enabled(): boolean {
    if (!this.authed || Date.now() - this.authed.at > 5 * 60_000) void this.checkAuth();
    return this.authed?.ok ?? false;
  }

  async checkAuth(): Promise<boolean> {
    const r = await this.run(["auth", "status", "--hostname", "github.com"]);
    this.authed = { at: Date.now(), ok: r.ok };
    return r.ok;
  }

  private async json<T>(args: string[]): Promise<T> {
    const r = await this.run(args);
    if (!r.ok) {
      if (/auth login|not logged in|authentication/i.test(r.out)) {
        this.authed = { at: Date.now(), ok: false };
        throw new GitHubAuthError("GitHub CLI isn't logged in. Run `gh auth login` on the host.");
      }
      throw new GitHubError(`gh failed: ${r.out.split("\n")[0]?.slice(0, 200)}`);
    }
    try {
      return JSON.parse(r.out) as T;
    } catch {
      throw new GitHubError("gh returned something unexpected");
    }
  }

  /** "owner/repo" (lowercase) for each configured directory that's a GitHub checkout. */
  private async directoryRepos(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const d of this.directories()) {
      if (!this.remotes.has(d.path)) {
        const r = await git(["remote", "get-url", "origin"], d.path);
        const parsed = r.ok ? parseGitHubRemote(r.out) : undefined;
        this.remotes.set(d.path, parsed ? `${parsed.owner}/${parsed.repo}`.toLowerCase() : null);
      }
      const repo = this.remotes.get(d.path);
      if (repo && !out.has(repo)) out.set(repo, d.id);
    }
    return out;
  }

  /**
   * Your open PRs, most recently updated first, with CI, review and merge status (cached for a
   * minute). With a directory: only the PRs in that checkout's GitHub repo.
   */
  async pullRequests(directoryId?: string): Promise<PullRequest[]> {
    let scope = "";
    if (directoryId !== undefined) {
      const dir = this.directories().find((d) => d.id === directoryId);
      if (!dir) throw new GitHubInputError(`unknown directory "${directoryId}"`);
      const repo = [...(await this.directoryRepos())].find(([, id]) => id === dir.id)?.[0];
      if (!repo) throw new GitHubInputError(`${dir.name} isn't a GitHub checkout (no github.com origin remote).`);
      scope = repo;
    }
    const cached = this.prCache.get(scope);
    if (cached && Date.now() - cached.at < 60_000) return cached.prs;
    type SearchResult = { data?: { search: { nodes: PRNode[] } }; errors?: Array<{ message: string }> };
    const q = `is:pr is:open author:@me sort:updated-desc${scope ? ` repo:${scope}` : ""}`;
    const args = ["api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", `q=${q}`];
    let data: SearchResult;
    try {
      // GitHub's search API sometimes times out on this query (a 502 with an empty body, which gh
      // reports as "unexpected end of JSON input"); one retry almost always gets through.
      data = await this.json<SearchResult>(args).catch((e) =>
        e instanceof GitHubAuthError ? Promise.reject(e) : this.json<SearchResult>(args),
      );
      if (!data.data) throw new GitHubError(`GitHub: ${data.errors?.[0]?.message ?? "no data"}`);
    } catch (e) {
      if (cached && !(e instanceof GitHubAuthError)) return cached.prs; // stale beats an error
      throw e;
    }
    const repos = await this.directoryRepos();
    const prs = data.data.search.nodes
      .filter((n) => n && typeof n.number === "number")
      .map((n) => {
        const [owner = "", repo = ""] = n.repository.nameWithOwner.split("/");
        return {
          id: `${owner}/${repo}#${n.number}`,
          owner,
          repo,
          number: n.number,
          title: n.title,
          body: cleanBody(n.body, MAX_BODY),
          url: n.url,
          draft: n.isDraft,
          updatedAt: n.updatedAt,
          branch: n.headRefName,
          baseBranch: n.baseRefName,
          additions: n.additions,
          deletions: n.deletions,
          changedFiles: n.changedFiles,
          ci: n.commits?.nodes[0]?.commit.statusCheckRollup?.state ?? undefined,
          review: n.reviewDecision ?? undefined,
          conflicts: n.mergeable === "CONFLICTING",
          unresolvedThreads: (n.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).length,
          directoryId: repos.get(`${owner}/${repo}`.toLowerCase()),
        };
      });
    this.prCache.set(scope, { at: Date.now(), prs });
    return prs;
  }

  /** Every PR fetched lately, without fetching (for decorating threads with status). */
  cachedPullRequests(): PullRequest[] {
    const byId = new Map<string, PullRequest>();
    for (const { prs } of this.prCache.values()) for (const pr of prs) byId.set(pr.id, pr);
    return [...byId.values()];
  }

  /** The latest commit's individual checks, failures first. */
  async checks(owner: string, repo: string, number: number): Promise<CheckRun[]> {
    if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || !Number.isInteger(number) || number < 1) throw new GitHubError("bad pull request");
    type Ctx = { __typename: string; name?: string; status?: string; conclusion?: string | null; context?: string; state?: string };
    const data = await this.json<{
      data?: {
        repository?: {
          pullRequest?: { commits: { nodes: Array<{ commit: { statusCheckRollup?: { contexts: { nodes: Ctx[] } } | null } }> } };
        };
      };
    }>(["api", "graphql", "-f", `query=${CHECKS_QUERY}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`]);
    const nodes = data.data?.repository?.pullRequest?.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
    const rank = (s: string) =>
      ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED"].includes(s)
        ? 0
        : ["PENDING", "IN_PROGRESS", "QUEUED", "WAITING", "EXPECTED"].includes(s)
          ? 1
          : s === "CANCELLED"
            ? 2
            : 3;
    // One row per check name (re-runs and matrix jobs repeat names), keeping its most important state.
    const byName = new Map<string, CheckRun>();
    for (const c of nodes) {
      const run = {
        name: c.name ?? c.context ?? "check",
        state: (c.conclusion ?? (c.status === "COMPLETED" ? "" : c.status) ?? c.state ?? "").toUpperCase() || "UNKNOWN",
      };
      const prev = byName.get(run.name);
      if (!prev || rank(run.state) < rank(prev.state)) byName.set(run.name, run);
    }
    return [...byName.values()].sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name));
  }

  /** Conversation comments, review summaries and inline review comments, oldest first (cached 30 s). */
  async comments(owner: string, repo: string, number: number): Promise<PullRequestComment[]> {
    if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || !Number.isInteger(number) || number < 1) throw new GitHubError("bad pull request");
    const key = `${owner}/${repo}#${number}`;
    const cached = this.commentCache.get(key);
    if (cached && Date.now() - cached.at < 30_000) return cached.comments;
    type User = { login?: string } | null;
    type IssueComment = { id: number; user: User; body?: string; created_at: string };
    type Review = { id: number; user: User; body?: string; state: string; submitted_at?: string };
    type InlineComment = {
      id: number;
      user: User;
      body?: string;
      created_at: string;
      path?: string;
      line?: number | null;
      original_line?: number | null;
    };
    const base = `repos/${owner}/${repo}`;
    const [issue, reviews, inline] = await Promise.all([
      this.json<IssueComment[]>(["api", `${base}/issues/${number}/comments?per_page=100`]),
      this.json<Review[]>(["api", `${base}/pulls/${number}/reviews?per_page=100`]),
      this.json<InlineComment[]>(["api", `${base}/pulls/${number}/comments?per_page=100`]),
    ]);
    const clip = (s?: string) => cleanBody(s);
    const comments: PullRequestComment[] = [
      ...issue.map((c) => ({
        id: `c${c.id}`,
        kind: "comment" as const,
        author: c.user?.login ?? "?",
        body: clip(c.body),
        createdAt: c.created_at,
      })),
      ...reviews
        .filter((r) => (r.body ?? "").trim() || r.state === "APPROVED" || r.state === "CHANGES_REQUESTED")
        .map((r) => ({
          id: `r${r.id}`,
          kind: "review" as const,
          author: r.user?.login ?? "?",
          body: clip(r.body),
          createdAt: r.submitted_at ?? "",
          state: r.state,
        })),
      ...inline.map((c) => ({
        id: `i${c.id}`,
        kind: "inline" as const,
        author: c.user?.login ?? "?",
        body: clip(c.body),
        createdAt: c.created_at,
        path: c.path,
        line: c.line ?? c.original_line ?? undefined,
      })),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.commentCache.set(key, { at: Date.now(), comments });
    return comments;
  }
}
