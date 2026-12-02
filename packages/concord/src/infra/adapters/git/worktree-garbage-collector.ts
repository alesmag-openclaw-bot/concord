import path from "path";

import type { GithubRepoEntry } from "../producers/github/github-repos-context";
import type { Logger } from "../../../domain/ports/out/logger";
import type { GitWorktreeManager } from "./git-worktree-manager";

const LOG_SOURCE = "worktree-gc";

/**
 * Default age threshold before an orphaned worktree becomes collectable:
 * three days. Fresh enough that an operator can inspect a recently failed
 * run's checkout; old enough that anything still sitting there after three
 * days is a genuine orphan (the incident that motivated this collector had
 * accumulated 166 worktrees over weeks).
 */
export const DEFAULT_WORKTREE_GC_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

// Depth bound for the unregistered-orphan directory walk. Branch names with
// slashes nest (a five-level path like <consumer>/<producer>/<scope>/<uuid>
// is normal), so the bound sits well above any real branch shape while
// keeping a pathological tree from stalling collection.
const MAX_ORPHAN_SCAN_DEPTH = 8;

export interface WorktreeGcSummary {
  readonly repos: number;
  readonly inspected: number;
  readonly removed: number;
  readonly stashed: number;
  readonly rescued: number;
  readonly kept: number;
}

/**
 * Startup garbage collector for worktrees orphaned by crashes, restarts, or
 * pre-cleanup versions of Concord. Runs once, best-effort, at server startup
 * BEFORE the app starts (before `InterruptedRunReconciler` re-dispatches
 * interrupted runs) so it can never race a live run for a worktree.
 *
 * Policy (conservative by design):
 * - `git worktree prune` first: drops git's bookkeeping for worktrees whose
 *   directories are already gone.
 * - Registered LINKED worktrees living UNDER the repo's configured worktrees
 *   root (`GithubRepoEntry.worktrees`, the root Concord itself creates
 *   worktrees in) are candidates. Worktrees at foreign paths (e.g. reused
 *   leaked checkouts) and the primary checkout are never touched.
 * - UNREGISTERED directories under the same root that carry a `.git` file
 *   (the linked-worktree marker) are also candidates: a half-failed force
 *   removal leaves exactly that — a live directory with stale or absent git
 *   registration — and the registry alone would never report it.
 *   Directories without a `.git` file are not git objects and are left for
 *   the operator.
 * - Only worktrees whose directory mtime is older than the age threshold are
 *   removed; removal goes through {@link GitWorktreeManager.safeRemove}, so a
 *   dirty orphan is stashed on the shared stash (recoverable) before its
 *   checkout is deleted, and a conflicted orphan is rescue-committed onto its
 *   own branch — the collector never destroys uncommitted work.
 * - Every per-worktree failure is logged and skipped; the collector itself
 *   never throws.
 */
