/**
 * Optional git worktree per thread: the agent works on its own branch in its
 * own checkout, so several agents can run in one repo without stepping on each
 * other. Worktrees share the repo's object store, so each costs only its
 * checked-out files (plus whatever the agent installs, e.g. node_modules).
 *
 * Layout: ~/.agent-overwatch/worktrees/<repo>-<hash>/<slug>, on branch overwatch/<slug>.
 *
 * Cleanup never loses work: a worktree is only removed when it has no
 * uncommitted changes and no commits that aren't on another branch or remote.
 * Otherwise it's kept and reported (`overwatch worktrees`). Branches with
 * commits are always kept.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { overwatchHome } from "./config.ts";

export interface Worktree {
  /** The main repository's top-level directory. */
  repo: string;
  /** The worktree's directory. */
  path: string;
  branch: string;
  /** The branch existed before the worktree (e.g. a Linear issue's branch): cleanup never deletes it. */
  existingBranch?: boolean;
}

/** A branch name we'll pass to git (also checked with `git check-ref-format`). */
const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock$)[A-Za-z0-9._/-]{1,100}(?<![/.])$/;

export function git(args: string[], cwd: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile("git", args, { cwd, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (err ? `${stderr || stdout || err.message}` : stdout).trim() }),
    ),
  );
}

export const worktreeRoot = () => join(overwatchHome(), "worktrees");

/** The repository's top-level directory, or undefined if `dir` isn't in a git work tree. */
export async function repoRoot(dir: string): Promise<string | undefined> {
  const r = await git(["rev-parse", "--show-toplevel"], dir);
  return r.ok && r.out ? r.out : undefined;
}

const gitDirs = new Map<string, boolean>();

/** Whether `dir` is inside a git work tree (looks for .git upward; cached). For the watch's "New branch" toggle. */
export function isInGitRepo(dir: string): boolean {
  const cached = gitDirs.get(dir);
  if (cached !== undefined) return cached;
  let d = dir;
  let found = false;
  for (;;) {
    if (existsSync(join(d, ".git"))) {
      found = true;
      break;
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  gitDirs.set(dir, found);
  return found;
}

/** A branch-safe slug from the prompt: "Fix the flaky login test!" → "fix-the-flaky-login-test-3f9a". */
export function slugFor(prompt: string): string {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, 6)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${words || "thread"}-${randomBytes(2).toString("hex")}`;
}

/**
 * Create a worktree on a new branch from the repo's current HEAD (named after the prompt, or
 * `branchName`, e.g. a Linear issue's suggested branch; an existing branch of that name is
 * checked out instead). Returns the worktree and the directory the agent should run in (the
 * same subdirectory of the repo the configured directory points at).
 */
export async function createWorktree(dir: string, prompt: string, branchName?: string): Promise<{ worktree: Worktree; cwd: string }> {
  const repo = await repoRoot(dir);
  if (!repo) throw new Error(`${dir} isn't in a git repository`);
  const slug = slugFor(branchName ?? prompt);
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) throw new Error("couldn't make a branch name");
  let branch = `overwatch/${slug}`;
  let existingBranch = false;
  if (branchName) {
    if (!BRANCH_RE.test(branchName) || !(await git(["check-ref-format", "--branch", branchName], repo)).ok)
      throw new Error(`"${branchName}" isn't a usable branch name`);
    branch = branchName;
    existingBranch = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], repo)).ok;
  }
  const repoDir = join(
    worktreeRoot(),
    `${basename(repo).replace(/[^A-Za-z0-9._-]/g, "_")}-${createHash("sha256").update(repo).digest("hex").slice(0, 6)}`,
  );
  mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  const path = join(repoDir, slug);
  const r = await git(existingBranch ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, "HEAD"], repo);
  if (!r.ok) throw new Error(`git worktree add failed: ${r.out}`);
  const sub = relative(repo, dir);
  return {
    worktree: { repo, path, branch, ...(existingBranch ? { existingBranch } : {}) },
    cwd: sub && !sub.startsWith("..") ? join(path, sub) : path,
  };
}

/** Uncommitted files, and commits on the branch that no other branch or remote has. */
export async function worktreeStatus(wt: Worktree): Promise<{ dirty: number; unique: number; missing: boolean }> {
  if (!existsSync(wt.path)) return { dirty: 0, unique: 0, missing: true };
  const status = await git(["status", "--porcelain"], wt.path);
  const dirty = status.ok ? status.out.split("\n").filter(Boolean).length : 1;
  const refs = await git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], wt.repo);
  const others = refs.ok ? refs.out.split("\n").filter((r) => r && r !== `refs/heads/${wt.branch}`) : [];
  const count = await git(["rev-list", "--count", `refs/heads/${wt.branch}`, "--not", ...others], wt.repo);
  const unique = count.ok ? Number(count.out) || 0 : 1;
  return { dirty, unique, missing: false };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Remove a worktree if that loses nothing; otherwise keep it and say why. */
export async function removeWorktree(wt: Worktree): Promise<{ removed: boolean; kept?: string }> {
  const s = await worktreeStatus(wt);
  if (s.missing) {
    await git(["worktree", "prune"], wt.repo);
    if (!wt.existingBranch) await git(["branch", "-d", wt.branch], wt.repo);
    return { removed: true };
  }
  if (s.dirty || s.unique) {
    const why = [
      s.dirty ? plural(s.dirty, "uncommitted change") : "",
      s.unique ? plural(s.unique, "commit") + " not on another branch" : "",
    ]
      .filter(Boolean)
      .join(", ");
    return { removed: false, kept: `kept ${wt.path} (${why}; branch ${wt.branch})` };
  }
  const r = await git(["worktree", "remove", wt.path], wt.repo); // no --force: git refuses if anything changed meanwhile
  if (!r.ok) return { removed: false, kept: `kept ${wt.path}: ${r.out}` };
  if (!wt.existingBranch) await git(["branch", "-d", wt.branch], wt.repo); // only succeeds when it adds nothing
  return { removed: true };
}

/** Every worktree under ~/.agent-overwatch/worktrees, for `overwatch worktrees`. */
export async function listWorktrees(): Promise<Array<Worktree & { dirty: number; unique: number }>> {
  const root = worktreeRoot();
  if (!existsSync(root)) return [];
  const out: Array<Worktree & { dirty: number; unique: number }> = [];
  for (const group of readdirSync(root)) {
    for (const name of readdirSync(join(root, group))) {
      const path = join(root, group, name);
      const top = await repoRoot(path);
      if (!top) continue;
      const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], path);
      const branch = await git(["branch", "--show-current"], path);
      if (!common.ok || !branch.ok) continue;
      const wt = { repo: common.out.replace(/\/\.git$/, ""), path, branch: branch.out };
      out.push({ ...wt, ...(await worktreeStatus(wt)) });
    }
  }
  return out;
}