export class WorktreeGarbageCollector {
  public constructor(
    private readonly manager: GitWorktreeManager,
    private readonly logger: Logger,
    private readonly maxAgeMs: number = DEFAULT_WORKTREE_GC_MAX_AGE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  public async collect(entries: readonly GithubRepoEntry[]): Promise<WorktreeGcSummary> {
    const summary = { repos: 0, inspected: 0, removed: 0, stashed: 0, rescued: 0, kept: 0 };
    for (const entry of entries) {
      if (entry.local === undefined || entry.worktrees === undefined) {
        continue;
      }
      summary.repos += 1;
      try {
        await this.manager.pruneWorktrees(entry);
      } catch (cause) {
        this.logger.warn(LOG_SOURCE, "worktree prune failed", {
          repo: entry.name,
          error: describeCause(cause),
        });
      }
      let paths: readonly string[];
      try {
        paths = await this.manager.listWorktreePaths(entry);
      } catch (cause) {
        this.logger.warn(LOG_SOURCE, "could not list worktrees; skipping repo", {
          repo: entry.name,
          error: describeCause(cause),
        });
        continue;
      }
      const root = path.resolve(entry.worktrees);
      const primary = path.resolve(entry.local);
      const fs = await import("fs");
      const candidates = await this.withOrphanDirectories(root, paths, fs);
      for (const candidate of candidates) {
        const target = path.resolve(candidate);
        if (target === primary || !isUnder(target, root)) {
          continue;
        }
        summary.inspected += 1;
        const ageMs = await this.ageOf(target, fs);
        if (ageMs === null) {
          summary.kept += 1;
          continue;
        }
        if (ageMs < this.maxAgeMs) {
          summary.kept += 1;
          continue;
        }
        const outcome = await this.manager.safeRemove(
          target,
          `startup garbage collection (worktree ${Math.floor(ageMs / 86_400_000)}d old)`,
        );
        if (outcome.status === "removed") {
          summary.removed += 1;
          if (outcome.stashed) {
            summary.stashed += 1;
          }
          if (outcome.rescued) {
            summary.rescued += 1;
          }
          this.logger.info(LOG_SOURCE, "collected orphaned worktree", {
            repo: entry.name,
            worktreePath: target,
            stashed: outcome.stashed,
            rescued: outcome.rescued,
          });
        } else if (outcome.status === "skipped") {
          summary.kept += 1;
          this.logger.warn(LOG_SOURCE, "kept orphaned worktree", {
            repo: entry.name,
            worktreePath: target,
            reason: outcome.reason,
          });
        }
      }
    }
    return summary;
  }

  /**
   * Joins the registered worktree paths with the worktrees root's own
   * directories that look like linked worktrees (a `.git` file inside) but
   * are absent from the registry — the shape a half-failed force removal
   * leaves behind. The root is walked depth-first, never descending into a
   * registered worktree (its contents are the worktree's own files) or into
   * a directory already identified as an unregistered worktree, and bounded
   * in depth so a pathological tree cannot stall collection. Registered
   * paths keep their order and come first.
   */
  private async withOrphanDirectories(
    root: string,
    registered: readonly string[],
    fs: typeof import("fs"),
  ): Promise<readonly string[]> {
    const candidates = [...registered.map((candidate) => path.resolve(candidate))];
    const boundaries = new Set(candidates);
    const orphans: string[] = [];
    await this.walkForOrphans(root, boundaries, orphans, 0, fs);
    return [...candidates, ...orphans];
  }

  private async walkForOrphans(
    directory: string,
    boundaries: ReadonlySet<string>,
    orphans: string[],
    depth: number,
    fs: typeof import("fs"),
  ): Promise<void> {
    if (depth > MAX_ORPHAN_SCAN_DEPTH) {
      return;
    }
    let entries: readonly string[];
    try {
      entries = await fs.promises.readdir(directory);
    } catch {
      return;
    }
    for (const name of entries) {
      const target = path.resolve(directory, name);
      if (boundaries.has(target)) {
        continue;
      }
      let stats;
      try {
        stats = await fs.promises.stat(target);
      } catch {
        continue;
      }
      if (!stats.isDirectory()) {
        continue;
      }
      if (await this.carriesGitFile(target, fs)) {
        orphans.push(target);
        continue;
      }
      await this.walkForOrphans(target, boundaries, orphans, depth + 1, fs);
    }
  }

  private async carriesGitFile(target: string, fs: typeof import("fs")): Promise<boolean> {
    try {
      const stats = await fs.promises.stat(path.join(target, ".git"));
      return stats.isFile();
    } catch {
      return false;
    }
  }

  private async ageOf(target: string, fs: typeof import("fs")): Promise<number | null> {
    try {
      const stats = await fs.promises.stat(target);
      return this.now() - stats.mtimeMs;
    } catch {
      // Listed by git but already gone on disk; prune will have handled it or
      // will on the next run. Nothing to remove.
      return null;
    }
  }
}

function isUnder(target: string, root: string): boolean {
  if (target === root) {
    return false;
  }
  return target.startsWith(root + path.sep);
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
